using System;
using System.IO;
using System.Text;
using System.Threading;
using System.Diagnostics;
using System.Runtime.InteropServices;

namespace McpLauncher
{
    class Program
    {
        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);

        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool SetInformationJobObject(IntPtr hJob, int JobObjectInfoClass, IntPtr lpJobObjectInfo, uint cbJobObjectInfoLength);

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

        const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
        const uint CREATE_SUSPENDED = 0x00000004;
        const uint CREATE_NO_WINDOW = 0x08000000;
        const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
        const uint INFINITE = 0xFFFFFFFF;

        static int Main(string[] args)
        {
            bool createdNew;
            Mutex mutex = new Mutex(true, @"Local\mcph-launcher", out createdNew);
            if (!createdNew)
            {
                return 0;
            }

            string rootDir = Directory.GetCurrentDirectory();
            string pf = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
            string nodePath = Path.Combine(pf, "nodejs", "node.exe");
            for (int i = 0; i < args.Length; i++)
            {
                if (args[i].StartsWith("--root="))
                {
                    rootDir = args[i].Substring(7);
                }
                else if (args[i].StartsWith("--node="))
                {
                    nodePath = args[i].Substring(7);
                }
            }
            if (!File.Exists(nodePath))
            {
                Console.Error.WriteLine("Node.exe not found at absolute path: " + nodePath);
                return 1;
            }

            string scriptPath = Path.GetFullPath(Path.Combine(rootDir, "src", "main.ts"));
            if (!File.Exists(scriptPath))
            {
                Console.Error.WriteLine("src\\main.ts not found at: " + scriptPath);
                return 1;
            }

            object logLock = new object();
            string logDir = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "mcph",
                "logs"
            );
            Directory.CreateDirectory(logDir);

            int backoffMs = 1000;
            while (true)
            {
                Stopwatch sw = Stopwatch.StartNew();

                IntPtr hJob = CreateJobObjectW(IntPtr.Zero, null);
                if (hJob == IntPtr.Zero)
                {
                    int err = Marshal.GetLastWin32Error();
                    WriteLog(logDir, logLock, "[CRITICAL] Failed to create Job Object: Win32 error " + err);
                    return 1;
                }

                JOBOBJECT_EXTENDED_LIMIT_INFORMATION eli = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
                eli.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                int size = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
                IntPtr ptr = Marshal.AllocHGlobal(size);
                Marshal.StructureToPtr(eli, ptr, false);
                bool setOk = SetInformationJobObject(hJob, 9, ptr, (uint)size);
                Marshal.FreeHGlobal(ptr);

                if (!setOk)
                {
                    int err = Marshal.GetLastWin32Error();
                    CloseHandle(hJob);
                    WriteLog(logDir, logLock, "[CRITICAL] Failed to set Job Object information: Win32 error " + err);
                    return 1;
                }

                StringBuilder argBuilder = new StringBuilder();
                argBuilder.Append("\"").Append(nodePath).Append("\" ");
                argBuilder.Append("\"").Append(scriptPath).Append("\"");
                for (int i = 0; i < args.Length; i++)
                {
                    if (!args[i].StartsWith("--root=") && !args[i].StartsWith("--node="))
                    {
                        argBuilder.Append(" ").Append(EscapeArgument(args[i]));
                    }
                }

                STARTUPINFO si = new STARTUPINFO();
                si.cb = Marshal.SizeOf(typeof(STARTUPINFO));

                PROCESS_INFORMATION pi;
                bool created = CreateProcessW(
                    nodePath,
                    argBuilder,
                    IntPtr.Zero,
                    IntPtr.Zero,
                    false,
                    CREATE_SUSPENDED | CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT,
                    IntPtr.Zero,
                    null,
                    ref si,
                    out pi
                );

                if (!created)
                {
                    int err = Marshal.GetLastWin32Error();
                    CloseHandle(hJob);
                    WriteLog(logDir, logLock, "[CRITICAL] CreateProcessW failed: Win32 error " + err);
                    return 1;
                }

                if (!AssignProcessToJobObject(hJob, pi.hProcess))
                {
                    int err = Marshal.GetLastWin32Error();
                    TerminateProcess(pi.hProcess, 1);
                    CloseHandle(pi.hThread);
                    CloseHandle(pi.hProcess);
                    CloseHandle(hJob);
                    WriteLog(logDir, logLock, "[CRITICAL] AssignProcessToJobObject failed: Win32 error " + err);
                    return 1;
                }

                if (ResumeThread(pi.hThread) == 0xFFFFFFFF)
                {
                    int err = Marshal.GetLastWin32Error();
                    TerminateProcess(pi.hProcess, 1);
                    CloseHandle(pi.hThread);
                    CloseHandle(pi.hProcess);
                    CloseHandle(hJob);
                    WriteLog(logDir, logLock, "[CRITICAL] ResumeThread failed: Win32 error " + err);
                    return 1;
                }

                WaitForSingleObject(pi.hProcess, INFINITE);

                uint exitCode = 0;
                GetExitCodeProcess(pi.hProcess, out exitCode);

                CloseHandle(pi.hThread);
                CloseHandle(pi.hProcess);
                CloseHandle(hJob);

                sw.Stop();

                if (exitCode == 0)
                {
                    break;
                }

                WriteLog(logDir, logLock, "[WARNING] Node process exited with code " + exitCode + ", restarting...");

                if (sw.ElapsedMilliseconds >= 60000)
                {
                    backoffMs = 1000;
                }

                Thread.Sleep(backoffMs);

                if (sw.ElapsedMilliseconds < 60000)
                {
                    backoffMs = backoffMs * 2;
                    if (backoffMs > 60000)
                    {
                        backoffMs = 60000;
                    }
                }
            }

            return 0;
        }

        static void WriteLog(string logDir, object lockObj, string text)
        {
            try
            {
                lock (lockObj)
                {
                    string logFile = Path.Combine(logDir, "launcher-" + DateTime.Now.ToString("yyyyMMdd") + ".log");
                    File.AppendAllText(logFile, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss.fff") + " " + text + Environment.NewLine);
                }
            }
            catch
            {
            }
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
