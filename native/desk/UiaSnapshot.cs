using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Automation;

namespace McpDesk
{
    public class ShotCacheEntry
    {
        public string ShotId { get; set; }
        /// <summary>Window the shot was aimed at; zero for a full-screen shot.</summary>
        public IntPtr WindowHwnd { get; set; }
        public int OriginX { get; set; }
        public int OriginY { get; set; }
        public int RawWidth { get; set; }
        public int RawHeight { get; set; }
        public Dictionary<string, CachedElement> ElementsByRef { get; set; }
    }

    public class CachedElement
    {
        public AutomationElement Element { get; set; }
        public DesktopElementMark Mark { get; set; }
        public IntPtr Hwnd { get; set; }
    }

    public class DesktopElementMark
    {
        public string Ref { get; set; }
        public int X { get; set; }
        public int Y { get; set; }
        public int Width { get; set; }
        public int Height { get; set; }
    }

    public class UiaSnapshotResult
    {
        public List<object> Elements = new List<object>();
        /// <summary>Controls that matched, including those past the returned cap.</summary>
        public int Total;
        /// <summary>The walk ran out of time or nodes, so controls may be missing.</summary>
        public bool TimedOut;
    }

    public static class UiaSnapshot
    {
        private const int MaxCacheSize = 16;
        private const int MaxElements = 150;
        private const int MaxNodes = 5000;
        private const int WalkBudgetMs = 2500;
        private const int CallTimeoutMs = 3000;
        private const int MaxTextLength = 100;

        private static readonly LinkedList<ShotCacheEntry> shotCache = new LinkedList<ShotCacheEntry>();
        private static readonly object cacheLock = new object();

        private static readonly HashSet<string> InteractiveRoles = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "button", "edit", "checkbox", "radiobutton", "combobox", "menuitem",
            "tabitem", "hyperlink", "listitem", "treeitem", "slider"
        };

        /// <summary>
        /// Runs a UI Automation call on its own thread. An app can block a call for as long as it likes
        /// (Invoke returns only after the click handler does, so a button that opens a modal dialog holds it
        /// until the dialog closes); a shared worker would leave every later call stuck behind it.
        /// Returns false when the call is still running at the deadline.
        /// </summary>
        private static bool RunWithDeadline(Action work)
        {
            Exception failure = null;
            Thread t = new Thread(delegate()
            {
                try { work(); }
                catch (Exception ex) { failure = ex; }
            });
            t.SetApartmentState(ApartmentState.MTA);
            t.IsBackground = true;
            t.Start();
            if (!t.Join(CallTimeoutMs)) return false;
            if (failure is DeskException) throw new DeskException(((DeskException)failure).Code, failure.Message);
            if (failure is ElementNotAvailableException) throw new DeskException("REF_STALE", "Element is no longer available.");
            if (failure is ElementNotEnabledException) throw new DeskException("INVALID_ARGS", "That control is disabled; nothing was done.");
            if (failure is InvalidOperationException) throw new DeskException("INVALID_ARGS", "The control refused the action: " + failure.Message);
            if (failure != null) throw new Exception(failure.Message, failure);
            return true;
        }

        /// <summary>Remembers where a shot was taken, so its coordinates map back to the screen.</summary>
        public static void RegisterShot(string shotId, IntPtr windowHwnd, int originX, int originY, int rawWidth, int rawHeight)
        {
            ShotCacheEntry entry = new ShotCacheEntry();
            entry.ShotId = shotId;
            entry.WindowHwnd = windowHwnd;
            entry.OriginX = originX;
            entry.OriginY = originY;
            entry.RawWidth = rawWidth;
            entry.RawHeight = rawHeight;
            entry.ElementsByRef = new Dictionary<string, CachedElement>();
            lock (cacheLock)
            {
                shotCache.AddLast(entry);
                if (shotCache.Count > MaxCacheSize) shotCache.RemoveFirst();
            }
        }

        public static ShotCacheEntry GetShot(string shotId)
        {
            lock (cacheLock)
            {
                foreach (ShotCacheEntry sce in shotCache)
                {
                    if (sce.ShotId == shotId) return sce;
                }
            }
            throw new DeskException("REF_STALE", "Unknown or expired shot_id: " + shotId);
        }

        public static CachedElement GetElement(string shotId, string refId)
        {
            ShotCacheEntry shot = GetShot(shotId);
            CachedElement ce;
            if (refId == null || !shot.ElementsByRef.TryGetValue(refId, out ce))
            {
                throw new DeskException("REF_STALE", "Unknown ref '" + refId + "' in shot " + shotId);
            }
            return ce;
        }

        public static UiaSnapshotResult CaptureSnapshot(string shotId, IntPtr targetHwnd, string query)
        {
            ShotCacheEntry shot = GetShot(shotId);
            UiaSnapshotResult result = null;
            Dictionary<string, CachedElement> refs = null;
            bool finished = RunWithDeadline(delegate()
            {
                Dictionary<string, CachedElement> found = new Dictionary<string, CachedElement>();
                UiaSnapshotResult res = Walk(shot, targetHwnd, query, found);
                refs = found;
                result = res;
            });
            if (!finished)
            {
                UiaSnapshotResult timedOut = new UiaSnapshotResult();
                timedOut.TimedOut = true;
                return timedOut;
            }
            shot.ElementsByRef = refs;
            return result;
        }

        /// <summary>
        /// Acts on an element through the accessibility channel, so it works while the window is covered.
        /// Returns what was done. An app still inside its handler at the deadline is reported as running:
        /// the click landed, and the usual cause is a modal dialog it opened.
        /// </summary>
        public static string ExecuteUiaAction(string action, string shotId, string refId, string value, string expectedHwnd, out bool stillRunning)
        {
            CachedElement ce = GetElement(shotId, refId);
            if (Input.IsSecureDesktop())
            {
                throw new DeskException("E_SECURE_DESKTOP", "Cannot execute UIA action on secure desktop.");
            }
            if (Capture.IsProtectedHwnd(ce.Hwnd))
            {
                throw new DeskException("APPROVAL_DENIED", "Input refused: the element belongs to a protected window.");
            }
            IntPtr expected = Input.ParseHwnd(expectedHwnd);
            if (expected != IntPtr.Zero && expected != ce.Hwnd)
            {
                throw new DeskException("INVALID_ARGS", "Ref '" + refId + "' belongs to window 0x" + ce.Hwnd.ToInt64().ToString("X") + ", not " + expectedHwnd + ".");
            }

            string started = null;
            string done = null;
            bool finished = RunWithDeadline(delegate()
            {
                done = RunPattern(ce.Element, action, value, delegate(string name) { started = name; });
            });
            stillRunning = !finished;
            if (finished) return done;
            if (started == null || action == "set_value")
            {
                throw new DeskException("DESK_TIMEOUT", "The app did not answer the UIA request within " + CallTimeoutMs + "ms.");
            }
            return started;
        }

        /// <summary>
        /// Selecting through UIA moves a classic list box's highlight but skips the notification a click
        /// sends, so the app never learns that the selection changed. Send it the way the control does.
        /// </summary>
        private static void NotifyListBox(AutomationElement item)
        {
            // Not SelectionItemPattern.SelectionContainer: for WinForms it carries no class or handle.
            AutomationElement list = TreeWalker.ControlViewWalker.GetParent(item);
            if (list == null || list.Current.ClassName.IndexOf("LISTBOX", StringComparison.OrdinalIgnoreCase) < 0) return;
            IntPtr hwnd = new IntPtr(list.Current.NativeWindowHandle);
            if (hwnd == IntPtr.Zero) return;
            SendMessageW(GetParent(hwnd), WM_COMMAND, new IntPtr((LBN_SELCHANGE << 16) | (GetDlgCtrlID(hwnd) & 0xFFFF)), hwnd);
        }

        private const uint WM_COMMAND = 0x0111;
        private const int LBN_SELCHANGE = 1;

        [DllImport("user32.dll")]
        private static extern IntPtr SendMessageW(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);

        [DllImport("user32.dll")]
        private static extern IntPtr GetParent(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern int GetDlgCtrlID(IntPtr hWnd);

        private static string RunPattern(AutomationElement el, string action, string value, Action<string> starting)
        {
            object p;
            if (action == "set_value")
            {
                if (!el.TryGetCurrentPattern(ValuePattern.Pattern, out p))
                {
                    throw new DeskException("INVALID_ARGS", "Element does not support ValuePattern.");
                }
                ((ValuePattern)p).SetValue(value ?? "");
                return "set_value";
            }
            if (action == "toggle")
            {
                if (!el.TryGetCurrentPattern(TogglePattern.Pattern, out p))
                {
                    throw new DeskException("INVALID_ARGS", "Element does not support TogglePattern.");
                }
                starting("toggle");
                ((TogglePattern)p).Toggle();
                return ((TogglePattern)p).Current.ToggleState.ToString().ToLowerInvariant();
            }
            if (action != "invoke")
            {
                throw new DeskException("INVALID_ARGS", "Unknown UIA action: " + action);
            }

            // A click on a list, tree or tab item selects it. Those also expose Invoke, but there it runs the
            // item's default action and can report success with nothing selected, so selection goes first.
            ControlType type = el.Current.ControlType;
            bool selectsOnClick = type == ControlType.ListItem || type == ControlType.TreeItem || type == ControlType.TabItem;
            bool selectable = el.TryGetCurrentPattern(SelectionItemPattern.Pattern, out p);
            if (selectsOnClick && selectable)
            {
                starting("select");
                ((SelectionItemPattern)p).Select();
                NotifyListBox(el);
                return "select";
            }
            if (el.TryGetCurrentPattern(InvokePattern.Pattern, out p))
            {
                starting("invoke");
                ((InvokePattern)p).Invoke();
                return "invoke";
            }
            if (el.TryGetCurrentPattern(TogglePattern.Pattern, out p))
            {
                starting("toggle");
                ((TogglePattern)p).Toggle();
                return "toggle";
            }
            if (selectable && el.TryGetCurrentPattern(SelectionItemPattern.Pattern, out p))
            {
                starting("select");
                ((SelectionItemPattern)p).Select();
                return "select";
            }
            if (el.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out p))
            {
                ExpandCollapsePattern ec = (ExpandCollapsePattern)p;
                if (ec.Current.ExpandCollapseState == ExpandCollapseState.Expanded)
                {
                    starting("collapse");
                    ec.Collapse();
                    return "collapse";
                }
                starting("expand");
                ec.Expand();
                return "expand";
            }
            throw new DeskException("INVALID_ARGS", "Element has no invoke, toggle, select or expand action; use click with its ref.");
        }

        private static CacheRequest BuildCacheRequest()
        {
            CacheRequest req = new CacheRequest();
            req.TreeScope = TreeScope.Element;
            req.TreeFilter = Automation.ControlViewCondition;
            req.Add(AutomationElement.NameProperty);
            req.Add(AutomationElement.ControlTypeProperty);
            req.Add(AutomationElement.BoundingRectangleProperty);
            req.Add(AutomationElement.IsOffscreenProperty);
            req.Add(AutomationElement.IsEnabledProperty);
            req.Add(AutomationElement.IsPasswordProperty);
            req.Add(InvokePattern.Pattern);
            req.Add(ValuePattern.Pattern);
            req.Add(ValuePattern.ValueProperty);
            req.Add(TogglePattern.Pattern);
            req.Add(TogglePattern.ToggleStateProperty);
            req.Add(SelectionItemPattern.Pattern);
            req.Add(SelectionItemPattern.IsSelectedProperty);
            req.Add(ExpandCollapsePattern.Pattern);
            req.Add(ExpandCollapsePattern.ExpandCollapseStateProperty);
            return req;
        }

        /// <summary>
        /// Breadth-first walk that fetches each parent's children, with every property, in one call.
        /// Reading properties one at a time costs a cross-process round trip each, which is why a
        /// depth cap used to be needed; Electron and browser content sits 15-30 levels down.
        /// </summary>
        private static UiaSnapshotResult Walk(ShotCacheEntry shot, IntPtr targetHwnd, string query, Dictionary<string, CachedElement> refs)
        {
            UiaSnapshotResult res = new UiaSnapshotResult();
            CacheRequest req = BuildCacheRequest();
            AutomationElement root;
            using (req.Activate())
            {
                root = AutomationElement.FromHandle(targetHwnd);
            }

            int started = Environment.TickCount;
            int visited = 0;
            Queue<AutomationElement> pending = new Queue<AutomationElement>();
            AddIfInteractive(root, shot, targetHwnd, query, refs, res);
            pending.Enqueue(root);

            while (pending.Count > 0)
            {
                if (visited >= MaxNodes || Environment.TickCount - started > WalkBudgetMs)
                {
                    res.TimedOut = true;
                    break;
                }
                AutomationElementCollection children;
                try
                {
                    using (req.Activate())
                    {
                        children = pending.Dequeue().FindAll(TreeScope.Children, Automation.ControlViewCondition);
                    }
                }
                catch (ElementNotAvailableException)
                {
                    continue; // closed while walking
                }
                foreach (AutomationElement child in children)
                {
                    visited++;
                    AddIfInteractive(child, shot, targetHwnd, query, refs, res);
                    pending.Enqueue(child);
                }
            }
            return res;
        }

        private static string Clip(string s)
        {
            if (s == null) return "";
            return s.Length > MaxTextLength ? s.Substring(0, MaxTextLength) : s;
        }

        private static int Norm(double offset, int size)
        {
            if (size <= 0) return 0;
            return Math.Max(0, Math.Min(1000, (int)Math.Round(offset * 1000.0 / size)));
        }

        private static void AddIfInteractive(AutomationElement el, ShotCacheEntry shot, IntPtr hwnd, string query, Dictionary<string, CachedElement> refs, UiaSnapshotResult res)
        {
            AutomationElement.AutomationElementInformation info = el.Cached;
            if (info.IsOffscreen) return;
            System.Windows.Rect rect = info.BoundingRectangle;
            if (rect.IsEmpty || rect.Width < 2 || rect.Height < 2) return;

            string role = info.ControlType == null ? "" : info.ControlType.ProgrammaticName.Replace("ControlType.", "");
            List<string> patterns = new List<string>();
            List<string> state = new List<string>();
            string value = null;
            object p;
            if (el.TryGetCachedPattern(InvokePattern.Pattern, out p)) patterns.Add("invoke");
            if (el.TryGetCachedPattern(ValuePattern.Pattern, out p))
            {
                patterns.Add("value");
                value = info.IsPassword ? "(hidden password)" : Clip(((ValuePattern)p).Cached.Value);
            }
            if (el.TryGetCachedPattern(TogglePattern.Pattern, out p))
            {
                patterns.Add("toggle");
                ToggleState ts = ((TogglePattern)p).Cached.ToggleState;
                state.Add(ts == ToggleState.On ? "checked" : ts == ToggleState.Off ? "unchecked" : "mixed");
            }
            if (el.TryGetCachedPattern(SelectionItemPattern.Pattern, out p))
            {
                patterns.Add("selectionItem");
                if (((SelectionItemPattern)p).Cached.IsSelected) state.Add("selected");
            }
            if (el.TryGetCachedPattern(ExpandCollapsePattern.Pattern, out p))
            {
                ExpandCollapseState es = ((ExpandCollapsePattern)p).Cached.ExpandCollapseState;
                if (es != ExpandCollapseState.LeafNode)
                {
                    patterns.Add("expandCollapse");
                    state.Add(es == ExpandCollapseState.Collapsed ? "collapsed" : "expanded");
                }
            }
            if (patterns.Count == 0 && !InteractiveRoles.Contains(role))
            {
                // Plain text ("Saved", a total, an error) is only listed when asked for by query:
                // a page can hold hundreds of labels.
                if (role != "Text" || string.IsNullOrEmpty(query)) return;
            }
            if (!info.IsEnabled) state.Add("disabled");

            string name = Clip(info.Name);
            if (!string.IsNullOrEmpty(query) &&
                name.IndexOf(query, StringComparison.OrdinalIgnoreCase) < 0 &&
                role.IndexOf(query, StringComparison.OrdinalIgnoreCase) < 0 &&
                (value == null || value.IndexOf(query, StringComparison.OrdinalIgnoreCase) < 0))
            {
                return;
            }

            res.Total++;
            if (res.Elements.Count >= MaxElements) return;

            DesktopElementMark mark = new DesktopElementMark();
            mark.Ref = "d" + res.Total;
            mark.X = Norm(rect.X - shot.OriginX, shot.RawWidth);
            mark.Y = Norm(rect.Y - shot.OriginY, shot.RawHeight);
            mark.Width = Norm(rect.Width, shot.RawWidth);
            mark.Height = Norm(rect.Height, shot.RawHeight);

            CachedElement ce = new CachedElement();
            ce.Element = el;
            ce.Mark = mark;
            ce.Hwnd = hwnd;
            refs[mark.Ref] = ce;

            Dictionary<string, object> dict = new Dictionary<string, object>();
            dict["ref"] = mark.Ref;
            dict["role"] = role;
            dict["name"] = name;
            dict["x"] = mark.X;
            dict["y"] = mark.Y;
            dict["width"] = mark.Width;
            dict["height"] = mark.Height;
            dict["patterns"] = patterns;
            if (!string.IsNullOrEmpty(value)) dict["value"] = value;
            if (state.Count > 0) dict["state"] = state;
            res.Elements.Add(dict);
        }
    }
}
