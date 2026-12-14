using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text.RegularExpressions;
using System.Threading;

namespace McpDesk
{
    public class WindowInfo
    {
        public string Hwnd { get; set; }
        public string Title { get; set; }
        public string ProcessName { get; set; }
        public int Pid { get; set; }
        public int X { get; set; }
        public int Y { get; set; }
        public int Width { get; set; }
        public int Height { get; set; }
        public bool IsForeground { get; set; }
        public bool IsMinimized { get; set; }
    }

    public class CaptureResult
    {
        public string ShotId { get; set; }
        public int OriginX { get; set; }
        public int OriginY { get; set; }
        public int Width { get; set; }
        public int Height { get; set; }
        public int RawWidth { get; set; }
        public int RawHeight { get; set; }
        public string Format { get; set; }
        public string DataBase64 { get; set; }
        public int RedactedCount { get; set; }
        public bool UiaTimedOut { get; set; }
        public int ElementsTotal { get; set; }
        public List<object> Elements { get; set; }
        public string WindowTitle { get; set; }
        public string Hwnd { get; set; }
        public int MonitorIndex { get; set; }
        public double Scale { get; set; }
    }

    public static class Capture
    {
        private const int DWMWA_EXTENDED_FRAME_BOUNDS = 9;
        private const int PW_RENDERFULLCONTENT = 2;

        [DllImport("user32.dll")]
        private static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

        private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

        [DllImport("user32.dll")]
        private static extern bool IsWindowVisible(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern bool IsIconic(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern int GetWindowTextLength(IntPtr hWnd);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern int GetWindowText(IntPtr hWnd, System.Text.StringBuilder lpString, int nMaxCount);

        [DllImport("user32.dll")]
        private static extern IntPtr GetForegroundWindow();

        [DllImport("user32.dll")]
        private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

        [DllImport("user32.dll")]
        private static extern bool GetWindowRect(IntPtr hWnd, out Dpi.RECT lpRect);

        [DllImport("dwmapi.dll")]
        private static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out Dpi.RECT pvAttribute, int cbAttribute);

        [DllImport("user32.dll")]
        private static extern bool PrintWindow(IntPtr hwnd, IntPtr hdcBlt, uint nFlags);

        [DllImport("user32.dll")]
        private static extern IntPtr GetDC(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern int ReleaseDC(IntPtr hWnd, IntPtr hDC);

        [DllImport("user32.dll")]
        private static extern bool IsWindow(IntPtr hWnd);

        private static long shotCounter = 0;

        public static List<WindowInfo> ListWindows(bool includeMinimized)
        {
            List<WindowInfo> list = new List<WindowInfo>();
            IntPtr fgHwnd = GetForegroundWindow();

            EnumWindows(delegate (IntPtr hWnd, IntPtr lParam)
            {
                if (!IsWindowVisible(hWnd)) return true;
                bool minimized = IsIconic(hWnd);
                if (!includeMinimized && minimized) return true;

                int len = GetWindowTextLength(hWnd);
                if (len <= 0) return true;

                System.Text.StringBuilder sb = new System.Text.StringBuilder(len + 1);
                GetWindowText(hWnd, sb, sb.Capacity);
                string title = sb.ToString().Trim();
                if (string.IsNullOrEmpty(title)) return true;

                Dpi.RECT rect;
                int hr = DwmGetWindowAttribute(hWnd, DWMWA_EXTENDED_FRAME_BOUNDS, out rect, Marshal.SizeOf(typeof(Dpi.RECT)));
                if (hr != 0 || (rect.Right - rect.Left <= 0) || (rect.Bottom - rect.Top <= 0))
                {
                    if (!GetWindowRect(hWnd, out rect)) return true;
                }

                int w = rect.Right - rect.Left;
                int h = rect.Bottom - rect.Top;
                if (w <= 2 || h <= 2) return true;

                uint pid = 0;
                GetWindowThreadProcessId(hWnd, out pid);
                string procName = "";
                try
                {
                    Process proc = Process.GetProcessById((int)pid);
                    procName = proc.ProcessName;
                }
                catch (Exception) { }

                WindowInfo wi = new WindowInfo();
                wi.Hwnd = "0x" + hWnd.ToInt64().ToString("X");
                wi.Title = title;
                wi.ProcessName = procName;
                wi.Pid = (int)pid;
                wi.X = rect.Left;
                wi.Y = rect.Top;
                wi.Width = w;
                wi.Height = h;
                wi.IsForeground = (hWnd == fgHwnd);
                wi.IsMinimized = minimized;

                list.Add(wi);
                return true;
            }, IntPtr.Zero);

            return list;
        }

        public static bool IsProtectedWindow(string processName, string title)
        {
            if (string.IsNullOrEmpty(processName)) processName = "";
            string p = processName.ToLowerInvariant();
            if (p.EndsWith(".exe")) p = p.Substring(0, p.Length - 4);

            if (p == "consent" || p == "credentialuibroker" || p == "keepass" || p == "keepassxc" || p == "1password" || p == "bitwarden")
            {
                return true;
            }

            if (string.IsNullOrEmpty(title)) title = "";
            string adminPort = Environment.GetEnvironmentVariable("MCPH_ADMIN_PORT");
            if (string.IsNullOrEmpty(adminPort)) adminPort = "7802";
            if (Regex.IsMatch(title, "mcph.*Admin", RegexOptions.IgnoreCase) ||
                title.IndexOf("mcp harness admin", StringComparison.OrdinalIgnoreCase) >= 0 ||
                title.IndexOf("mcph - approve connection", StringComparison.OrdinalIgnoreCase) >= 0 ||
                title.Contains("127.0.0.1:" + adminPort) ||
                title.Contains("localhost:" + adminPort))
            {
                return true;
            }

            return false;
        }

        public static bool IsProtectedHwnd(IntPtr hWnd)
        {
            if (hWnd == IntPtr.Zero) return false;
            string procName;
            string title;
            ReadWindowIdentity(hWnd, out procName, out title);
            return IsProtectedWindow(procName, title);
        }

        public static string DescribeWindow(IntPtr hWnd)
        {
            if (hWnd == IntPtr.Zero) return "nothing (off screen)";
            string procName;
            string title;
            ReadWindowIdentity(hWnd, out procName, out title);
            return "\"" + title + "\" (" + procName + ", hwnd 0x" + hWnd.ToInt64().ToString("X") + ")";
        }

        private static void ReadWindowIdentity(IntPtr hWnd, out string procName, out string title)
        {
            uint pid = 0;
            GetWindowThreadProcessId(hWnd, out pid);
            procName = "";
            if (pid != 0)
            {
                try
                {
                    procName = Process.GetProcessById((int)pid).ProcessName;
                }
                catch (Exception) { }
            }
            title = "";
            try
            {
                int tLen = GetWindowTextLength(hWnd);
                if (tLen > 0)
                {
                    System.Text.StringBuilder sb = new System.Text.StringBuilder(tLen + 1);
                    GetWindowText(hWnd, sb, sb.Capacity);
                    title = sb.ToString();
                }
            }
            catch (Exception) { }
        }

        public static CaptureResult CaptureScreenOrWindow(Dictionary<string, object> p)
        {
            if (Input.IsSecureDesktop())
            {
                throw new DeskException("E_SECURE_DESKTOP", "Cannot capture screen/window on secure desktop.");
            }

            string mode = p.GetString("action", p.GetString("mode", "screen")).ToLowerInvariant();
            int maxDim = p.GetInt("maxDim", 1280);
            if (maxDim < 128) maxDim = 128;
            if (maxDim > 2560) maxDim = 2560;

            string format = p.GetString("format", "jpeg").ToLowerInvariant();
            int quality = p.GetInt("quality", 80);
            if (quality < 10) quality = 10;
            if (quality > 100) quality = 100;
            bool includeUia = p.GetBool("includeUia", true);

            Bitmap bmp = null;
            int originX = 0;
            int originY = 0;
            int rawWidth = 0;
            int rawHeight = 0;
            IntPtr targetHwnd = IntPtr.Zero;
            int redactedCount = 0;
            string capturedWindowTitle = "";
            string capturedHwnd = "";
            int capturedMonitor = 0;

            if (mode == "window")
            {
                string hwndStr = p.GetString("hwnd", "");
                string titleContains = p.GetString("titleContains", "");

                if (!string.IsNullOrEmpty(hwndStr))
                {
                    try
                    {
                        if (hwndStr.StartsWith("0x", StringComparison.OrdinalIgnoreCase))
                        {
                            targetHwnd = new IntPtr(Convert.ToInt64(hwndStr.Substring(2), 16));
                        }
                        else
                        {
                            targetHwnd = new IntPtr(Convert.ToInt64(hwndStr));
                        }
                    }
                    catch (Exception) { }

                    if (targetHwnd == IntPtr.Zero || !IsWindow(targetHwnd))
                    {
                        throw new DeskException("WINDOW_NOT_FOUND", "Target window not found or invalid: " + hwndStr);
                    }
                }

                if (targetHwnd == IntPtr.Zero || !IsWindow(targetHwnd))
                {
                    List<WindowInfo> windows = ListWindows(false);
                    foreach (WindowInfo wi in windows)
                    {
                        if (!string.IsNullOrEmpty(titleContains) && wi.Title.IndexOf(titleContains, StringComparison.OrdinalIgnoreCase) >= 0)
                        {
                            targetHwnd = new IntPtr(Convert.ToInt64(wi.Hwnd.Substring(2), 16));
                            break;
                        }
                    }
                    if (targetHwnd == IntPtr.Zero && string.IsNullOrEmpty(titleContains))
                    {
                        targetHwnd = GetForegroundWindow();
                    }
                }

                if (targetHwnd == IntPtr.Zero || !IsWindow(targetHwnd))
                {
                    throw new DeskException("WINDOW_NOT_FOUND", "Target window not found or invalid.");
                }

                if (IsIconic(targetHwnd))
                {
                    throw new DeskException("WINDOW_NOT_FOUND", "Target window is minimized.");
                }

                uint pid = 0;
                GetWindowThreadProcessId(targetHwnd, out pid);
                string procName = "";
                try
                {
                    procName = Process.GetProcessById((int)pid).ProcessName;
                }
                catch (Exception) { }

                int tLen = GetWindowTextLength(targetHwnd);
                System.Text.StringBuilder sb = new System.Text.StringBuilder(tLen + 1);
                GetWindowText(targetHwnd, sb, sb.Capacity);
                string winTitle = sb.ToString();

                if (IsProtectedWindow(procName, winTitle))
                {
                    throw new DeskException("DESK_UNAVAILABLE", "Refused capture of protected window: " + procName);
                }

                capturedWindowTitle = winTitle;
                capturedHwnd = "0x" + targetHwnd.ToInt64().ToString("X");

                Dpi.RECT rect;
                int hr = DwmGetWindowAttribute(targetHwnd, DWMWA_EXTENDED_FRAME_BOUNDS, out rect, Marshal.SizeOf(typeof(Dpi.RECT)));
                if (hr != 0 || (rect.Right - rect.Left <= 0) || (rect.Bottom - rect.Top <= 0))
                {
                    GetWindowRect(targetHwnd, out rect);
                }

                originX = rect.Left;
                originY = rect.Top;
                rawWidth = rect.Right - rect.Left;
                rawHeight = rect.Bottom - rect.Top;

                if (rawWidth <= 0 || rawHeight <= 0)
                {
                    throw new DeskException("WINDOW_NOT_FOUND", "Target window has zero size.");
                }

                try
                {
                    bmp = new Bitmap(rawWidth, rawHeight, PixelFormat.Format32bppArgb);
                    using (Graphics g = Graphics.FromImage(bmp))
                    {
                        IntPtr hdc = g.GetHdc();
                        bool printed = PrintWindow(targetHwnd, hdc, PW_RENDERFULLCONTENT);
                        g.ReleaseHdc(hdc);

                        if (!printed)
                        {
                            g.CopyFromScreen(originX, originY, 0, 0, new Size(rawWidth, rawHeight), CopyPixelOperation.SourceCopy);
                        }
                    }
                }
                catch (System.ComponentModel.Win32Exception wex)
                {
                    if (bmp != null) { bmp.Dispose(); }
                    throw WrapCaptureException(wex, wex.NativeErrorCode);
                }
                catch (Exception ex)
                {
                    if (bmp != null) { bmp.Dispose(); }
                    throw WrapCaptureException(ex, 0);
                }
            }
            else
            {
                List<MonitorInfo> monitors = Dpi.GetMonitors();
                int monitorIdx = p.GetInt("monitor", -1);
                MonitorInfo selMon = null;

                if (monitorIdx >= 0)
                {
                    foreach (MonitorInfo m in monitors)
                    {
                        if (m.Index == monitorIdx)
                        {
                            selMon = m;
                            break;
                        }
                    }
                    if (selMon == null)
                    {
                        throw new DeskException("INVALID_ARGS", "Monitor index out of range: " + monitorIdx);
                    }
                }
                else
                {
                    foreach (MonitorInfo m in monitors)
                    {
                        if (m.Primary)
                        {
                            selMon = m;
                            break;
                        }
                    }
                    if (selMon == null && monitors.Count > 0)
                    {
                        selMon = monitors[0];
                    }
                }

                if (selMon == null)
                {
                    VirtualBounds vb = Dpi.GetVirtualBounds();
                    originX = vb.X;
                    originY = vb.Y;
                    rawWidth = vb.Width;
                    rawHeight = vb.Height;
                }
                else
                {
                    originX = selMon.X;
                    originY = selMon.Y;
                    rawWidth = selMon.Width;
                    rawHeight = selMon.Height;
                    capturedMonitor = selMon.Index;
                }

                if (rawWidth <= 0 || rawHeight <= 0)
                {
                    throw new DeskException("DESK_UNAVAILABLE", "No active display surface available (0x0 virtual bounds).");
                }

                try
                {
                    bmp = new Bitmap(rawWidth, rawHeight, PixelFormat.Format32bppArgb);
                    using (Graphics g = Graphics.FromImage(bmp))
                    {
                        g.CopyFromScreen(originX, originY, 0, 0, new Size(rawWidth, rawHeight), CopyPixelOperation.SourceCopy);
                    }
                }
                catch (System.ComponentModel.Win32Exception wex)
                {
                    if (bmp != null) { bmp.Dispose(); }
                    throw WrapCaptureException(wex, wex.NativeErrorCode);
                }
                catch (Exception ex)
                {
                    if (bmp != null) { bmp.Dispose(); }
                    throw WrapCaptureException(ex, 0);
                }

                IntPtr fg = GetForegroundWindow();
                List<WindowInfo> windows = ListWindows(false);
                foreach (WindowInfo wi in windows)
                {
                    if (IsProtectedWindow(wi.ProcessName, wi.Title))
                    {
                        if (wi.X < originX + rawWidth && wi.X + wi.Width > originX &&
                            wi.Y < originY + rawHeight && wi.Y + wi.Height > originY)
                        {
                            if (wi.ProcessName.ToLowerInvariant().Contains("consent") || wi.ProcessName.ToLowerInvariant().Contains("credentialuibroker"))
                            {
                                if (new IntPtr(Convert.ToInt64(wi.Hwnd.Substring(2), 16)) == fg)
                                {
                                    bmp.Dispose();
                                    throw new DeskException("DESK_UNAVAILABLE", "Refused capture: sensitive foreground window active.");
                                }
                            }

                            int x1 = Math.Max(originX, wi.X);
                            int y1 = Math.Max(originY, wi.Y);
                            int x2 = Math.Min(originX + rawWidth, wi.X + wi.Width);
                            int y2 = Math.Min(originY + rawHeight, wi.Y + wi.Height);
                            int rx = x1 - originX;
                            int ry = y1 - originY;
                            int rw = x2 - x1;
                            int rh = y2 - y1;

                            if (rw > 0 && rh > 0)
                            {
                                using (Graphics gRedact = Graphics.FromImage(bmp))
                                {
                                    gRedact.FillRectangle(Brushes.Black, rx, ry, rw, rh);
                                }
                                redactedCount++;
                            }
                        }
                    }
                }
            }

            Bitmap finalBmp = bmp;
            if (rawWidth > maxDim || rawHeight > maxDim)
            {
                double scale = Math.Min((double)maxDim / rawWidth, (double)maxDim / rawHeight);
                int newW = (int)(rawWidth * scale);
                int newH = (int)(rawHeight * scale);
                if (newW < 1) newW = 1;
                if (newH < 1) newH = 1;

                Bitmap resized = new Bitmap(newW, newH, PixelFormat.Format32bppArgb);
                using (Graphics g = Graphics.FromImage(resized))
                {
                    g.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.HighQualityBicubic;
                    g.DrawImage(bmp, 0, 0, newW, newH);
                }
                bmp.Dispose();
                finalBmp = resized;
            }

            string shotId = "s_" + Interlocked.Increment(ref shotCounter);
            string base64Data = "";
            using (MemoryStream ms = new MemoryStream())
            {
                if (format == "png")
                {
                    finalBmp.Save(ms, ImageFormat.Png);
                }
                else
                {
                    ImageCodecInfo jpgCodec = GetEncoder(ImageFormat.Jpeg);
                    if (jpgCodec != null)
                    {
                        EncoderParameters ep = new EncoderParameters(1);
                        ep.Param[0] = new EncoderParameter(Encoder.Quality, (long)quality);
                        finalBmp.Save(ms, jpgCodec, ep);
                    }
                    else
                    {
                        finalBmp.Save(ms, ImageFormat.Jpeg);
                    }
                }

                byte[] bytes = ms.ToArray();
                if (bytes.Length > 10 * 1024 * 1024)
                {
                    finalBmp.Dispose();
                    throw new DeskException("IMAGE_TOO_LARGE", "Captured image exceeds 10MB limit.");
                }
                base64Data = Convert.ToBase64String(bytes);
            }

            UiaSnapshot.RegisterShot(shotId, targetHwnd, originX, originY, rawWidth, rawHeight);

            List<object> uiaElements = new List<object>();
            int uiaTotal = 0;
            bool uiaTimedOut = false;

            if (includeUia)
            {
                IntPtr uiaHwnd = targetHwnd;
                if (uiaHwnd == IntPtr.Zero)
                {
                    uiaHwnd = GetForegroundWindow();
                }

                // Its pixels are blacked out above; its control names and values must not leak either.
                bool readable = uiaHwnd != IntPtr.Zero && !IsProtectedHwnd(uiaHwnd);
                try
                {
                    if (readable)
                    {
                        UiaSnapshotResult uiaRes = UiaSnapshot.CaptureSnapshot(shotId, uiaHwnd, p.GetString("query", ""));
                        uiaElements = uiaRes.Elements;
                        uiaTotal = uiaRes.Total;
                        uiaTimedOut = uiaRes.TimedOut;
                    }
                }
                catch (Exception ex)
                {
                    Console.Error.WriteLine("UIA capture error: " + ex.Message);
                    uiaTimedOut = true;
                }
            }

            int finalWidth = finalBmp.Width;
            int finalHeight = finalBmp.Height;
            finalBmp.Dispose();

            CaptureResult res = new CaptureResult();
            res.ShotId = shotId;
            res.OriginX = originX;
            res.OriginY = originY;
            res.Width = finalWidth;
            res.Height = finalHeight;
            res.RawWidth = rawWidth;
            res.RawHeight = rawHeight;
            res.Format = format;
            res.DataBase64 = base64Data;
            res.RedactedCount = redactedCount;
            res.UiaTimedOut = uiaTimedOut;
            res.ElementsTotal = uiaTotal;
            res.Elements = uiaElements;
            res.WindowTitle = capturedWindowTitle;
            res.Hwnd = capturedHwnd;
            res.MonitorIndex = capturedMonitor;
            res.Scale = (rawWidth > 0) ? ((double)finalWidth / rawWidth) : 1.0;
            return res;
        }

        private static DeskException WrapCaptureException(Exception ex, int nativeErrorCode)
        {
            string msg = ex != null && ex.Message != null ? ex.Message : "Unknown capture error";
            bool handleInvalid = nativeErrorCode == 6 || nativeErrorCode == 5 ||
                msg.IndexOf("handle is invalid", StringComparison.OrdinalIgnoreCase) >= 0 ||
                Input.IsSecureDesktop();
            if (handleInvalid)
            {
                return new DeskException(
                    "E_SECURE_DESKTOP",
                    "Screen capture unavailable (" + msg + "): desktop is locked, headless/disconnected, or secure desktop is active."
                );
            }
            return new DeskException("DESK_UNAVAILABLE", "Desktop capture failed: " + msg);
        }

        private static ImageCodecInfo GetEncoder(ImageFormat format)
        {
            ImageCodecInfo[] codecs = ImageCodecInfo.GetImageEncoders();
            for (int i = 0; i < codecs.Length; i++)
            {
                if (codecs[i].FormatID == format.Guid)
                {
                    return codecs[i];
                }
            }
            return null;
        }
    }
}
