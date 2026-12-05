using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Threading;

namespace McpDesk
{
    public static class Input
    {
        private const int DESKTOP_READOBJECTS = 0x0001;
        private const int UOI_NAME = 2;
        private const int PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;

        private const uint INPUT_MOUSE = 0;
        private const uint INPUT_KEYBOARD = 1;

        private const uint MOUSEEVENTF_MOVE = 0x0001;
        private const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
        private const uint MOUSEEVENTF_LEFTUP = 0x0004;
        private const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
        private const uint MOUSEEVENTF_RIGHTUP = 0x0010;
        private const uint MOUSEEVENTF_WHEEL = 0x0800;
        private const uint MOUSEEVENTF_HWHEEL = 0x01000;
        private const uint MOUSEEVENTF_ABSOLUTE = 0x8000;
        private const uint MOUSEEVENTF_VIRTUALDESK = 0x4000;

        private const uint KEYEVENTF_KEYDOWN = 0x0000;
        private const uint KEYEVENTF_KEYUP = 0x0002;
        private const uint KEYEVENTF_UNICODE = 0x0004;

        private const int SM_XVIRTUALSCREEN = 76;
        private const int SM_YVIRTUALSCREEN = 77;
        private const int SM_CXVIRTUALSCREEN = 78;
        private const int SM_CYVIRTUALSCREEN = 79;
        private const uint GA_ROOTOWNER = 3;

        [StructLayout(LayoutKind.Sequential)]
        private struct POINT
        {
            public int X;
            public int Y;
        }

        [DllImport("user32.dll")]
        private static extern IntPtr WindowFromPoint(POINT pt);

        [DllImport("user32.dll")]
        private static extern IntPtr GetAncestor(IntPtr hwnd, uint gaFlags);

        [DllImport("user32.dll")]
        private static extern IntPtr OpenInputDesktop(uint dwFlags, bool fInherit, uint dwDesiredAccess);

        [DllImport("user32.dll")]
        private static extern bool CloseDesktop(IntPtr hDesktop);

        [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool GetUserObjectInformationW(IntPtr hObj, int nIndex, System.Text.StringBuilder pvInfo, uint nLength, out uint lpnLengthNeeded);

        [DllImport("user32.dll")]
        private static extern IntPtr GetForegroundWindow();

        [DllImport("user32.dll")]
        private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, uint dwProcessId);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CloseHandle(IntPtr hObject);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

        [DllImport("user32.dll")]
        private static extern int GetSystemMetrics(int smIndex);

        [StructLayout(LayoutKind.Sequential)]
        private struct INPUT
        {
            public uint type;
            public MOUSEKEYBDHARDWAREUNION data;
        }

        [StructLayout(LayoutKind.Explicit)]
        private struct MOUSEKEYBDHARDWAREUNION
        {
            [FieldOffset(0)]
            public MOUSEINPUT mi;
            [FieldOffset(0)]
            public KEYBDINPUT ki;
            [FieldOffset(0)]
            public HARDWAREINPUT hi;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct MOUSEINPUT
        {
            public int dx;
            public int dy;
            public uint mouseData;
            public uint dwFlags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct KEYBDINPUT
        {
            public ushort wVk;
            public ushort wScan;
            public uint dwFlags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct HARDWAREINPUT
        {
            public uint uMsg;
            public ushort wParamL;
            public ushort wParamH;
        }

        public static bool IsSecureDesktop()
        {
            IntPtr hDesk = OpenInputDesktop(0, false, DESKTOP_READOBJECTS);
            if (hDesk == IntPtr.Zero) return true;

            try
            {
                uint needed = 0;
                GetUserObjectInformationW(hDesk, UOI_NAME, null, 0, out needed);
                if (needed > 0)
                {
                    System.Text.StringBuilder sb = new System.Text.StringBuilder((int)needed);
                    if (GetUserObjectInformationW(hDesk, UOI_NAME, sb, needed, out needed))
                    {
                        string name = sb.ToString();
                        if (!string.Equals(name, "Default", StringComparison.OrdinalIgnoreCase))
                        {
                            return true;
                        }
                    }
                }
            }
            catch (Exception) { }
            finally
            {
                CloseDesktop(hDesk);
            }

            return false;
        }

        public static void CheckUipi(IntPtr targetHwnd)
        {
            if (targetHwnd == IntPtr.Zero) targetHwnd = GetForegroundWindow();
            if (targetHwnd == IntPtr.Zero) return;

            uint targetPid = 0;
            GetWindowThreadProcessId(targetHwnd, out targetPid);
            if (targetPid == 0) return;

            IntPtr hProc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, targetPid);
            if (hProc == IntPtr.Zero)
            {
                int err = Marshal.GetLastWin32Error();
                if (err == 5)
                {
                    throw new DeskException("E_UIPI_ELEVATED", "Access denied to target process; potential UIPI elevation barrier.");
                }
                return;
            }
            CloseHandle(hProc);
        }

        public static void VerifySafety(IntPtr targetHwnd, string expectedHwnd)
        {
            if (IsSecureDesktop())
            {
                throw new DeskException("E_SECURE_DESKTOP", "Action blocked: secure desktop active.");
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
                    throw new DeskException("FOCUS_STOLEN", "Foreground window has changed.");
                }
            }

            if (Capture.IsProtectedHwnd(GetForegroundWindow()))
            {
                throw new DeskException("APPROVAL_DENIED", "Input refused: foreground window is protected.");
            }

            CheckUipi(targetHwnd != IntPtr.Zero ? targetHwnd : GetForegroundWindow());
        }

        private static void AssertPointNotProtected(int px, int py)
        {
            POINT pt;
            pt.X = px;
            pt.Y = py;
            IntPtr hit = WindowFromPoint(pt);
            if (hit == IntPtr.Zero) return;
            IntPtr root = GetAncestor(hit, GA_ROOTOWNER);
            if (Capture.IsProtectedHwnd(hit) || (root != IntPtr.Zero && Capture.IsProtectedHwnd(root)))
            {
                throw new DeskException("APPROVAL_DENIED", "Input refused: target coordinate hits a protected window.");
            }
        }

        private static void GetVirtualScreenMetrics(out int vx, out int vy, out int vw, out int vh)
        {
            vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
            vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
            vw = GetSystemMetrics(SM_CXVIRTUALSCREEN);
            vh = GetSystemMetrics(SM_CYVIRTUALSCREEN);
            if (vw <= 0 || vh <= 0)
            {
                vx = 0;
                vy = 0;
                vw = GetSystemMetrics(0);
                vh = GetSystemMetrics(1);
            }
        }

        private static void AbsCoords(int px, int py, out int absX, out int absY)
        {
            int vx, vy, vw, vh;
            GetVirtualScreenMetrics(out vx, out vy, out vw, out vh);

            long xVal = (long)Math.Round(((px - vx) * 65535.0) / Math.Max(1, vw - 1));
            long yVal = (long)Math.Round(((py - vy) * 65535.0) / Math.Max(1, vh - 1));

            if (xVal < 0) xVal = 0; if (xVal > 65535) xVal = 65535;
            if (yVal < 0) yVal = 0; if (yVal > 65535) yVal = 65535;

            absX = (int)xVal;
            absY = (int)yVal;
        }

        public sealed class InputResult
        {
            public int ScreenX;
            public int ScreenY;
            public bool DryRun;
            public List<object> Vks = new List<object>();
        }

        /// <summary>Maps shot coordinates in the 0–1000 range to virtual-screen pixels.</summary>
        private static void ResolvePixel(Dictionary<string, object> p, out int px, out int py)
        {
            string shotId = p.GetString("shotId", "");
            string refId = p.GetString("ref", "");

            int vx, vy, vw, vh;
            GetVirtualScreenMetrics(out vx, out vy, out vw, out vh);

            if (!string.IsNullOrEmpty(refId))
            {
                if (string.IsNullOrEmpty(shotId))
                {
                    throw new DeskException("INVALID_ARGS", "shotId required when using ref.");
                }
                DesktopElementMark mark;
                if (!UiaSnapshot.TryGetMark(shotId, refId, out mark))
                {
                    throw new DeskException("REF_STALE", "Unknown ref '" + refId + "' in shot " + shotId);
                }
                double normCx = mark.X + (mark.Width / 2.0);
                double normCy = mark.Y + (mark.Height / 2.0);
                int ox, oy, rw, rh;
                if (UiaSnapshot.TryGetShotBounds(shotId, out ox, out oy, out rw, out rh) && rw > 0 && rh > 0)
                {
                    px = ox + (int)Math.Round((normCx * rw) / 1000.0);
                    py = oy + (int)Math.Round((normCy * rh) / 1000.0);
                }
                else
                {
                    px = vx + (int)Math.Round((normCx * vw) / 1000.0);
                    py = vy + (int)Math.Round((normCy * vh) / 1000.0);
                }
                return;
            }
            int normX = p.GetInt("x", -1);
            int normY = p.GetInt("y", -1);

            if (normX >= 0 && normY >= 0)
            {
                if (!string.IsNullOrEmpty(shotId))
                {
                    int ox = 0, oy = 0, rw = vw, rh = vh;
                    if (UiaSnapshot.TryGetShotBounds(shotId, out ox, out oy, out rw, out rh))
                    {
                        px = ox + (int)((normX * rw) / 1000.0);
                        py = oy + (int)((normY * rh) / 1000.0);
                        return;
                    }
                }

                if (normX <= 1000 && normY <= 1000 && (normX < vw || normY < vh))
                {
                    px = vx + (int)((normX * vw) / 1000.0);
                    py = vy + (int)((normY * vh) / 1000.0);
                }
                else
                {
                    px = normX;
                    py = normY;
                }
                return;
            }

            px = vx + (vw / 2);
            py = vy + (vh / 2);
        }

        public static InputResult ExecuteInput(Dictionary<string, object> p)
        {
            string action = p.GetString("action", "").ToLowerInvariant();
            string expectedHwnd = p.GetString("expectedHwnd", "");
            bool dryRun = p.GetBool("dryRun", false);
            VerifySafety(IntPtr.Zero, expectedHwnd);
            InputResult result = new InputResult();
            result.DryRun = dryRun;

            if (action == "move" || action == "click" || action == "double_click" || action == "right_click")
            {
                int px, py;
                ResolvePixel(p, out px, out py);
                result.ScreenX = px;
                result.ScreenY = py;
                int absX, absY;
                AbsCoords(px, py, out absX, out absY);

                List<INPUT> inputs = new List<INPUT>();
                INPUT moveInput = new INPUT();
                moveInput.type = INPUT_MOUSE;
                moveInput.data.mi.dx = absX;
                moveInput.data.mi.dy = absY;
                moveInput.data.mi.dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
                inputs.Add(moveInput);

                if (action == "click")
                {
                    INPUT down = new INPUT();
                    down.type = INPUT_MOUSE;
                    down.data.mi.dwFlags = MOUSEEVENTF_LEFTDOWN | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
                    inputs.Add(down);

                    INPUT up = new INPUT();
                    up.type = INPUT_MOUSE;
                    up.data.mi.dwFlags = MOUSEEVENTF_LEFTUP | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
                    inputs.Add(up);
                }
                else if (action == "double_click")
                {
                    for (int i = 0; i < 2; i++)
                    {
                        INPUT down = new INPUT();
                        down.type = INPUT_MOUSE;
                        down.data.mi.dwFlags = MOUSEEVENTF_LEFTDOWN | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
                        inputs.Add(down);

                        INPUT up = new INPUT();
                        up.type = INPUT_MOUSE;
                        up.data.mi.dwFlags = MOUSEEVENTF_LEFTUP | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
                        inputs.Add(up);
                    }
                }
                else if (action == "right_click")
                {
                    INPUT down = new INPUT();
                    down.type = INPUT_MOUSE;
                    down.data.mi.dwFlags = MOUSEEVENTF_RIGHTDOWN | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
                    inputs.Add(down);

                    INPUT up = new INPUT();
                    up.type = INPUT_MOUSE;
                    up.data.mi.dwFlags = MOUSEEVENTF_RIGHTUP | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
                    inputs.Add(up);
                }

                if (!dryRun)
                {
                    AssertPointNotProtected(px, py);
                    SendInputBatch(inputs);
                }
                return result;
            }
            else if (action == "drag")
            {
                int fromX, fromY, toX, toY;
                Dictionary<string, object> pFrom = new Dictionary<string, object>(p);
                pFrom["x"] = p.GetInt("fromX", p.GetInt("x", 0));
                pFrom["y"] = p.GetInt("fromY", p.GetInt("y", 0));
                pFrom["ref"] = p.GetString("fromRef", p.GetString("ref", ""));
                ResolvePixel(pFrom, out fromX, out fromY);

                Dictionary<string, object> pTo = new Dictionary<string, object>(p);
                pTo["x"] = p.GetInt("toX", 0);
                pTo["y"] = p.GetInt("toY", 0);
                pTo["ref"] = p.GetString("toRef", "");
                ResolvePixel(pTo, out toX, out toY);
                result.ScreenX = toX;
                result.ScreenY = toY;

                int absFromX, absFromY, absToX, absToY;
                AbsCoords(fromX, fromY, out absFromX, out absFromY);
                AbsCoords(toX, toY, out absToX, out absToY);

                List<INPUT> inputs = new List<INPUT>();
                INPUT move1 = new INPUT();
                move1.type = INPUT_MOUSE;
                move1.data.mi.dx = absFromX;
                move1.data.mi.dy = absFromY;
                move1.data.mi.dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
                inputs.Add(move1);

                INPUT down = new INPUT();
                down.type = INPUT_MOUSE;
                down.data.mi.dwFlags = MOUSEEVENTF_LEFTDOWN | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
                inputs.Add(down);

                int steps = 10;
                for (int i = 1; i <= steps; i++)
                {
                    int interpX = absFromX + ((absToX - absFromX) * i) / steps;
                    int interpY = absFromY + ((absToY - absFromY) * i) / steps;
                    INPUT stepMove = new INPUT();
                    stepMove.type = INPUT_MOUSE;
                    stepMove.data.mi.dx = interpX;
                    stepMove.data.mi.dy = interpY;
                    stepMove.data.mi.dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
                    inputs.Add(stepMove);
                }

                INPUT up = new INPUT();
                up.type = INPUT_MOUSE;
                up.data.mi.dwFlags = MOUSEEVENTF_LEFTUP | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
                inputs.Add(up);

                if (!dryRun)
                {
                    AssertPointNotProtected(fromX, fromY);
                    AssertPointNotProtected(toX, toY);
                    SendInputBatch(inputs);
                }
                return result;
            }
            else if (action == "type")
            {
                string text = p.GetString("text", "");
                List<INPUT> inputs = new List<INPUT>();
                for (int i = 0; i < text.Length; i++)
                {
                    char c = text[i];
                    if (c == '\n')
                    {
                        AddKeyStroke(inputs, 0x0D);
                    }
                    else
                    {
                        INPUT down = new INPUT();
                        down.type = INPUT_KEYBOARD;
                        down.data.ki.wVk = 0;
                        down.data.ki.wScan = c;
                        down.data.ki.dwFlags = KEYEVENTF_KEYDOWN | KEYEVENTF_UNICODE;
                        inputs.Add(down);

                        INPUT up = new INPUT();
                        up.type = INPUT_KEYBOARD;
                        up.data.ki.wVk = 0;
                        up.data.ki.wScan = c;
                        up.data.ki.dwFlags = KEYEVENTF_KEYUP | KEYEVENTF_UNICODE;
                        inputs.Add(up);
                    }
                }
                if (!dryRun) SendInputBatch(inputs);
                return result;
            }
            else if (action == "hotkey")
            {
                List<string> parts = new List<string>();
                List<object> keysList = p.GetList("keys");
                if (keysList != null)
                {
                    foreach (object item in keysList)
                    {
                        string s = item as string;
                        if (!string.IsNullOrEmpty(s)) parts.Add(s);
                    }
                }
                else
                {
                    string keysStr = p.GetString("keys", "");
                    string[] split = keysStr.Split(new char[] { '+', '-' }, StringSplitOptions.RemoveEmptyEntries);
                    foreach (string s in split)
                    {
                        parts.Add(s);
                    }
                }

                List<ushort> vks = new List<ushort>();
                foreach (string part in parts)
                {
                    ushort vk = ParseKeyName(part.Trim());
                    if (vk != 0)
                    {
                        vks.Add(vk);
                        result.Vks.Add((int)vk);
                    }
                }

                if (vks.Count == 0)
                {
                    throw new DeskException("INVALID_ARGS", "hotkey requires at least one valid key.");
                }

                List<INPUT> inputs = new List<INPUT>();
                foreach (ushort vk in vks)
                {
                    INPUT down = new INPUT();
                    down.type = INPUT_KEYBOARD;
                    down.data.ki.wVk = vk;
                    down.data.ki.dwFlags = KEYEVENTF_KEYDOWN;
                    inputs.Add(down);
                }

                for (int i = vks.Count - 1; i >= 0; i--)
                {
                    INPUT up = new INPUT();
                    up.type = INPUT_KEYBOARD;
                    up.data.ki.wVk = vks[i];
                    up.data.ki.dwFlags = KEYEVENTF_KEYUP;
                    inputs.Add(up);
                }

                if (!dryRun) SendInputBatch(inputs);
                return result;
            }
            else if (action == "scroll")
            {
                int deltaY = p.GetInt("deltaY", 0);
                int deltaX = p.GetInt("deltaX", 0);
                List<INPUT> inputs = new List<INPUT>();

                if (deltaY != 0)
                {
                    INPUT mi = new INPUT();
                    mi.type = INPUT_MOUSE;
                    mi.data.mi.mouseData = (uint)(deltaY * 120);
                    mi.data.mi.dwFlags = MOUSEEVENTF_WHEEL;
                    inputs.Add(mi);
                }
                if (deltaX != 0)
                {
                    INPUT mi = new INPUT();
                    mi.type = INPUT_MOUSE;
                    mi.data.mi.mouseData = (uint)(deltaX * 120);
                    mi.data.mi.dwFlags = MOUSEEVENTF_HWHEEL;
                    inputs.Add(mi);
                }

                if (!dryRun && inputs.Count > 0)
                {
                    SendInputBatch(inputs);
                }
                return result;
            }
            else
            {
                throw new DeskException("INVALID_ARGS", "Unknown input action: " + action);
            }
        }

        private static void AddKeyStroke(List<INPUT> inputs, ushort vk)
        {
            INPUT down = new INPUT();
            down.type = INPUT_KEYBOARD;
            down.data.ki.wVk = vk;
            down.data.ki.dwFlags = KEYEVENTF_KEYDOWN;
            inputs.Add(down);

            INPUT up = new INPUT();
            up.type = INPUT_KEYBOARD;
            up.data.ki.wVk = vk;
            up.data.ki.dwFlags = KEYEVENTF_KEYUP;
            inputs.Add(up);
        }

        private static ushort ParseKeyName(string name)
        {
            string n = name.ToLowerInvariant();
            if (n == "ctrl" || n == "control") return 0x11;
            if (n == "alt") return 0x12;
            if (n == "shift") return 0x10;
            if (n == "win" || n == "meta" || n == "command") return 0x5B;
            if (n == "enter" || n == "return") return 0x0D;
            if (n == "tab") return 0x09;
            if (n == "esc" || n == "escape") return 0x1B;
            if (n == "space") return 0x20;
            if (n == "backspace") return 0x08;
            if (n == "delete" || n == "del") return 0x2E;
            if (n == "up") return 0x26;
            if (n == "down") return 0x28;
            if (n == "left") return 0x25;
            if (n == "right") return 0x27;
            if (n == "home") return 0x24;
            if (n == "end") return 0x23;
            if (n == "pgup" || n == "pageup") return 0x21;
            if (n == "pgdn" || n == "pagedown") return 0x22;
            if (n.Length == 1)
            {
                char c = char.ToUpperInvariant(n[0]);
                if (c >= 'A' && c <= 'Z') return (ushort)c;
                if (c >= '0' && c <= '9') return (ushort)c;
            }
            if (n.StartsWith("f") && n.Length <= 3)
            {
                int fNum;
                if (int.TryParse(n.Substring(1), out fNum))
                {
                    if (fNum >= 1 && fNum <= 12) return (ushort)(0x70 + (fNum - 1));
                }
            }
            return 0;
        }

        private static void SendInputBatch(List<INPUT> inputs)
        {
            if (inputs.Count == 0) return;
            INPUT[] arr = inputs.ToArray();
            uint sent = SendInput((uint)arr.Length, arr, Marshal.SizeOf(typeof(INPUT)));
            if (sent < arr.Length)
            {
                throw new DeskException("E_INPUT_PARTIAL", "SendInput sent " + sent + " of " + arr.Length + " events.");
            }
        }
    }
}
