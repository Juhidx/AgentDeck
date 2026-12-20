// windows-job-supervisor.cs: small native Win32 helper providing reliable
// non-breakaway Job Object containment and kernel-verified empty process tree
// teardown for durable Windows worker jobs.
//
// Compiled on demand on Windows using the built-in .NET Framework 4.x csc.exe
// (mscorlib + System only; no external dependencies).
//
// Security & correctness invariants:
//   1. Non-breakaway Job Object: JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE only,
//      explicitly without JOB_OBJECT_LIMIT_BREAKAWAY_OK or
//      JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK, verified by re-querying
//      JobObjectExtendedLimitInformation.
//   2. Atomic launch: worker is created with CREATE_SUSPENDED, assigned to
//      the Job Object, verified via IsProcessInJob, and ready-file is flushed
//      atomically BEFORE ResumeThread is called. If assignment fails, the
//      suspended worker is terminated without executing a single instruction.
//   3. Handle-lifetime crash safety: anonymous, non-inheritable Job Object
//      handle held only by this supervisor. If this supervisor (or its parent
//      runner) dies abruptly, the Windows kernel closes the handle and
//      terminates every process in the job via JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE.
//      In addition, the supervisor actively monitors its parent runner process
//      handle (validated by creation time) and terminates the job immediately
//      if the parent exits.
//   4. Verified empty process tree: receipt-file sets job_empty_verified=true
//      ONLY after two consecutive kernel queries confirm ActiveProcesses == 0,
//      NumberOfAssignedProcesses == 0, NumberOfProcessIdsInList == 0, and
//      non-breakaway limits remain intact.

using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;

namespace FrenemyWinJobSupervisor
{
    internal static class Program
    {
        private const uint JOB_OBJECT_LIMIT_BREAKAWAY_OK = 0x00000800;
        private const uint JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK = 0x00001000;
        private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;

        private const int JobObjectBasicAccountingInformation = 1;
        private const int JobObjectBasicProcessIdList = 3;
        private const int JobObjectAssociateCompletionPortInformation = 7;
        private const int JobObjectExtendedLimitInformation = 9;

        private const uint JOB_OBJECT_MSG_ACTIVE_PROCESS_ZERO = 4;
        private const uint JOB_OBJECT_MSG_NEW_PROCESS = 6;

        private const uint CREATE_SUSPENDED = 0x00000004;
        private const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
        private const uint CREATE_NO_WINDOW = 0x08000000;
        private const int STARTF_USESTDHANDLES = 0x00000100;

        private const int STD_INPUT_HANDLE = -10;
        private const int STD_OUTPUT_HANDLE = -11;
        private const int STD_ERROR_HANDLE = -12;

        private const uint SYNCHRONIZE = 0x00100000;
        private const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;

        private const uint WAIT_OBJECT_0 = 0x00000000;
        private const uint WAIT_TIMEOUT = 0x00000102;
        private const uint INFINITE = 0xFFFFFFFF;

        private const uint MOVEFILE_REPLACE_EXISTING = 0x00000001;
        private const uint MOVEFILE_WRITE_THROUGH = 0x00000008;

        private const int ERROR_INVALID_PARAMETER = 87;
        private const int ERROR_MORE_DATA = 234;

        private const int EXIT_USAGE = 2;
        private const int EXIT_PRELAUNCH_CREATE_FAILED = 91;
        private const int EXIT_PRELAUNCH_ASSIGN_FAILED = 92;
        private const int EXIT_PRELAUNCH_JOB_SETUP_FAILED = 93;
        private const int EXIT_RESUME_FAILED = 94;
        private const int EXIT_UNVERIFIED_TEARDOWN = 95;

        [StructLayout(LayoutKind.Sequential)]
        private struct JOBOBJECT_BASIC_LIMIT_INFORMATION
        {
            public long PerProcessUserTimeLimit;
            public long PerJobUserTimeLimit;
            public uint LimitFlags;
            public UIntPtr MinimumWorkingSetSize;
            public UIntPtr MaximumWorkingSetSize;
            public uint ActiveProcessLimit;
            public UIntPtr Affinity;
            public uint PriorityClass;
            public uint SchedulingClass;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct IO_COUNTERS
        {
            public ulong ReadOperationCount;
            public ulong WriteOperationCount;
            public ulong OtherOperationCount;
            public ulong ReadTransferCount;
            public ulong WriteTransferCount;
            public ulong OtherTransferCount;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
        {
            public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
            public IO_COUNTERS IoInfo;
            public UIntPtr ProcessMemoryLimit;
            public UIntPtr JobMemoryLimit;
            public UIntPtr PeakProcessMemoryUsed;
            public UIntPtr PeakJobMemoryUsed;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct JOBOBJECT_BASIC_ACCOUNTING_INFORMATION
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
        private struct JOBOBJECT_ASSOCIATE_COMPLETION_PORT
        {
            public IntPtr CompletionKey;
            public IntPtr CompletionPort;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct STARTUPINFOW
        {
            public int cb;
            public string lpReserved;
            public string lpDesktop;
            public string lpTitle;
            public int dwX;
            public int dwY;
            public int dwXSize;
            public int dwYSize;
            public int dwXCountChars;
            public int dwYCountChars;
            public int dwFillAttribute;
            public int dwFlags;
            public short wShowWindow;
            public short cbReserved2;
            public IntPtr lpReserved2;
            public IntPtr hStdInput;
            public IntPtr hStdOutput;
            public IntPtr hStdError;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct PROCESS_INFORMATION
        {
            public IntPtr hProcess;
            public IntPtr hThread;
            public uint dwProcessId;
            public uint dwThreadId;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct FILETIME
        {
            public uint dwLowDateTime;
            public uint dwHighDateTime;

            public ulong ToUInt64()
            {
                return (((ulong)dwHighDateTime) << 32) | dwLowDateTime;
            }
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetInformationJobObject(IntPtr hJob, int infoClass, IntPtr lpJobObjectInfo, uint cbJobObjectInfoLength);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool QueryInformationJobObject(IntPtr hJob, int infoClass, IntPtr lpJobObjectInfo, uint cbJobObjectInfoLength, out uint lpReturnLength);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool IsProcessInJob(IntPtr hProcess, IntPtr hJob, out bool result);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool TerminateJobObject(IntPtr hJob, uint uExitCode);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr CreateIoCompletionPort(IntPtr fileHandle, IntPtr existingCompletionPort, UIntPtr completionKey, uint numberOfConcurrentThreads);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool GetQueuedCompletionStatus(IntPtr completionPort, out uint lpNumberOfBytesTransferred, out UIntPtr lpCompletionKey, out IntPtr lpOverlapped, uint dwMilliseconds);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool PostQueuedCompletionStatus(IntPtr completionPort, uint dwNumberOfBytesTransferred, UIntPtr dwCompletionKey, IntPtr lpOverlapped);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool CreateProcessW(
            string lpApplicationName,
            StringBuilder lpCommandLine,
            IntPtr lpProcessAttributes,
            IntPtr lpThreadAttributes,
            bool bInheritHandles,
            uint dwCreationFlags,
            IntPtr lpEnvironment,
            string lpCurrentDirectory,
            ref STARTUPINFOW lpStartupInfo,
            out PROCESS_INFORMATION lpProcessInformation);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern uint ResumeThread(IntPtr hThread);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, uint dwProcessId);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool GetProcessTimes(IntPtr hProcess, out FILETIME lpCreationTime, out FILETIME lpExitTime, out FILETIME lpKernelTime, out FILETIME lpUserTime);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern uint WaitForMultipleObjects(uint nCount, IntPtr[] lpHandles, bool bWaitAll, uint dwMilliseconds);

        private const uint FILE_NOTIFY_CHANGE_FILE_NAME = 0x00000001;
        private static readonly IntPtr INVALID_HANDLE_VALUE = new IntPtr(-1);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern IntPtr FindFirstChangeNotificationW(string lpPathName, bool bWatchSubtree, uint dwNotifyFilter);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool FindNextChangeNotification(IntPtr hChangeHandle);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool FindCloseChangeNotification(IntPtr hChangeHandle);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr GetStdHandle(int nStdHandle);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr GetCurrentProcess();

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern uint GetCurrentProcessId();

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CloseHandle(IntPtr hObject);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool MoveFileExW(string lpExistingFileName, string lpNewFileName, uint dwFlags);

        private sealed class JobQueryResult
        {
            public bool Ok;
            public string Error;
            public uint ActiveProcesses;
            public uint TotalProcesses;
            public uint TotalTerminatedProcesses;
            public uint AssignedProcesses;
            public uint ProcessIdsInList;
            public uint LimitFlags;
            public List<uint> Pids = new List<uint>();

            public bool LimitsNonBreakaway
            {
                get
                {
                    return (LimitFlags & JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE) != 0
                        && (LimitFlags & JOB_OBJECT_LIMIT_BREAKAWAY_OK) == 0
                        && (LimitFlags & JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK) == 0;
                }
            }

            public bool IsEmptyAndContained
            {
                get
                {
                    return Ok
                        && LimitsNonBreakaway
                        && ActiveProcesses == 0
                        && AssignedProcesses == 0
                        && ProcessIdsInList == 0;
                }
            }
        }

        private static long NowUnixMs()
        {
            return (DateTime.UtcNow.Ticks - 621355968000000000L) / 10000L;
        }

        private static string GetProcessCreationFileTime(IntPtr hProcess)
        {
            FILETIME created, exited, kernel, user;
            if (!GetProcessTimes(hProcess, out created, out exited, out kernel, out user))
            {
                return null;
            }
            return created.ToUInt64().ToString();
        }

        private static bool IsReparsePoint(string path)
        {
            try
            {
                FileAttributes attrs = File.GetAttributes(path);
                return (attrs & FileAttributes.ReparsePoint) != 0;
            }
            catch (FileNotFoundException)
            {
                return false;
            }
        }

        private static void AtomicWriteJson(string targetPath, string jsonText)
        {
            string dir = Path.GetDirectoryName(targetPath);
            if (!string.IsNullOrEmpty(dir) && IsReparsePoint(dir))
            {
                throw new InvalidOperationException("refusing to write into reparse point directory: " + dir);
            }
            if (IsReparsePoint(targetPath))
            {
                throw new InvalidOperationException("refusing to overwrite reparse point file: " + targetPath);
            }

            string tmp = targetPath + ".tmp." + GetCurrentProcessId() + "." + Guid.NewGuid().ToString("N").Substring(0, 8);
            byte[] data = new UTF8Encoding(false).GetBytes(jsonText);
            using (var fs = new FileStream(tmp, FileMode.CreateNew, FileAccess.Write, FileShare.None, 4096, FileOptions.WriteThrough))
            {
                fs.Write(data, 0, data.Length);
                fs.Flush(true);
            }

            int lastErr = 0;
            for (int attempt = 0; attempt < 15; attempt++)
            {
                if (MoveFileExW(tmp, targetPath, MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH))
                {
                    return;
                }
                lastErr = Marshal.GetLastWin32Error();
                Thread.Sleep(30);
            }
            try { File.Delete(tmp); } catch { }
            throw new Win32Exception(lastErr, "MoveFileExW failed for " + targetPath);
        }

        private static string JsonEscape(string s)
        {
            if (s == null) return "null";
            var sb = new StringBuilder(s.Length + 8);
            sb.Append('"');
            for (int i = 0; i < s.Length; i++)
            {
                char c = s[i];
                switch (c)
                {
                    case '"': sb.Append("\\\""); break;
                    case '\\': sb.Append("\\\\"); break;
                    case '\b': sb.Append("\\b"); break;
                    case '\f': sb.Append("\\f"); break;
                    case '\n': sb.Append("\\n"); break;
                    case '\r': sb.Append("\\r"); break;
                    case '\t': sb.Append("\\t"); break;
                    default:
                        if (c < 0x20) sb.AppendFormat("\\u{0:x4}", (int)c);
                        else sb.Append(c);
                        break;
                }
            }
            sb.Append('"');
            return sb.ToString();
        }

        private static string JsonUintArray(IEnumerable<uint> values)
        {
            var sb = new StringBuilder();
            sb.Append('[');
            bool first = true;
            foreach (uint v in values)
            {
                if (!first) sb.Append(',');
                first = false;
                sb.Append(v);
            }
            sb.Append(']');
            return sb.ToString();
        }

        private static string QuoteWin32Arg(string arg)
        {
            if (string.IsNullOrEmpty(arg)) return "\"\"";
            bool needsQuotes = false;
            for (int i = 0; i < arg.Length; i++)
            {
                char c = arg[i];
                if (c == ' ' || c == '\t' || c == '\n' || c == '\v' || c == '"')
                {
                    needsQuotes = true;
                    break;
                }
            }
            if (!needsQuotes) return arg;
            var sb = new StringBuilder();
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

        private static JobQueryResult QueryJobState(IntPtr hJob)
        {
            var res = new JobQueryResult();
            uint retLen;

            // 1. Accounting info
            int acctSize = Marshal.SizeOf(typeof(JOBOBJECT_BASIC_ACCOUNTING_INFORMATION));
            IntPtr pAcct = Marshal.AllocHGlobal(acctSize);
            try
            {
                if (!QueryInformationJobObject(hJob, JobObjectBasicAccountingInformation, pAcct, (uint)acctSize, out retLen))
                {
                    res.Error = "QueryInformationJobObject(BasicAccounting) failed err=" + Marshal.GetLastWin32Error();
                    return res;
                }
                var acct = (JOBOBJECT_BASIC_ACCOUNTING_INFORMATION)Marshal.PtrToStructure(pAcct, typeof(JOBOBJECT_BASIC_ACCOUNTING_INFORMATION));
                res.ActiveProcesses = acct.ActiveProcesses;
                res.TotalProcesses = acct.TotalProcesses;
                res.TotalTerminatedProcesses = acct.TotalTerminatedProcesses;
            }
            finally
            {
                Marshal.FreeHGlobal(pAcct);
            }

            // 2. Extended limit info (confirm non-breakaway flags remain intact)
            int extSize = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
            IntPtr pExt = Marshal.AllocHGlobal(extSize);
            try
            {
                if (!QueryInformationJobObject(hJob, JobObjectExtendedLimitInformation, pExt, (uint)extSize, out retLen))
                {
                    res.Error = "QueryInformationJobObject(ExtendedLimit) failed err=" + Marshal.GetLastWin32Error();
                    return res;
                }
                var ext = (JOBOBJECT_EXTENDED_LIMIT_INFORMATION)Marshal.PtrToStructure(pExt, typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
                res.LimitFlags = ext.BasicLimitInformation.LimitFlags;
            }
            finally
            {
                Marshal.FreeHGlobal(pExt);
            }

            // 3. Process ID list (grow dynamically if ERROR_MORE_DATA)
            int capacity = 256;
            for (int attempt = 0; attempt < 5; attempt++)
            {
                int bufSize = 8 + capacity * IntPtr.Size;
                IntPtr pList = Marshal.AllocHGlobal(bufSize);
                try
                {
                    bool ok = QueryInformationJobObject(hJob, JobObjectBasicProcessIdList, pList, (uint)bufSize, out retLen);
                    int err = ok ? 0 : Marshal.GetLastWin32Error();
                    uint assigned = (uint)Marshal.ReadInt32(pList, 0);
                    uint inList = (uint)Marshal.ReadInt32(pList, 4);
                    if (!ok && err == ERROR_MORE_DATA && assigned > (uint)capacity)
                    {
                        capacity = (int)Math.Min(assigned + 64, 65536);
                        continue;
                    }
                    if (!ok)
                    {
                        res.Error = "QueryInformationJobObject(ProcessIdList) failed err=" + err;
                        return res;
                    }
                    res.AssignedProcesses = assigned;
                    res.ProcessIdsInList = inList;
                    for (uint i = 0; i < inList; i++)
                    {
                        IntPtr ptrVal = Marshal.ReadIntPtr(pList, 8 + (int)i * IntPtr.Size);
                        res.Pids.Add((uint)ptrVal.ToInt64());
                    }
                    res.Ok = true;
                    return res;
                }
                finally
                {
                    Marshal.FreeHGlobal(pList);
                }
            }
            res.Error = "QueryInformationJobObject(ProcessIdList) exceeded resize retries";
            return res;
        }

        private static int Main(string[] args)
        {
            string jobId = null;
            const string tokenVariable = "AGENTDECK_RELAY_LAUNCH_TOKEN";
            string token = Environment.GetEnvironmentVariable(tokenVariable);
            // CreateProcessW inherits this process's environment.
            Environment.SetEnvironmentVariable(tokenVariable, null);
            string readyFile = null;
            string receiptFile = null;
            string stopFile = null;
            string cwd = null;
            uint parentPid = 0;
            int sepIdx = -1;

            for (int i = 0; i < args.Length; i++)
            {
                string a = args[i];
                if (a == "--")
                {
                    sepIdx = i;
                    break;
                }
                if (a == "--job-id" && i + 1 < args.Length) jobId = args[++i];
                else if (a == "--ready-file" && i + 1 < args.Length) readyFile = args[++i];
                else if (a == "--receipt-file" && i + 1 < args.Length) receiptFile = args[++i];
                else if (a == "--stop-file" && i + 1 < args.Length) stopFile = args[++i];
                else if (a == "--cwd" && i + 1 < args.Length) cwd = args[++i];
                else if (a == "--parent-pid" && i + 1 < args.Length) uint.TryParse(args[++i], out parentPid);
            }

            if (string.IsNullOrEmpty(jobId) || string.IsNullOrEmpty(token)
                || string.IsNullOrEmpty(readyFile) || string.IsNullOrEmpty(receiptFile)
                || string.IsNullOrEmpty(stopFile) || sepIdx < 0 || sepIdx + 1 >= args.Length)
            {
                Console.Error.WriteLine("usage: windows-job-supervisor --job-id ID --ready-file F --receipt-file F --stop-file F [--parent-pid PID] [--cwd DIR] -- EXE [ARGS...]");
                return EXIT_USAGE;
            }

            string targetExe = args[sepIdx + 1];
            var targetArgs = new List<string>();
            for (int i = sepIdx + 2; i < args.Length; i++) targetArgs.Add(args[i]);

            uint selfPid = GetCurrentProcessId();
            string selfStarted = GetProcessCreationFileTime(GetCurrentProcess());
            ulong selfStartedNum;

            IntPtr hParent = IntPtr.Zero;
            IntPtr hJob = IntPtr.Zero;
            IntPtr hIocp = IntPtr.Zero;
            IntPtr hWorkerProcess = IntPtr.Zero;
            IntPtr hWorkerThread = IntPtr.Zero;
            Thread iocpThread = null;
            var activeZeroEvent = new ManualResetEventSlim(false);
            int stopIocpLoop = 0;

            try
            {
                if (!ulong.TryParse(selfStarted, out selfStartedNum) || selfStartedNum == 0)
                    throw new InvalidOperationException("could not verify supervisor creation time");

                // Monitor parent runner process handle (verified created at or before us so a recycled PID cannot fool us).
                if (parentPid > 0)
                {
                    hParent = OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, false, parentPid);
                    if (hParent == IntPtr.Zero)
                    {
                        int parentError = Marshal.GetLastWin32Error();
                        if (parentError != ERROR_INVALID_PARAMETER) throw new Win32Exception(parentError);
                        // Parent already exited before worker launch.
                        WriteNeverLaunchedReceipt(receiptFile, jobId, token, selfPid, selfStarted, "parent_already_exited");
                        return 0;
                    }
                    string parentStarted = GetProcessCreationFileTime(hParent);
                    ulong parentStartedNum;
                    if (!ulong.TryParse(parentStarted, out parentStartedNum) || parentStartedNum == 0)
                        throw new InvalidOperationException("could not verify parent creation time");
                    if (parentStartedNum > selfStartedNum)
                    {
                        // PID was recycled after we started -> original parent already exited!
                        WriteNeverLaunchedReceipt(receiptFile, jobId, token, selfPid, selfStarted, "parent_pid_recycled");
                        return 0;
                    }
                    uint parentState = WaitForSingleObject(hParent, 0);
                    if (parentState == WAIT_OBJECT_0)
                    {
                        WriteNeverLaunchedReceipt(receiptFile, jobId, token, selfPid, selfStarted, "parent_already_exited");
                        return 0;
                    }
                    if (parentState != WAIT_TIMEOUT)
                        throw new InvalidOperationException("could not verify parent process is running");
                }

                // Honor pre-launch stop request before creating worker process.
                if (File.Exists(stopFile))
                {
                    WriteNeverLaunchedReceipt(receiptFile, jobId, token, selfPid, selfStarted, "cancel_before_launch");
                    return 0;
                }

                // 1. Create anonymous, non-inheritable Win32 Job Object with KILL_ON_JOB_CLOSE and NO breakaway.
                hJob = CreateJobObjectW(IntPtr.Zero, null);
                if (hJob == IntPtr.Zero)
                {
                    Console.Error.WriteLine("CreateJobObjectW failed err=" + Marshal.GetLastWin32Error());
                    WriteNeverLaunchedReceipt(receiptFile, jobId, token, selfPid, selfStarted, "job_setup_failed");
                    return EXIT_PRELAUNCH_JOB_SETUP_FAILED;
                }

                var extLimits = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
                extLimits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                int extSize = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
                IntPtr pExt = Marshal.AllocHGlobal(extSize);
                try
                {
                    Marshal.StructureToPtr(extLimits, pExt, false);
                    if (!SetInformationJobObject(hJob, JobObjectExtendedLimitInformation, pExt, (uint)extSize))
                    {
                        Console.Error.WriteLine("SetInformationJobObject(ExtendedLimit) failed err=" + Marshal.GetLastWin32Error());
                        WriteNeverLaunchedReceipt(receiptFile, jobId, token, selfPid, selfStarted, "job_setup_failed");
                        return EXIT_PRELAUNCH_JOB_SETUP_FAILED;
                    }
                }
                finally
                {
                    Marshal.FreeHGlobal(pExt);
                }

                // Verify limits by re-querying the kernel.
                JobQueryResult initCheck = QueryJobState(hJob);
                if (!initCheck.Ok || !initCheck.LimitsNonBreakaway)
                {
                    Console.Error.WriteLine("Job Object non-breakaway verification failed: " + (initCheck.Error ?? ("flags=" + initCheck.LimitFlags)));
                    WriteNeverLaunchedReceipt(receiptFile, jobId, token, selfPid, selfStarted, "job_setup_failed");
                    return EXIT_PRELAUNCH_JOB_SETUP_FAILED;
                }

                // Associate an I/O Completion Port so we get immediate notification of ACTIVE_PROCESS_ZERO.
                hIocp = CreateIoCompletionPort(new IntPtr(-1), IntPtr.Zero, UIntPtr.Zero, 1);
                if (hIocp != IntPtr.Zero)
                {
                    var assoc = new JOBOBJECT_ASSOCIATE_COMPLETION_PORT
                    {
                        CompletionKey = hJob,
                        CompletionPort = hIocp
                    };
                    int assocSize = Marshal.SizeOf(typeof(JOBOBJECT_ASSOCIATE_COMPLETION_PORT));
                    IntPtr pAssoc = Marshal.AllocHGlobal(assocSize);
                    try
                    {
                        Marshal.StructureToPtr(assoc, pAssoc, false);
                        if (SetInformationJobObject(hJob, JobObjectAssociateCompletionPortInformation, pAssoc, (uint)assocSize))
                        {
                            iocpThread = new Thread(() =>
                            {
                                while (Interlocked.CompareExchange(ref stopIocpLoop, 0, 0) == 0)
                                {
                                    uint msg;
                                    UIntPtr key;
                                    IntPtr ov;
                                    bool ok = GetQueuedCompletionStatus(hIocp, out msg, out key, out ov, 250);
                                    if (!ok) continue;
                                    if (key == UIntPtr.Zero) break;
                                    if (msg == JOB_OBJECT_MSG_ACTIVE_PROCESS_ZERO)
                                    {
                                        activeZeroEvent.Set();
                                    }
                                    else if (msg == JOB_OBJECT_MSG_NEW_PROCESS)
                                    {
                                        activeZeroEvent.Reset();
                                    }
                                }
                            });
                            iocpThread.IsBackground = true;
                            iocpThread.Start();
                        }
                    }
                    finally
                    {
                        Marshal.FreeHGlobal(pAssoc);
                    }
                }

                // 2. Build command line and launch worker SUSPENDED (atomic launch).
                var cmdSb = new StringBuilder();
                cmdSb.Append(QuoteWin32Arg(targetExe));
                for (int i = 0; i < targetArgs.Count; i++)
                {
                    cmdSb.Append(' ');
                    cmdSb.Append(QuoteWin32Arg(targetArgs[i]));
                }

                var si = new STARTUPINFOW
                {
                    cb = Marshal.SizeOf(typeof(STARTUPINFOW)),
                    dwFlags = STARTF_USESTDHANDLES,
                    hStdInput = GetStdHandle(STD_INPUT_HANDLE),
                    hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE),
                    hStdError = GetStdHandle(STD_ERROR_HANDLE)
                };

                PROCESS_INFORMATION pi;
                uint flags = CREATE_SUSPENDED | CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT;
                if (!CreateProcessW(
                    targetExe,
                    cmdSb,
                    IntPtr.Zero,
                    IntPtr.Zero,
                    true,
                    flags,
                    IntPtr.Zero,
                    string.IsNullOrEmpty(cwd) ? null : cwd,
                    ref si,
                    out pi))
                {
                    Console.Error.WriteLine("CreateProcessW failed err=" + Marshal.GetLastWin32Error());
                    WriteNeverLaunchedReceipt(receiptFile, jobId, token, selfPid, selfStarted, "worker_create_failed");
                    return EXIT_PRELAUNCH_CREATE_FAILED;
                }

                hWorkerProcess = pi.hProcess;
                hWorkerThread = pi.hThread;
                uint workerPid = pi.dwProcessId;

                // 3. Assign suspended worker to non-breakaway Job Object and verify membership BEFORE resume.
                if (!AssignProcessToJobObject(hJob, hWorkerProcess))
                {
                    int err = Marshal.GetLastWin32Error();
                    TerminateProcess(hWorkerProcess, 1);
                    WaitForSingleObject(hWorkerProcess, 5000);
                    Console.Error.WriteLine("AssignProcessToJobObject failed err=" + err);
                    return EXIT_PRELAUNCH_ASSIGN_FAILED;
                }

                bool inJob;
                if (!IsProcessInJob(hWorkerProcess, hJob, out inJob) || !inJob)
                {
                    int err = Marshal.GetLastWin32Error();
                    TerminateJobObject(hJob, 1);
                    TerminateProcess(hWorkerProcess, 1);
                    WaitForSingleObject(hWorkerProcess, 5000);
                    Console.Error.WriteLine("IsProcessInJob verification failed err=" + err);
                    return EXIT_PRELAUNCH_ASSIGN_FAILED;
                }

                string workerStarted = GetProcessCreationFileTime(hWorkerProcess);
                if (string.IsNullOrEmpty(workerStarted))
                {
                    TerminateJobObject(hJob, 1);
                    WaitForSingleObject(hWorkerProcess, 5000);
                    Console.Error.WriteLine("GetProcessTimes failed for suspended worker");
                    return EXIT_PRELAUNCH_ASSIGN_FAILED;
                }

                // 4. Persist ready-file atomically BEFORE resuming worker main thread.
                string tokenHash;
                using (SHA256 sha256 = SHA256.Create())
                {
                    tokenHash = BitConverter.ToString(sha256.ComputeHash(Encoding.UTF8.GetBytes(token)))
                        .Replace("-", "").ToLowerInvariant();
                }
                string readyJson = "{\n"
                    + "  \"schema_version\": 1,\n"
                    + "  \"job_id\": " + JsonEscape(jobId) + ",\n"
                    + "  \"launch_token_hash\": " + JsonEscape(tokenHash) + ",\n"
                    + "  \"supervisor_pid\": " + selfPid + ",\n"
                    + "  \"supervisor_started\": " + JsonEscape(selfStarted) + ",\n"
                    + "  \"worker_pid\": " + workerPid + ",\n"
                    + "  \"worker_started\": " + JsonEscape(workerStarted) + ",\n"
                    + "  \"containment\": \"windows_job_object_no_breakaway\",\n"
                    + "  \"limit_flags\": " + initCheck.LimitFlags + ",\n"
                    + "  \"kill_on_job_close\": true,\n"
                    + "  \"breakaway_allowed\": false,\n"
                    + "  \"silent_breakaway_allowed\": false,\n"
                    + "  \"assigned_before_resume\": true,\n"
                    + "  \"ready_at_unix_ms\": " + NowUnixMs() + "\n"
                    + "}\n";
                AtomicWriteJson(readyFile, readyJson);

                // 5. Resume worker main thread.
                uint prevSuspend = ResumeThread(hWorkerThread);
                if (prevSuspend == 0xFFFFFFFF)
                {
                    int err = Marshal.GetLastWin32Error();
                    TerminateJobObject(hJob, 1);
                    WaitForSingleObject(hWorkerProcess, 5000);
                    Console.Error.WriteLine("ResumeThread failed err=" + err);
                    return EXIT_RESUME_FAILED;
                }
                CloseHandle(hWorkerThread);
                hWorkerThread = IntPtr.Zero;

                // 6. Supervise until primary worker exits, stop-file appears, or parent runner exits.
                string terminatedBy = "worker_exit";
                uint workerExitCode = 0;
                bool haveWorkerExitCode = false;

                string stopDirectory = Path.GetDirectoryName(stopFile);
                IntPtr hStopWatch = !string.IsNullOrEmpty(stopDirectory)
                    ? FindFirstChangeNotificationW(stopDirectory, false, FILE_NOTIFY_CHANGE_FILE_NAME)
                    : INVALID_HANDLE_VALUE;
                bool hasStopWatch = hStopWatch != IntPtr.Zero && hStopWatch != INVALID_HANDLE_VALUE;

                var handleList = new List<IntPtr> { hWorkerProcess };
                int parentHandleIndex = -1;
                int stopWatchHandleIndex = -1;
                if (hParent != IntPtr.Zero)
                {
                    parentHandleIndex = handleList.Count;
                    handleList.Add(hParent);
                }
                if (hasStopWatch)
                {
                    stopWatchHandleIndex = handleList.Count;
                    handleList.Add(hStopWatch);
                }
                IntPtr[] waitHandles = handleList.ToArray();
                uint waitTimeoutMs = hasStopWatch ? 2000u : 50u;

                try
                {
                    while (true)
                    {
                        if (File.Exists(stopFile))
                        {
                            terminatedBy = "cancel";
                            break;
                        }
                        uint w = WaitForMultipleObjects((uint)waitHandles.Length, waitHandles, false, waitTimeoutMs);
                        if (w == WAIT_OBJECT_0)
                        {
                            if (GetExitCodeProcess(hWorkerProcess, out workerExitCode))
                            {
                                haveWorkerExitCode = true;
                            }
                            terminatedBy = "worker_exit";
                            break;
                        }
                        if (parentHandleIndex >= 0 && w == WAIT_OBJECT_0 + (uint)parentHandleIndex)
                        {
                            terminatedBy = "parent_exit";
                            break;
                        }
                        if (stopWatchHandleIndex >= 0 && w == WAIT_OBJECT_0 + (uint)stopWatchHandleIndex)
                        {
                            if (!FindNextChangeNotification(hStopWatch))
                            {
                                FindCloseChangeNotification(hStopWatch);
                                hasStopWatch = false;
                                handleList.RemoveAt(stopWatchHandleIndex);
                                stopWatchHandleIndex = -1;
                                waitHandles = handleList.ToArray();
                                waitTimeoutMs = 50u;
                            }
                            continue;
                        }
                        if (w != WAIT_TIMEOUT)
                        {
                            terminatedBy = "wait_error";
                            break;
                        }
                    }
                }
                finally
                {
                    if (hasStopWatch)
                    {
                        FindCloseChangeNotification(hStopWatch);
                    }
                }

                // 7. Authoritative Job Object teardown & empty process-tree verification.
                var residualPids = new HashSet<uint>();
                bool jobTerminated = false;

                if (terminatedBy == "worker_exit")
                {
                    // Allow a brief drain window (150ms) for any naturally-exiting child finishing rundown.
                    var drainSw = Stopwatch.StartNew();
                    JobQueryResult drainCheck = QueryJobState(hJob);
                    while (drainCheck.Ok && !drainCheck.IsEmptyAndContained && drainSw.ElapsedMilliseconds < 150)
                    {
                        if (File.Exists(stopFile))
                        {
                            terminatedBy = "cancel";
                            break;
                        }
                        activeZeroEvent.Wait(25);
                        drainCheck = QueryJobState(hJob);
                    }
                    if (drainCheck.Ok && !drainCheck.IsEmptyAndContained)
                    {
                        foreach (uint p in drainCheck.Pids) residualPids.Add(p);
                        TerminateJobObject(hJob, 1);
                        jobTerminated = true;
                    }
                }
                else
                {
                    JobQueryResult preTerm = QueryJobState(hJob);
                    if (preTerm.Ok)
                    {
                        foreach (uint p in preTerm.Pids) residualPids.Add(p);
                    }
                    TerminateJobObject(hJob, 1);
                    jobTerminated = true;
                }

                // Wait up to 10s for kernel confirmation that ActiveProcesses == 0,
                // AssignedProcesses == 0, and ProcessIdsInList == 0 on two consecutive checks.
                bool jobEmptyVerified = false;
                JobQueryResult lastQuery = QueryJobState(hJob);
                var verifySw = Stopwatch.StartNew();
                long lastTermAt = jobTerminated ? 0 : -1000;

                while (verifySw.ElapsedMilliseconds < 10000)
                {
                    lastQuery = QueryJobState(hJob);
                    if (lastQuery.Ok)
                    {
                        foreach (uint p in lastQuery.Pids) residualPids.Add(p);
                        if (lastQuery.IsEmptyAndContained)
                        {
                            Thread.Sleep(25);
                            JobQueryResult confirm = QueryJobState(hJob);
                            lastQuery = confirm;
                            if (confirm.IsEmptyAndContained)
                            {
                                jobEmptyVerified = true;
                                break;
                            }
                            if (confirm.Ok)
                            {
                                foreach (uint p in confirm.Pids) residualPids.Add(p);
                            }
                        }
                    }

                    if (verifySw.ElapsedMilliseconds - lastTermAt >= 400)
                    {
                        TerminateJobObject(hJob, 1);
                        jobTerminated = true;
                        lastTermAt = verifySw.ElapsedMilliseconds;
                    }
                    activeZeroEvent.Wait(25);
                }

                // Remove primary worker PID from residual_pids_terminated when reporting lingering descendants after worker_exit.
                var residualSorted = new List<uint>(residualPids);
                if (terminatedBy == "worker_exit")
                {
                    residualSorted.Remove(workerPid);
                }
                residualSorted.Sort();

                uint finalFlags = lastQuery.Ok ? lastQuery.LimitFlags : initCheck.LimitFlags;
                bool finalKillOnClose = (finalFlags & JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE) != 0;
                bool finalBreakaway = (finalFlags & JOB_OBJECT_LIMIT_BREAKAWAY_OK) != 0;
                bool finalSilentBreakaway = (finalFlags & JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK) != 0;

                string receiptJson = "{\n"
                    + "  \"schema_version\": 1,\n"
                    + "  \"job_id\": " + JsonEscape(jobId) + ",\n"
                    + "  \"launch_token\": " + JsonEscape(token) + ",\n"
                    + "  \"never_launched\": false,\n"
                    + "  \"supervisor_pid\": " + selfPid + ",\n"
                    + "  \"supervisor_started\": " + JsonEscape(selfStarted) + ",\n"
                    + "  \"worker_pid\": " + workerPid + ",\n"
                    + "  \"worker_started\": " + JsonEscape(workerStarted) + ",\n"
                    + "  \"containment\": \"windows_job_object_no_breakaway\",\n"
                    + "  \"limit_flags\": " + finalFlags + ",\n"
                    + "  \"kill_on_job_close\": " + (finalKillOnClose ? "true" : "false") + ",\n"
                    + "  \"breakaway_allowed\": " + (finalBreakaway ? "true" : "false") + ",\n"
                    + "  \"silent_breakaway_allowed\": " + (finalSilentBreakaway ? "true" : "false") + ",\n"
                    + "  \"assigned_before_resume\": true,\n"
                    + "  \"worker_exit_code\": " + (haveWorkerExitCode ? workerExitCode.ToString() : "null") + ",\n"
                    + "  \"terminated_by\": " + JsonEscape(terminatedBy) + ",\n"
                    + "  \"job_terminated\": " + (jobTerminated ? "true" : "false") + ",\n"
                    + "  \"residual_pids_terminated\": " + JsonUintArray(residualSorted) + ",\n"
                    + "  \"total_processes\": " + (lastQuery.Ok ? lastQuery.TotalProcesses : 0) + ",\n"
                    + "  \"active_processes\": " + (lastQuery.Ok ? lastQuery.ActiveProcesses : 1) + ",\n"
                    + "  \"assigned_processes\": " + (lastQuery.Ok ? lastQuery.AssignedProcesses : 1) + ",\n"
                    + "  \"process_ids_in_list\": " + (lastQuery.Ok ? lastQuery.ProcessIdsInList : 1) + ",\n"
                    + "  \"job_empty_verified\": " + (jobEmptyVerified ? "true" : "false") + ",\n"
                    + "  \"query_error\": " + JsonEscape(lastQuery.Error) + ",\n"
                    + "  \"verified_at_unix_ms\": " + NowUnixMs() + "\n"
                    + "}\n";
                AtomicWriteJson(receiptFile, receiptJson);

                if (!jobEmptyVerified)
                {
                    return EXIT_UNVERIFIED_TEARDOWN;
                }
                if (terminatedBy == "worker_exit" && haveWorkerExitCode)
                {
                    return unchecked((int)workerExitCode);
                }
                return 0;
            }
            catch (Exception ex)
            {
                try { Console.Error.WriteLine("windows-job-supervisor fatal: " + ex.Message); } catch { }
                return EXIT_UNVERIFIED_TEARDOWN;
            }
            finally
            {
                Interlocked.Exchange(ref stopIocpLoop, 1);
                bool iocpStopped = iocpThread == null;
                if (iocpThread != null)
                {
                    PostQueuedCompletionStatus(hIocp, 0, UIntPtr.Zero, IntPtr.Zero);
                    try { iocpStopped = iocpThread.Join(300); } catch (ThreadStateException) { }
                }
                if (hWorkerThread != IntPtr.Zero) CloseHandle(hWorkerThread);
                if (hWorkerProcess != IntPtr.Zero) CloseHandle(hWorkerProcess);
                if (hParent != IntPtr.Zero) CloseHandle(hParent);
                if (hJob != IntPtr.Zero) CloseHandle(hJob);
                // A background wait can still access these resources after the join deadline.
                // Leave them to process teardown in that case.
                if (iocpStopped)
                {
                    if (hIocp != IntPtr.Zero) CloseHandle(hIocp);
                    activeZeroEvent.Dispose();
                }
            }
        }

        private static void WriteNeverLaunchedReceipt(string receiptFile, string jobId, string token, uint selfPid, string selfStarted, string reason)
        {
            string json = "{\n"
                + "  \"schema_version\": 1,\n"
                + "  \"job_id\": " + JsonEscape(jobId) + ",\n"
                + "  \"launch_token\": " + JsonEscape(token) + ",\n"
                + "  \"never_launched\": true,\n"
                + "  \"supervisor_pid\": " + selfPid + ",\n"
                + "  \"supervisor_started\": " + JsonEscape(selfStarted) + ",\n"
                + "  \"worker_pid\": null,\n"
                + "  \"worker_started\": null,\n"
                + "  \"containment\": \"none_launched\",\n"
                + "  \"terminated_by\": " + JsonEscape(reason) + ",\n"
                + "  \"job_empty_verified\": true,\n"
                + "  \"active_processes\": 0,\n"
                + "  \"assigned_processes\": 0,\n"
                + "  \"process_ids_in_list\": 0,\n"
                + "  \"verified_at_unix_ms\": " + NowUnixMs() + "\n"
                + "}\n";
            AtomicWriteJson(receiptFile, json);
        }
    }
}
