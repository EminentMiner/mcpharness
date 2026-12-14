using System;
using System.Collections.Generic;
using System.IO;

namespace McpDesk
{
    public class Program
    {
        [STAThread]
        public static void Main(string[] args)
        {
            bool dpiAware = false;
            try
            {
                dpiAware = Dpi.EnsureDpiAware();
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine("Failed to set DPI awareness: " + ex.Message);
            }

            Stream input = Console.OpenStandardInput();
            Stream output = Console.OpenStandardOutput();

            while (true)
            {
                Dictionary<string, object> req = null;
                try
                {
                    req = Protocol.ReadFrame(input);
                    if (req == null) break;
                }
                catch (DeskException dex)
                {
                    Console.Error.WriteLine("Protocol DeskException: " + dex.Message);
                    break;
                }
                catch (Exception ex)
                {
                    Console.Error.WriteLine("Protocol Exception: " + ex.Message);
                    break;
                }

                long id = req.GetInt("id", 0);
                string op = req.GetString("op", "").ToLowerInvariant();
                Dictionary<string, object> p = req.GetDict("params");
                if (p == null) p = new Dictionary<string, object>();

                Dictionary<string, object> resp = new Dictionary<string, object>();
                resp["id"] = id;

                try
                {
                    if (op == "ping")
                    {
                        Dictionary<string, object> res = new Dictionary<string, object>();
                        res["status"] = "ok";
                        res["pong"] = true;
                        res["pid"] = System.Diagnostics.Process.GetCurrentProcess().Id;
                        res["dpiAware"] = dpiAware;
                        res["time"] = DateTime.UtcNow.ToString("o");
                        resp["ok"] = true;
                        resp["result"] = res;
                    }
                    else if (op == "monitors")
                    {
                        List<MonitorInfo> monitors = Dpi.GetMonitors();
                        VirtualBounds vb = Dpi.GetVirtualBounds();

                        List<object> monList = new List<object>();
                        foreach (MonitorInfo mi in monitors)
                        {
                            Dictionary<string, object> md = new Dictionary<string, object>();
                            md["index"] = mi.Index;
                            md["x"] = mi.X;
                            md["y"] = mi.Y;
                            md["width"] = mi.Width;
                            md["height"] = mi.Height;
                            md["dpi"] = mi.Dpi;
                            md["primary"] = mi.Primary;
                            monList.Add(md);
                        }

                        Dictionary<string, object> vbDict = new Dictionary<string, object>();
                        vbDict["x"] = vb.X;
                        vbDict["y"] = vb.Y;
                        vbDict["width"] = vb.Width;
                        vbDict["height"] = vb.Height;

                        Dictionary<string, object> res = new Dictionary<string, object>();
                        res["monitors"] = monList;
                        res["virtualBounds"] = vbDict;

                        resp["ok"] = true;
                        resp["result"] = res;
                    }
                    else if (op == "windows")
                    {
                        bool includeMin = p.GetBool("includeMinimized", false);
                        List<WindowInfo> windows = Capture.ListWindows(includeMin);

                        List<object> winList = new List<object>();
                        foreach (WindowInfo wi in windows)
                        {
                            Dictionary<string, object> bounds = new Dictionary<string, object>();
                            bounds["x"] = wi.X;
                            bounds["y"] = wi.Y;
                            bounds["width"] = wi.Width;
                            bounds["height"] = wi.Height;

                            Dictionary<string, object> wd = new Dictionary<string, object>();
                            wd["hwnd"] = wi.Hwnd;
                            wd["title"] = wi.Title;
                            wd["processName"] = wi.ProcessName;
                            wd["pid"] = wi.Pid;
                            wd["bounds"] = bounds;
                            wd["foreground"] = wi.IsForeground;
                            wd["protected"] = Capture.IsProtectedWindow(wi.ProcessName, wi.Title);
                            wd["minimized"] = wi.IsMinimized;
                            winList.Add(wd);
                        }

                        Dictionary<string, object> res = new Dictionary<string, object>();
                        res["windows"] = winList;
                        resp["ok"] = true;
                        resp["result"] = res;
                    }
                    else if (op == "capture")
                    {
                        CaptureResult cr = Capture.CaptureScreenOrWindow(p);
                        Dictionary<string, object> res = new Dictionary<string, object>();
                        res["shotId"] = cr.ShotId;
                        res["originX"] = cr.OriginX;
                        res["originY"] = cr.OriginY;
                        res["width"] = cr.Width;
                        res["height"] = cr.Height;
                        res["rawWidth"] = cr.RawWidth;
                        res["rawHeight"] = cr.RawHeight;
                        res["format"] = cr.Format;
                        res["mimeType"] = (cr.Format == "png") ? "image/png" : "image/jpeg";
                        res["imageBase64"] = cr.DataBase64;
                        res["scale"] = cr.Scale;
                        res["monitor"] = cr.MonitorIndex;
                        res["windowTitle"] = cr.WindowTitle ?? "";
                        res["hwnd"] = cr.Hwnd ?? "";
                        res["redactedCount"] = cr.RedactedCount;
                        res["uiaTimedOut"] = cr.UiaTimedOut;
                        res["elementsTotal"] = cr.ElementsTotal;
                        res["elements"] = cr.Elements;

                        resp["ok"] = true;
                        resp["result"] = res;
                    }
                    else if (op == "input")
                    {
                        Input.InputResult ir = Input.ExecuteInput(p);
                        Dictionary<string, object> res = new Dictionary<string, object>();
                        res["ok"] = true;
                        res["success"] = true;
                        res["action"] = p.GetString("action", "");
                        res["screenX"] = ir.ScreenX;
                        res["screenY"] = ir.ScreenY;
                        res["activated"] = ir.Activated;
                        if (ir.DryRun)
                        {
                            res["dryRun"] = true;
                            res["vks"] = ir.Vks;
                        }
                        resp["ok"] = true;
                        resp["result"] = res;
                    }
                    else if (op == "uia_action")
                    {
                        string action = p.GetString("action", "");
                        string shotId = p.GetString("shotId", "");
                        string refId = p.GetString("ref", "");
                        string val = p.GetString("value", "");
                        string expectedHwnd = p.GetString("expectedHwnd", "");

                        bool stillRunning;
                        string actionRes = UiaSnapshot.ExecuteUiaAction(action, shotId, refId, val, expectedHwnd, out stillRunning);
                        Dictionary<string, object> res = new Dictionary<string, object>();
                        res["ok"] = true;
                        res["action"] = action;
                        res["ref"] = refId;
                        res["actionResult"] = actionRes;
                        res["stillRunning"] = stillRunning;
                        if (action == "toggle" && !stillRunning)
                        {
                            res["state"] = actionRes;
                        }
                        resp["ok"] = true;
                        resp["result"] = res;
                    }
                    else if (op == "quit")
                    {
                        Dictionary<string, object> res = new Dictionary<string, object>();
                        res["quitting"] = true;
                        resp["ok"] = true;
                        resp["result"] = res;
                        Protocol.WriteFrame(output, resp);
                        break;
                    }
                    else
                    {
                        throw new DeskException("INVALID_ARGS", "Unknown operation: " + op);
                    }
                }
                catch (DeskException dex)
                {
                    resp["ok"] = false;
                    Dictionary<string, object> err = new Dictionary<string, object>();
                    err["code"] = dex.Code;
                    err["message"] = dex.Message;
                    resp["error"] = err;
                }
                catch (Exception ex)
                {
                    resp["ok"] = false;
                    Dictionary<string, object> err = new Dictionary<string, object>();
                    err["code"] = "INTERNAL";
                    err["message"] = ex.Message;
                    resp["error"] = err;
                }

                try
                {
                    Protocol.WriteFrame(output, resp);
                }
                catch (Exception ex)
                {
                    Console.Error.WriteLine("Failed to write response frame: " + ex.Message);
                    break;
                }
            }
        }
    }
}
