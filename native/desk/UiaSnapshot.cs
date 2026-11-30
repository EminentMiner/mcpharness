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
        public IntPtr Hwnd { get; set; }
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
        public string Role { get; set; }
        public string Name { get; set; }
        public int X { get; set; }
        public int Y { get; set; }
        public int Width { get; set; }
        public int Height { get; set; }
        public List<string> Patterns { get; set; }
    }

    public class UiaSnapshotResult
    {
        public List<object> Elements { get; set; }
        public bool TimedOut { get; set; }
    }

    public static class UiaSnapshot
    {
        private static LinkedList<ShotCacheEntry> shotCache = new LinkedList<ShotCacheEntry>();
        private static object cacheLock = new object();
        private const int MaxCacheSize = 16;

        private static BlockingQueue<UiaTask> taskQueue = new BlockingQueue<UiaTask>();
        private static Thread staThread;

        static UiaSnapshot()
        {
            staThread = new Thread(StaWorkerLoop);
            staThread.SetApartmentState(ApartmentState.STA);
            staThread.IsBackground = true;
            staThread.Start();
        }

        private class UiaTask
        {
            public string OpType;
            public string ShotId;
            public IntPtr TargetHwnd;
            public int OriginX;
            public int OriginY;
            public int RawWidth;
            public int RawHeight;

            public string Action;
            public string RefId;
            public string Value;
            public string ExpectedHwnd;

            public ManualResetEventSlim Event = new ManualResetEventSlim(false);
            public UiaSnapshotResult CaptureResult;
            public string ActionResult;
            public Exception Exception;
        }

        private class BlockingQueue<T>
        {
            private Queue<T> q = new Queue<T>();
            private AutoResetEvent signal = new AutoResetEvent(false);

            public void Enqueue(T item)
            {
                lock (q)
                {
                    q.Enqueue(item);
                }
                signal.Set();
            }

            public T Dequeue()
            {
                while (true)
                {
                    lock (q)
                    {
                        if (q.Count > 0) return q.Dequeue();
                    }
                    signal.WaitOne();
                }
            }
        }

        private static void StaWorkerLoop()
        {
            while (true)
            {
                UiaTask task = taskQueue.Dequeue();
                try
                {
                    if (task.OpType == "capture")
                    {
                        task.CaptureResult = DoCaptureSnapshotOnSta(task.ShotId, task.TargetHwnd, task.OriginX, task.OriginY, task.RawWidth, task.RawHeight);
                    }
                    else if (task.OpType == "action")
                    {
                        task.ActionResult = DoExecuteUiaActionOnSta(task.Action, task.ShotId, task.RefId, task.Value, task.ExpectedHwnd);
                    }
                }
                catch (Exception ex)
                {
                    task.Exception = ex;
                }
                finally
                {
                    task.Event.Set();
                }
            }
        }

        public static UiaSnapshotResult CaptureSnapshot(string shotId, IntPtr targetHwnd, int originX, int originY, int rawWidth, int rawHeight)
        {
            UiaTask task = new UiaTask();
            task.OpType = "capture";
            task.ShotId = shotId;
            task.TargetHwnd = targetHwnd;
            task.OriginX = originX;
            task.OriginY = originY;
            task.RawWidth = rawWidth;
            task.RawHeight = rawHeight;

            taskQueue.Enqueue(task);
            if (!task.Event.Wait(3000))
            {
                Console.Error.WriteLine("UIA capture timed out after 3000ms for shot " + shotId);
                UiaSnapshotResult timeoutRes = new UiaSnapshotResult();
                timeoutRes.Elements = new List<object>();
                timeoutRes.TimedOut = true;
                return timeoutRes;
            }

            if (task.Exception != null)
            {
                throw task.Exception;
            }

            return task.CaptureResult;
        }

        public static string ExecuteUiaAction(string action, string shotId, string refId, string value, string expectedHwnd)
        {
            UiaTask task = new UiaTask();
            task.OpType = "action";
            task.Action = action;
            task.ShotId = shotId;
            task.RefId = refId;
            task.Value = value;
            task.ExpectedHwnd = expectedHwnd;

            taskQueue.Enqueue(task);
            if (!task.Event.Wait(3000))
            {
                throw new DeskException("DESK_TIMEOUT", "UIA action timed out after 3000ms.");
            }

            if (task.Exception != null)
            {
                throw task.Exception;
            }

            return task.ActionResult;
        }

        private static UiaSnapshotResult DoCaptureSnapshotOnSta(string shotId, IntPtr targetHwnd, int originX, int originY, int rawWidth, int rawHeight)
        {
            List<object> list = new List<object>();
            Dictionary<string, CachedElement> elementsByRef = new Dictionary<string, CachedElement>();

            if (targetHwnd == IntPtr.Zero)
            {
                targetHwnd = GetForegroundWindow();
            }

            AutomationElement root = null;
            try
            {
                root = AutomationElement.FromHandle(targetHwnd);
            }
            catch (Exception)
            {
                UiaSnapshotResult emptyRes = new UiaSnapshotResult();
                emptyRes.Elements = list;
                emptyRes.TimedOut = false;
                return emptyRes;
            }

            if (root == null)
            {
                UiaSnapshotResult emptyRes = new UiaSnapshotResult();
                emptyRes.Elements = list;
                emptyRes.TimedOut = false;
                return emptyRes;
            }

            int refCounter = 1;
            int visitedCount = 0;
            int interactiveCount = 0;
            long startTime = Environment.TickCount;

            Queue<QueueNode> q = new Queue<QueueNode>();
            q.Enqueue(new QueueNode(root, 0));

            TreeWalker walker = TreeWalker.ControlViewWalker;

            while (q.Count > 0 && visitedCount < 800 && interactiveCount < 150)
            {
                if (Environment.TickCount - startTime > 2500)
                {
                    break;
                }

                QueueNode qn = q.Dequeue();
                AutomationElement el = qn.Element;
                int depth = qn.Depth;
                visitedCount++;

                if (depth > 12) continue;

                try
                {
                    bool isOffscreen = (bool.Parse(el.GetCurrentPropertyValue(AutomationElement.IsOffscreenProperty).ToString()));
                    if (!isOffscreen)
                    {
                        System.Windows.Rect rect = (System.Windows.Rect)el.GetCurrentPropertyValue(AutomationElement.BoundingRectangleProperty);
                        if (!rect.IsEmpty && rect.Width >= 2 && rect.Height >= 2)
                        {
                            string role = "";
                            try
                            {
                                ControlType ct = el.GetCurrentPropertyValue(AutomationElement.ControlTypeProperty) as ControlType;
                                if (ct != null) role = ct.ProgrammaticName;
                                if (role.StartsWith("ControlType.")) role = role.Substring(12);
                            }
                            catch (Exception) { }

                            string name = "";
                            try
                            {
                                name = el.GetCurrentPropertyValue(AutomationElement.NameProperty) as string;
                                if (name == null) name = "";
                                if (name.Length > 100) name = name.Substring(0, 100);
                            }
                            catch (Exception) { }

                            List<string> patterns = new List<string>();
                            bool isInteractive = false;

                            object pObj;
                            if (el.TryGetCurrentPattern(InvokePattern.Pattern, out pObj)) { patterns.Add("invoke"); isInteractive = true; }
                            if (el.TryGetCurrentPattern(ValuePattern.Pattern, out pObj)) { patterns.Add("value"); isInteractive = true; }
                            if (el.TryGetCurrentPattern(TogglePattern.Pattern, out pObj)) { patterns.Add("toggle"); isInteractive = true; }
                            if (el.TryGetCurrentPattern(SelectionItemPattern.Pattern, out pObj)) { patterns.Add("selectionItem"); isInteractive = true; }
                            if (el.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out pObj)) { patterns.Add("expandCollapse"); isInteractive = true; }

                            string lowerRole = role.ToLowerInvariant();
                            if (lowerRole == "button" || lowerRole == "edit" || lowerRole == "checkbox" ||
                                lowerRole == "radiobutton" || lowerRole == "combobox" || lowerRole == "menuitem" ||
                                lowerRole == "tabitem" || lowerRole == "hyperlink" || lowerRole == "listitem" ||
                                lowerRole == "treeitem" || lowerRole == "slider")
                            {
                                isInteractive = true;
                            }

                            if (isInteractive)
                            {
                                int rx = (int)rect.X;
                                int ry = (int)rect.Y;
                                int rw = (int)rect.Width;
                                int rh = (int)rect.Height;

                                int normX = 0;
                                int normY = 0;
                                int normW = 0;
                                int normH = 0;

                                if (rawWidth > 0 && rawHeight > 0)
                                {
                                    normX = (int)Math.Round(((rx - originX) * 1000.0) / rawWidth);
                                    normY = (int)Math.Round(((ry - originY) * 1000.0) / rawHeight);
                                    normW = (int)Math.Round((rw * 1000.0) / rawWidth);
                                    normH = (int)Math.Round((rh * 1000.0) / rawHeight);
                                }

                                if (normX < 0) normX = 0; if (normX > 1000) normX = 1000;
                                if (normY < 0) normY = 0; if (normY > 1000) normY = 1000;
                                if (normW < 0) normW = 0; if (normW > 1000) normW = 1000;
                                if (normH < 0) normH = 0; if (normH > 1000) normH = 1000;

                                string refKey = "d" + (refCounter++);

                                DesktopElementMark mark = new DesktopElementMark();
                                mark.Ref = refKey;
                                mark.Role = role;
                                mark.Name = name;
                                mark.X = normX;
                                mark.Y = normY;
                                mark.Width = normW;
                                mark.Height = normH;
                                mark.Patterns = patterns;

                                CachedElement ce = new CachedElement();
                                ce.Element = el;
                                ce.Mark = mark;
                                ce.Hwnd = targetHwnd;

                                elementsByRef[refKey] = ce;

                                Dictionary<string, object> dict = new Dictionary<string, object>();
                                dict["ref"] = refKey;
                                dict["role"] = role;
                                dict["name"] = name;
                                dict["x"] = normX;
                                dict["y"] = normY;
                                dict["width"] = normW;
                                dict["height"] = normH;
                                dict["patterns"] = patterns;

                                list.Add(dict);
                                interactiveCount++;

                                if (interactiveCount >= 150) break;
                            }
                        }
                    }

                    AutomationElement child = walker.GetFirstChild(el);
                    while (child != null)
                    {
                        q.Enqueue(new QueueNode(child, depth + 1));
                        child = walker.GetNextSibling(child);
                    }
                }
                catch (Exception) { }
            }

            ShotCacheEntry entry = new ShotCacheEntry();
            entry.ShotId = shotId;
            entry.Hwnd = targetHwnd;
            entry.OriginX = originX;
            entry.OriginY = originY;
            entry.RawWidth = rawWidth;
            entry.RawHeight = rawHeight;
            entry.ElementsByRef = elementsByRef;

            lock (cacheLock)
            {
                shotCache.AddLast(entry);
                if (shotCache.Count > MaxCacheSize)
                {
                    shotCache.RemoveFirst();
                }
            }

            UiaSnapshotResult res = new UiaSnapshotResult();
            res.Elements = list;
            res.TimedOut = false;
            return res;
        }

        private class QueueNode
        {
            public AutomationElement Element;
            public int Depth;
            public QueueNode(AutomationElement e, int d)
            {
                Element = e;
                Depth = d;
            }
        }

        private static string DoExecuteUiaActionOnSta(string action, string shotId, string refId, string value, string expectedHwnd)
        {
            ShotCacheEntry shot = null;
            lock (cacheLock)
            {
                foreach (ShotCacheEntry sce in shotCache)
                {
                    if (sce.ShotId == shotId)
                    {
                        shot = sce;
                        break;
                    }
                }
            }

            if (shot == null)
            {
                throw new DeskException("REF_STALE", "Unknown or expired shot_id: " + shotId);
            }

            CachedElement ce;
            if (shot.ElementsByRef == null || !shot.ElementsByRef.TryGetValue(refId, out ce))
            {
                throw new DeskException("REF_STALE", "Unknown ref '" + refId + "' in shot " + shotId);
            }

            if (!string.IsNullOrEmpty(expectedHwnd))
            {
                IntPtr exp = IntPtr.Zero;
                try
                {
                    if (expectedHwnd.StartsWith("0x", StringComparison.OrdinalIgnoreCase))
                    {
                        exp = new IntPtr(Convert.ToInt64(expectedHwnd.Substring(2), 16));
                    }
                    else
                    {
                        exp = new IntPtr(Convert.ToInt64(expectedHwnd));
                    }
                }
                catch (Exception) { }

                if (exp != IntPtr.Zero && GetForegroundWindow() != exp)
                {
                    throw new DeskException("FOCUS_STOLEN", "Foreground window changed during UIA action.");
                }
            }

            if (Input.IsSecureDesktop())
            {
                throw new DeskException("E_SECURE_DESKTOP", "Cannot execute UIA action on secure desktop.");
            }

            try
            {
                object patObj;
                if (action == "invoke")
                {
                    if (ce.Element.TryGetCurrentPattern(InvokePattern.Pattern, out patObj))
                    {
                        ((InvokePattern)patObj).Invoke();
                        return "ok";
                    }
                    throw new DeskException("INVALID_ARGS", "Element does not support InvokePattern.");
                }
                else if (action == "set_value")
                {
                    if (ce.Element.TryGetCurrentPattern(ValuePattern.Pattern, out patObj))
                    {
                        ((ValuePattern)patObj).SetValue(value != null ? value : "");
                        return "ok";
                    }
                    throw new DeskException("INVALID_ARGS", "Element does not support ValuePattern.");
                }
                else if (action == "toggle")
                {
                    if (ce.Element.TryGetCurrentPattern(TogglePattern.Pattern, out patObj))
                    {
                        TogglePattern tp = (TogglePattern)patObj;
                        tp.Toggle();
                        ToggleState state = tp.Current.ToggleState;
                        return state.ToString().ToLowerInvariant();
                    }
                    throw new DeskException("INVALID_ARGS", "Element does not support TogglePattern.");
                }
                else
                {
                    throw new DeskException("INVALID_ARGS", "Unknown UIA action: " + action);
                }
            }
            catch (ElementNotAvailableException)
            {
                throw new DeskException("REF_STALE", "Element is no longer available.");
            }
        }

        public static bool TryGetMark(string shotId, string refId, out DesktopElementMark mark)
        {
            mark = null;
            ShotCacheEntry shot = null;
            lock (cacheLock)
            {
                foreach (ShotCacheEntry sce in shotCache)
                {
                    if (sce.ShotId == shotId)
                    {
                        shot = sce;
                        break;
                    }
                }
            }

            if (shot == null || shot.ElementsByRef == null) return false;
            CachedElement ce;
            if (shot.ElementsByRef.TryGetValue(refId, out ce))
            {
                mark = ce.Mark;
                return true;
            }
            return false;
        }

        public static bool TryGetShotBounds(string shotId, out int originX, out int originY, out int rawWidth, out int rawHeight)
        {
            originX = 0;
            originY = 0;
            rawWidth = 0;
            rawHeight = 0;

            ShotCacheEntry shot = null;
            lock (cacheLock)
            {
                foreach (ShotCacheEntry sce in shotCache)
                {
                    if (sce.ShotId == shotId)
                    {
                        shot = sce;
                        break;
                    }
                }
            }

            if (shot == null) return false;
            originX = shot.OriginX;
            originY = shot.OriginY;
            rawWidth = shot.RawWidth;
            rawHeight = shot.RawHeight;
            return true;
        }

        [DllImport("user32.dll")]
        private static extern IntPtr GetForegroundWindow();
    }
}
