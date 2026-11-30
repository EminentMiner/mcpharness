using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

namespace McpDesk
{
    public class MonitorInfo
    {
        public int Index { get; set; }
        public int X { get; set; }
        public int Y { get; set; }
        public int Width { get; set; }
        public int Height { get; set; }
        public int Dpi { get; set; }
        public bool Primary { get; set; }
    }

    public class VirtualBounds
    {
        public int X { get; set; }
        public int Y { get; set; }
        public int Width { get; set; }
        public int Height { get; set; }
    }

    public static class Dpi
    {
        private const int SM_XVIRTUALSCREEN = 76;
        private const int SM_YVIRTUALSCREEN = 77;
        private const int SM_CXVIRTUALSCREEN = 78;
        private const int SM_CYVIRTUALSCREEN = 79;

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool SetProcessDPIAware();

        [DllImport("user32.dll", SetLastError = true)]
        private static extern int SetProcessDpiAwarenessContext(IntPtr dpiContext);

        [DllImport("user32.dll")]
        private static extern int GetSystemMetrics(int smIndex);

        [DllImport("user32.dll")]
        private static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr lprcClip, MonitorEnumProc lpfnEnum, IntPtr dwData);

        private delegate bool MonitorEnumProc(IntPtr hMonitor, IntPtr hdcMonitor, ref RECT lprcMonitor, IntPtr dwData);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern bool GetMonitorInfoW(IntPtr hMonitor, ref MONITORINFOEX lpmi);

        [DllImport("shcore.dll")]
        private static extern int GetDpiForMonitor(IntPtr hmonitor, int dpiType, out uint dpiX, out uint dpiY);

        [StructLayout(LayoutKind.Sequential)]
        public struct RECT
        {
            public int Left;
            public int Top;
            public int Right;
            public int Bottom;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        public struct MONITORINFOEX
        {
            public int cbSize;
            public RECT rcMonitor;
            public RECT rcWork;
            public uint dwFlags;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
            public string szDevice;
        }

        public static bool EnsureDpiAware()
        {
            try
            {
                int hr = SetProcessDpiAwarenessContext((IntPtr)(-4));
                if (hr != 0) return true;
            }
            catch (DllNotFoundException) { }
            catch (EntryPointNotFoundException) { }

            try
            {
                return SetProcessDPIAware();
            }
            catch (Exception)
            {
                return false;
            }
        }

        public static List<MonitorInfo> GetMonitors()
        {
            List<MonitorInfo> list = new List<MonitorInfo>();
            int index = 0;

            EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, delegate (IntPtr hMonitor, IntPtr hdcMonitor, ref RECT lprcMonitor, IntPtr dwData)
            {
                MONITORINFOEX mi = new MONITORINFOEX();
                mi.cbSize = Marshal.SizeOf(typeof(MONITORINFOEX));
                if (GetMonitorInfoW(hMonitor, ref mi))
                {
                    bool primary = (mi.dwFlags & 1) != 0;
                    int x = mi.rcMonitor.Left;
                    int y = mi.rcMonitor.Top;
                    int w = mi.rcMonitor.Right - mi.rcMonitor.Left;
                    int h = mi.rcMonitor.Bottom - mi.rcMonitor.Top;

                    int dpi = 96;
                    try
                    {
                        uint dpiX, dpiY;

                        if (GetDpiForMonitor(hMonitor, 0, out dpiX, out dpiY) == 0)
                        {
                            dpi = (int)dpiX;
                        }
                    }
                    catch (DllNotFoundException) { }
                    catch (EntryPointNotFoundException) { }

                    MonitorInfo info = new MonitorInfo();
                    info.Index = index++;
                    info.X = x;
                    info.Y = y;
                    info.Width = w;
                    info.Height = h;
                    info.Dpi = dpi;
                    info.Primary = primary;
                    list.Add(info);
                }
                return true;
            }, IntPtr.Zero);

            if (list.Count == 0)
            {
                MonitorInfo fallback = new MonitorInfo();
                fallback.Index = 0;
                fallback.X = 0;
                fallback.Y = 0;
                fallback.Width = GetSystemMetrics(0);
                fallback.Height = GetSystemMetrics(1);
                fallback.Dpi = 96;
                fallback.Primary = true;
                list.Add(fallback);
            }

            return list;
        }

        public static VirtualBounds GetVirtualBounds()
        {
            int vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
            int vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
            int vw = GetSystemMetrics(SM_CXVIRTUALSCREEN);
            int vh = GetSystemMetrics(SM_CYVIRTUALSCREEN);

            if (vw <= 0 || vh <= 0)
            {
                vx = 0;
                vy = 0;
                vw = GetSystemMetrics(0);
                vh = GetSystemMetrics(1);
            }

            VirtualBounds vb = new VirtualBounds();
            vb.X = vx;
            vb.Y = vy;
            vb.Width = vw;
            vb.Height = vh;
            return vb;
        }
    }
}
