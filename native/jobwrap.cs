using System;
using System.Collections.Generic;
using System.IO;
using System.Text;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
using System.Globalization;

namespace McpJobWrap
{
    class Program
    {
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern uint SetErrorMode(uint uMode);

        const uint ES_CONTINUOUS = 0x80000000;
        const uint ES_SYSTEM_REQUIRED = 0x00000001;

        [DllImport("kernel32.dll")]
        static extern uint SetThreadExecutionState(uint esFlags);

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);

        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool SetInformationJobObject(IntPtr hJob, int JobObjectInfoClass, IntPtr lpJobObjectInfo, uint cbJobObjectInfoLength);

        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool QueryInformationJobObject(IntPtr hJob, int JobObjectInfoClass, IntPtr lpJobObjectInfo, uint cbJobObjectInfoLength, out uint lpReturnLength);

        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        static extern bool CreateProcessW(
            string lpApplicationName,
            StringBuilder lpCommandLine,
            IntPtr lpProcessAttributes,
            IntPtr lpThreadAttributes,
            bool bInheritHandles,
            uint dwCreationFlags,
            IntPtr lpEnvironment,
            string lpCurrentDirectory,
            ref STARTUPINFO lpStartupInfo,
            out PROCESS_INFORMATION lpProcessInformation
        );

        [DllImport("kernel32.dll", SetLastError = true)]
        static extern uint ResumeThread(IntPtr hThread);

        [DllImport("kernel32.dll", SetLastError = true)]
        static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);

        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool CloseHandle(IntPtr hObject);

        [DllImport("kernel32.dll", SetLastError = true)]
        static extern IntPtr GetStdHandle(int nStdHandle);

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        static extern SafeFileHandle CreateFileW(
            string lpFileName,
            uint dwDesiredAccess,
            uint dwShareMode,
            IntPtr lpSecurityAttributes,
            uint dwCreationDisposition,
            uint dwFlagsAndAttributes,
            IntPtr hTemplateFile
        );

        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool GetFileInformationByHandle(SafeFileHandle hFile, out BY_HANDLE_FILE_INFORMATION lpFileInformation);

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        static extern uint GetFinalPathNameByHandleW(SafeFileHandle hFile, StringBuilder lpszFilePath, uint cchFilePath, uint dwFlags);

        [StructLayout(LayoutKind.Sequential)]
        struct STARTUPINFO
        {
            public int cb;
            public IntPtr lpReserved;
            public IntPtr lpDesktop;
            public IntPtr lpTitle;
            public uint dwX;
            public uint dwY;
            public uint dwXSize;
            public uint dwYSize;
            public uint dwXCountChars;
            public uint dwYCountChars;
            public uint dwFillAttribute;
            public uint dwFlags;
            public short wShowWindow;
            public short cbReserved2;
            public IntPtr lpReserved2;
            public IntPtr hStdInput;
            public IntPtr hStdOutput;
            public IntPtr hStdError;
        }

        [StructLayout(LayoutKind.Sequential)]
        struct PROCESS_INFORMATION
        {
            public IntPtr hProcess;
            public IntPtr hThread;
            public int dwProcessId;
            public int dwThreadId;
        }

        [StructLayout(LayoutKind.Sequential, Pack = 8)]
        struct JOBOBJECT_BASIC_LIMIT_INFORMATION
        {
            public long PerProcessUserTimeLimit;
            public long PerJobUserTimeLimit;
            public uint LimitFlags;
            public UIntPtr MinimumWorkingSetSize;
            public UIntPtr MaximumWorkingSetSize;
            public ActiveProcessLimitUnion ActiveProcessLimit;
            public UIntPtr Affinity;
            public uint PriorityClass;
            public uint SchedulingClass;
        }

        [StructLayout(LayoutKind.Explicit)]
        struct ActiveProcessLimitUnion
        {
            [FieldOffset(0)]
            public uint ActiveProcessLimit;
        }

        [StructLayout(LayoutKind.Sequential, Pack = 8)]
        struct IO_COUNTERS
        {
            public ulong ReadOperationCount;
            public ulong WriteOperationCount;
            public ulong OtherOperationCount;
            public ulong ReadBytes;
            public ulong WriteBytes;
            public ulong OtherBytes;
        }

        [StructLayout(LayoutKind.Sequential, Pack = 8)]
        struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
        {
            public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
            public IO_COUNTERS IoInfo;
            public UIntPtr ProcessMemoryLimit;
            public UIntPtr JobMemoryLimit;
            public UIntPtr PeakProcessMemoryUsed;
            public UIntPtr PeakJobMemoryUsed;
        }

        [StructLayout(LayoutKind.Sequential, Pack = 8)]
        struct JOBOBJECT_BASIC_ACCOUNTING_INFORMATION
        {
            public long TotalUserTime;
            public long TotalKernelTime;
            public long ThisPeriodTotalUserTime;
            public long ThisPeriodTotalKernelTime;
            public uint TotalPageFaultCount;
            public uint TotalProcesses;
            public uint ActiveProcesses;
            public uint TotalTerminatedProcesses;
        }

        [StructLayout(LayoutKind.Sequential)]
        struct BY_HANDLE_FILE_INFORMATION
        {
            public uint dwFileAttributes;
            public System.Runtime.InteropServices.ComTypes.FILETIME ftCreationTime;
            public System.Runtime.InteropServices.ComTypes.FILETIME ftLastAccessTime;
            public System.Runtime.InteropServices.ComTypes.FILETIME ftLastWriteTime;
            public uint dwVolumeSerialNumber;
            public uint nFileSizeHigh;
            public uint nFileSizeLow;
            public uint nNumberOfLinks;
            public uint nFileIndexHigh;
            public uint nFileIndexLow;
        }

        const uint JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION = 0x00000400;
        const uint JOB_OBJECT_LIMIT_JOB_MEMORY = 0x00000200;
        const uint JOB_OBJECT_LIMIT_ACTIVE_PROCESS = 0x00000008;
        const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;

        const uint CREATE_SUSPENDED = 0x00000004;
        const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
        const uint STARTF_USESTDHANDLES = 0x0100;
        const uint INFINITE = 0xFFFFFFFF;

        static int Main(string[] args)
        {
            if (args.Length >= 1 && args[0] == "--verify-handle")
            {
                if (args.Length != 3)
                {
                    OutputJsonError("INVALID_ARGS", "Usage: jobwrap.exe --verify-handle <expectedRoot> <targetPath>");
                    return 2;
                }
                return VerifyHandleMode(args[1], args[2]);
            }
            if (args.Length == 1 && args[0] == "--keep-awake")
            {
                return KeepAwakeMode();
            }
            return JobWrapMode(args);
        }

        /// <summary>Keeps the system from idling into sleep until stdin closes. The display may still turn off.</summary>
        static int KeepAwakeMode()
        {
            if (SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED) == 0)
            {
                Console.Error.WriteLine("SetThreadExecutionState failed");
                return 1;
            }
            Stream input = Console.OpenStandardInput();
            byte[] buf = new byte[64];
            while (input.Read(buf, 0, buf.Length) > 0) { }
            return 0;
        }

        /// <summary>Checks an existing target by handle or verifies the deepest existing parent of a new path.</summary>
        static int VerifyHandleMode(string expectedRoot, string targetPath)
        {
            string normRoot = ResolveRootPath(expectedRoot);
            if (normRoot == null)
            {
                OutputJsonError("FS_BAD_PATH", "Invalid expectedRoot");
                return 1;
            }

            SafeFileHandle hFile = CreateFileW(
                targetPath,
                0,
                1 | 2 | 4,
                IntPtr.Zero,
                3,
                0x00200000 | 0x02000000,
                IntPtr.Zero
            );

            if (!hFile.IsInvalid)
            {
                BY_HANDLE_FILE_INFORMATION info;
                if (!GetFileInformationByHandle(hFile, out info))
                {
                    int err = Marshal.GetLastWin32Error();
                    hFile.Close();
                    OutputJsonError("FS_BAD_PATH", "Failed to query file info: Win32 error " + err);
                    return 1;
                }

                if ((info.dwFileAttributes & 0x0400) != 0)
                {
                    hFile.Close();
                    OutputJsonError("FS_BAD_PATH", "Reparse point or junction is not allowed");
                    return 1;
                }

                if ((info.dwFileAttributes & 0x0010) == 0 && info.nNumberOfLinks > 1)
                {
                    hFile.Close();
                    OutputJsonError("FS_BAD_PATH", "Hardlinked file is not allowed");
                    return 1;
                }

                uint capacity = 32768;
                StringBuilder sb = new StringBuilder((int)capacity);
                uint len = GetFinalPathNameByHandleW(hFile, sb, capacity, 0);
                if (len == 0 || len >= capacity)
                {
                    capacity = len + 1024;
                    sb = new StringBuilder((int)capacity);
                    len = GetFinalPathNameByHandleW(hFile, sb, capacity, 0);
                }
                hFile.Close();

                if (len == 0)
                {
                    int err = Marshal.GetLastWin32Error();
                    OutputJsonError("FS_BAD_PATH", "GetFinalPathNameByHandleW failed: Win32 error " + err);
                    return 1;
                }

                string finalPath = NormalizeFinalPath(sb.ToString());
                if (IsInsideRoot(finalPath, normRoot))
                {
                    Console.Out.WriteLine("{\"ok\":true,\"finalPath\":\"" + EscapeJson(finalPath) + "\"}");
                    return 0;
                }
                else
                {
                    Console.Out.WriteLine("{\"ok\":false,\"code\":\"FS_OUTSIDE_ROOT\",\"error\":\"Final path escapes expected root\",\"finalPath\":\"" + EscapeJson(finalPath) + "\"}");
                    return 1;
                }
            }
            else
            {
                int err = Marshal.GetLastWin32Error();
                if (err != 2 && err != 3)
                {
                    OutputJsonError("FS_NOT_FOUND", "Failed to open target path: Win32 error " + err);
                    return 1;
                }

                string current = targetPath;
                string tail = "";
                string deepestAncestor = null;

                while (true)
                {
                    string parent = Path.GetDirectoryName(current);
                    if (string.IsNullOrEmpty(parent) || parent == current)
                    {
                        OutputJsonError("FS_BAD_PATH", "Could not find ancestor directory");
                        return 1;
                    }
                    string name = Path.GetFileName(current);
                    if (string.IsNullOrEmpty(name))
                    {
                        OutputJsonError("FS_BAD_PATH", "Invalid target path");
                        return 1;
                    }
                    tail = string.IsNullOrEmpty(tail) ? name : name + "\\" + tail;
                    current = parent;

                    if (Directory.Exists(current) || File.Exists(current))
                    {
                        deepestAncestor = current;
                        break;
                    }
                }

                string[] segments = tail.Split(new char[] { '\\', '/' }, StringSplitOptions.RemoveEmptyEntries);
                for (int i = 0; i < segments.Length; i++)
                {
                    if (segments[i] == "." || segments[i] == "..")
                    {
                        OutputJsonError("FS_BAD_PATH", "Path traversal segments not allowed");
                        return 1;
                    }
                }

                SafeFileHandle hAnc = CreateFileW(
                    deepestAncestor,
                    0,
                    1 | 2 | 4,
                    IntPtr.Zero,
                    3,
                    0x00200000 | 0x02000000,
                    IntPtr.Zero
                );
                if (hAnc.IsInvalid)
                {
                    int ancErr = Marshal.GetLastWin32Error();
                    OutputJsonError("FS_BAD_PATH", "Failed to open ancestor: Win32 error " + ancErr);
                    return 1;
                }

                BY_HANDLE_FILE_INFORMATION ancInfo;
                if (!GetFileInformationByHandle(hAnc, out ancInfo))
                {
                    int ancErr = Marshal.GetLastWin32Error();
                    hAnc.Close();
                    OutputJsonError("FS_BAD_PATH", "Failed to query ancestor info: Win32 error " + ancErr);
                    return 1;
                }

                if ((ancInfo.dwFileAttributes & 0x0400) != 0 || (ancInfo.dwFileAttributes & 0x0010) == 0)
                {
                    hAnc.Close();
                    OutputJsonError("FS_BAD_PATH", "Ancestor is reparse point or not a directory");
                    return 1;
                }

                uint capAnc = 32768;
                StringBuilder sbAnc = new StringBuilder((int)capAnc);
                uint lenAnc = GetFinalPathNameByHandleW(hAnc, sbAnc, capAnc, 0);
                if (lenAnc == 0 || lenAnc >= capAnc)
                {
                    capAnc = lenAnc + 1024;
                    sbAnc = new StringBuilder((int)capAnc);
                    lenAnc = GetFinalPathNameByHandleW(hAnc, sbAnc, capAnc, 0);
                }
                hAnc.Close();

                if (lenAnc == 0)
                {
                    OutputJsonError("FS_BAD_PATH", "GetFinalPathNameByHandleW failed for ancestor");
                    return 1;
                }

                string ancestorFinal = NormalizeFinalPath(sbAnc.ToString());
                if (!IsInsideRoot(ancestorFinal, normRoot))
                {
                    OutputJsonError("FS_OUTSIDE_ROOT", "Ancestor escapes expected root");
                    return 1;
                }

                string finalPath = Path.GetFullPath(Path.Combine(ancestorFinal, tail));
                if (!IsInsideRoot(finalPath, normRoot))
                {
                    OutputJsonError("FS_OUTSIDE_ROOT", "Final non-existent path escapes expected root");
                    return 1;
                }

                Console.Out.WriteLine("{\"ok\":true,\"finalPath\":\"" + EscapeJson(finalPath) + "\"}");
                return 0;
            }
        }

        static string ResolveRootPath(string expectedRoot)
        {
            SafeFileHandle hRoot = CreateFileW(
                expectedRoot,
                0,
                1 | 2 | 4,
                IntPtr.Zero,
                3,
                0x00200000 | 0x02000000,
                IntPtr.Zero
            );
            if (hRoot.IsInvalid)
            {
                return null;
            }

            BY_HANDLE_FILE_INFORMATION rootInfo;
            if (!GetFileInformationByHandle(hRoot, out rootInfo))
            {
                hRoot.Close();
                return null;
            }

            if ((rootInfo.dwFileAttributes & 0x0400) != 0)
            {
                hRoot.Close();
                return null;
            }

            uint capacity = 32768;
            StringBuilder sb = new StringBuilder((int)capacity);
            uint len = GetFinalPathNameByHandleW(hRoot, sb, capacity, 0);
            if (len >= capacity)
            {
                capacity = len + 1024;
                sb = new StringBuilder((int)capacity);
                len = GetFinalPathNameByHandleW(hRoot, sb, capacity, 0);
            }
            hRoot.Close();

            if (len == 0)
            {
                return null;
            }

            return NormalizeFinalPath(sb.ToString());
        }

        static string NormalizeFinalPath(string p)
        {
            if (p.StartsWith("\\\\?\\UNC\\")) return "\\\\" + p.Substring(8);
            if (p.StartsWith("\\\\?\\")) return p.Substring(4);
            return p;
        }

        static bool IsInsideRoot(string finalPath, string normRoot)
        {
            if (!normRoot.EndsWith("\\") && !IsDriveRoot(normRoot))
            {
                normRoot = normRoot + "\\";
            }
            string rootNoSlash = normRoot.TrimEnd('\\');
            return
                string.Equals(finalPath, normRoot, StringComparison.OrdinalIgnoreCase) ||
                finalPath.StartsWith(normRoot, StringComparison.OrdinalIgnoreCase) ||
                string.Equals(finalPath, rootNoSlash, StringComparison.OrdinalIgnoreCase) ||
                finalPath.StartsWith(rootNoSlash + "\\", StringComparison.OrdinalIgnoreCase);
        }

        static bool IsDriveRoot(string path)
        {
            if (path.Length == 3 && path[1] == ':' && path[2] == '\\') return true;
            return false;
        }

        static void OutputJsonError(string code, string error)
        {
            Console.Out.WriteLine("{\"ok\":false,\"code\":\"" + EscapeJson(code) + "\",\"error\":\"" + EscapeJson(error) + "\"}");
        }

        static string EscapeJson(string s)
        {
            if (s == null) return "";
            StringBuilder sb = new StringBuilder();
            foreach (char c in s)
            {
                switch (c)
                {
                    case '\\': sb.Append("\\\\"); break;
                    case '"': sb.Append("\\\""); break;
                    case '\b': sb.Append("\\b"); break;
                    case '\f': sb.Append("\\f"); break;
                    case '\n': sb.Append("\\n"); break;
                    case '\r': sb.Append("\\r"); break;
                    case '\t': sb.Append("\\t"); break;
                    default:
                        if (c < ' ')
                        {
                            sb.Append("\\u").Append(((int)c).ToString("x4"));
                        }
                        else
                        {
                            sb.Append(c);
                        }
                        break;
                }
            }
            return sb.ToString();
        }

        static int JobWrapMode(string[] args)
        {
            long memMb = 0;
            uint maxProcs = 0;
            string metricsFile = null;
            string cmdB64 = null;
            int dashDashIndex = -1;

            for (int i = 0; i < args.Length; i++)
            {
                if (args[i] == "--")
                {
                    dashDashIndex = i;
                    break;
                }
                else if (args[i].StartsWith("--mem-mb="))
                {
                    if (!long.TryParse(args[i].Substring(9), out memMb) || memMb <= 0)
                    {
                        Console.Error.WriteLine("Invalid --mem-mb value");
                        return 2;
                    }
                }
                else if (args[i].StartsWith("--max-procs="))
                {
                    uint val;
                    if (!uint.TryParse(args[i].Substring(12), out val) || val == 0)
                    {
                        Console.Error.WriteLine("Invalid --max-procs value");
                        return 2;
                    }
                    maxProcs = val;
                }
                else if (args[i].StartsWith("--metrics-file="))
                {
                    metricsFile = args[i].Substring(15);
                }
                else if (args[i].StartsWith("--cmd-b64="))
                {
                    cmdB64 = args[i].Substring(10);
                }
                else
                {
                    Console.Error.WriteLine("Unknown flag: " + args[i]);
                    return 2;
                }
            }

            bool hasB64 = !string.IsNullOrEmpty(cmdB64);
            bool hasDash = (dashDashIndex != -1);

            if ((hasB64 && hasDash) || (!hasB64 && !hasDash))
            {
                Console.Error.WriteLine("Usage: jobwrap.exe [--mem-mb=N] [--max-procs=N] [--metrics-file=path] [--cmd-b64=b64 | -- <cmdline...>]");
                return 2;
            }

            StringBuilder cmdLine = new StringBuilder();
            if (hasB64)
            {
                try
                {
                    byte[] bytes = Convert.FromBase64String(cmdB64);
                    string decoded = Encoding.UTF8.GetString(bytes);
                    cmdLine.Append(decoded);
                }
                catch (Exception ex)
                {
                    Console.Error.WriteLine("Failed to decode --cmd-b64: " + ex.Message);
                    return 2;
                }
            }
            else
            {
                if (dashDashIndex >= args.Length - 1)
                {
                    Console.Error.WriteLine("Missing command after --");
                    return 2;
                }
                string[] cmdArgs = new string[args.Length - dashDashIndex - 1];
                Array.Copy(args, dashDashIndex + 1, cmdArgs, 0, cmdArgs.Length);

                for (int i = 0; i < cmdArgs.Length; i++)
                {
                    if (i > 0) cmdLine.Append(" ");
                    cmdLine.Append(EscapeArgument(cmdArgs[i]));
                }
            }

            if (cmdLine.Length == 0)
            {
                Console.Error.WriteLine("Decoded command line cannot be empty");
                return 2;
            }

            SetErrorMode(0x0001 | 0x0002);

            IntPtr hJob = CreateJobObjectW(IntPtr.Zero, null);
            if (hJob == IntPtr.Zero)
            {
                Console.Error.WriteLine("Failed to create Job Object: Win32 error " + Marshal.GetLastWin32Error());
                return 126;
            }

            JOBOBJECT_EXTENDED_LIMIT_INFORMATION eli = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
            eli.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION;

            if (memMb > 0)
            {
                eli.BasicLimitInformation.LimitFlags |= JOB_OBJECT_LIMIT_JOB_MEMORY;
                eli.JobMemoryLimit = new UIntPtr((ulong)memMb * 1024UL * 1024UL);
            }

            if (maxProcs > 0)
            {
                eli.BasicLimitInformation.LimitFlags |= JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
                eli.BasicLimitInformation.ActiveProcessLimit.ActiveProcessLimit = maxProcs;
            }

            int size = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
            IntPtr ptr = Marshal.AllocHGlobal(size);
            Marshal.StructureToPtr(eli, ptr, false);

            bool ok = SetInformationJobObject(hJob, 9, ptr, (uint)size);
            Marshal.FreeHGlobal(ptr);

            if (!ok)
            {
                int err = Marshal.GetLastWin32Error();
                CloseHandle(hJob);
                Console.Error.WriteLine("Failed to set Job Object information: Win32 error " + err);
                return 126;
            }

            STARTUPINFO si = new STARTUPINFO();
            si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
            si.dwFlags = STARTF_USESTDHANDLES;
            si.hStdInput = GetStdHandle(-10);
            si.hStdOutput = GetStdHandle(-11);
            si.hStdError = GetStdHandle(-12);

            PROCESS_INFORMATION pi;

            bool created = CreateProcessW(
                null,
                cmdLine,
                IntPtr.Zero,
                IntPtr.Zero,
                true,
                CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT,
                IntPtr.Zero,
                null,
                ref si,
                out pi
            );

            if (!created)
            {
                int err = Marshal.GetLastWin32Error();
                CloseHandle(hJob);
                Console.Error.WriteLine("CreateProcessW failed: Win32 error " + err);
                return 126;
            }

            if (!AssignProcessToJobObject(hJob, pi.hProcess))
            {
                int err = Marshal.GetLastWin32Error();
                TerminateProcess(pi.hProcess, 126);
                CloseHandle(pi.hThread);
                CloseHandle(pi.hProcess);
                CloseHandle(hJob);
                Console.Error.WriteLine("AssignProcessToJobObject failed: Win32 error " + err);
                return 126;
            }

            uint resumeRes = ResumeThread(pi.hThread);
            if (resumeRes == 0xFFFFFFFF)
            {
                int err = Marshal.GetLastWin32Error();
                TerminateProcess(pi.hProcess, 126);
                CloseHandle(pi.hThread);
                CloseHandle(pi.hProcess);
                CloseHandle(hJob);
                Console.Error.WriteLine("ResumeThread failed: Win32 error " + err);
                return 126;
            }

            uint waitRes = WaitForSingleObject(pi.hProcess, INFINITE);
            if (waitRes == 0xFFFFFFFF)
            {
                int err = Marshal.GetLastWin32Error();
                TerminateProcess(pi.hProcess, 126);
                CloseHandle(pi.hThread);
                CloseHandle(pi.hProcess);
                CloseHandle(hJob);
                Console.Error.WriteLine("WaitForSingleObject failed: Win32 error " + err);
                return 126;
            }

            uint exitCode = 0;
            if (!GetExitCodeProcess(pi.hProcess, out exitCode))
            {
                int err = Marshal.GetLastWin32Error();
                TerminateProcess(pi.hProcess, 126);
                CloseHandle(pi.hThread);
                CloseHandle(pi.hProcess);
                CloseHandle(hJob);
                Console.Error.WriteLine("GetExitCodeProcess failed: Win32 error " + err);
                return 126;
            }

            if (!string.IsNullOrEmpty(metricsFile))
            {
                try
                {
                    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION acct = new JOBOBJECT_BASIC_ACCOUNTING_INFORMATION();
                    int acctSize = Marshal.SizeOf(typeof(JOBOBJECT_BASIC_ACCOUNTING_INFORMATION));
                    IntPtr acctPtr = Marshal.AllocHGlobal(acctSize);
                    uint retLen = 0;
                    bool qAcct = QueryInformationJobObject(hJob, 1, acctPtr, (uint)acctSize, out retLen);
                    if (qAcct)
                    {
                        acct = (JOBOBJECT_BASIC_ACCOUNTING_INFORMATION)Marshal.PtrToStructure(acctPtr, typeof(JOBOBJECT_BASIC_ACCOUNTING_INFORMATION));
                    }
                    Marshal.FreeHGlobal(acctPtr);

                    JOBOBJECT_EXTENDED_LIMIT_INFORMATION extInfo = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
                    int extSize = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
                    IntPtr extPtr = Marshal.AllocHGlobal(extSize);
                    bool qExt = QueryInformationJobObject(hJob, 9, extPtr, (uint)extSize, out retLen);
                    if (qExt)
                    {
                        extInfo = (JOBOBJECT_EXTENDED_LIMIT_INFORMATION)Marshal.PtrToStructure(extPtr, typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
                    }
                    Marshal.FreeHGlobal(extPtr);

                    double userMs = Math.Round(acct.TotalUserTime / 10000.0, 3);
                    double kernelMs = Math.Round(acct.TotalKernelTime / 10000.0, 3);
                    ulong peakJobMemBytes = extInfo.PeakJobMemoryUsed.ToUInt64();
                    ulong readBytes = extInfo.IoInfo.ReadBytes;
                    ulong writeBytes = extInfo.IoInfo.WriteBytes;
                    uint totalProcesses = acct.TotalProcesses;
                    StringBuilder left = new StringBuilder();
                    if (acct.ActiveProcesses > 0)
                    {
                        foreach (string name in ListLeftRunning(hJob))
                        {
                            if (left.Length > 0) left.Append(",");
                            left.Append("\"").Append(EscapeJson(name)).Append("\"");
                        }
                    }

                    string json = string.Format(
                        CultureInfo.InvariantCulture,
                        "{{\"totalProcesses\":{0},\"userMs\":{1},\"kernelMs\":{2},\"peakJobMemBytes\":{3},\"readBytes\":{4},\"writeBytes\":{5},\"leftRunning\":[{6}]}}",
                        totalProcesses,
                        userMs,
                        kernelMs,
                        peakJobMemBytes,
                        readBytes,
                        writeBytes,
                        left
                    );

                    File.WriteAllText(metricsFile, json, new UTF8Encoding(false));
                }
                catch
                {
                }
            }

            CloseHandle(pi.hThread);
            CloseHandle(pi.hProcess);
            CloseHandle(hJob);

            return (int)exitCode;
        }

        /// <summary>
        /// Names of processes still alive in the job after its command finished. Closing the job ends them,
        /// so the caller has to be told. Waits briefly first, because children often exit just after.
        /// </summary>
        static List<string> ListLeftRunning(IntPtr hJob)
        {
            List<string> names = new List<string>();
            System.Threading.Thread.Sleep(150);
            const int maxPids = 64;
            int size = 8 + maxPids * IntPtr.Size;
            IntPtr buf = Marshal.AllocHGlobal(size);
            try
            {
                uint retLen;
                // With more than maxPids the call reports ERROR_MORE_DATA but still fills the list.
                if (!QueryInformationJobObject(hJob, 3, buf, (uint)size, out retLen) && Marshal.GetLastWin32Error() != 234) return names;
                int count = Math.Min(Marshal.ReadInt32(buf, 4), maxPids);
                for (int i = 0; i < count; i++)
                {
                    try
                    {
                        string name = System.Diagnostics.Process.GetProcessById((int)Marshal.ReadIntPtr(buf, 8 + i * IntPtr.Size)).ProcessName;
                        if (!name.Equals("conhost", StringComparison.OrdinalIgnoreCase)) names.Add(name);
                    }
                    catch (ArgumentException) { } // exited meanwhile
                    catch (InvalidOperationException) { }
                }
            }
            finally
            {
                Marshal.FreeHGlobal(buf);
            }
            return names;
        }

        static string EscapeArgument(string arg)
        {
            if (arg == null) arg = "";
            if (arg.Length > 0 && arg.IndexOfAny(new char[] { ' ', '\t', '"', '\n', '\v' }) == -1)
            {
                return arg;
            }

            StringBuilder sb = new StringBuilder();
            sb.Append('"');
            int backslashes = 0;
            for (int i = 0; i < arg.Length; i++)
            {
                char c = arg[i];
                if (c == '\\')
                {
                    backslashes++;
                }
                else if (c == '"')
                {
                    sb.Append('\\', backslashes * 2 + 1);
                    sb.Append('"');
                    backslashes = 0;
                }
                else
                {
                    if (backslashes > 0)
                    {
                        sb.Append('\\', backslashes);
                        backslashes = 0;
                    }
                    sb.Append(c);
                }
            }
            if (backslashes > 0)
            {
                sb.Append('\\', backslashes * 2);
            }
            sb.Append('"');
            return sb.ToString();
        }
    }
}
