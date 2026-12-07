[CmdletBinding()]
param(
  [switch] $SelfTest,
  [string] $PayloadPath = ''
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

function Write-PreLaunchFailureMarker {
  param(
    [object] $Payload,
    [string] $ControlDirectory,
    [string] $ExpectedSessionId,
    [string] $ExpectedTargetId
  )

  $temporaryPath = $null
  try {
    if ($null -eq $Payload -or [string]::IsNullOrWhiteSpace($ControlDirectory)) {
      return
    }
    $uuidPattern = '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89aAbB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$'
    if ($ExpectedSessionId -notmatch $uuidPattern -or $ExpectedTargetId -notmatch $uuidPattern) {
      return
    }

    $canonicalDirectory = [IO.Path]::GetFullPath($ControlDirectory)
    $failedPath = [IO.Path]::GetFullPath([string] $Payload.failedFile)
    $failedName = [IO.Path]::GetFileName($failedPath)
    $managedFailedName = $ExpectedTargetId + '.failed.json'
    if (-not [String]::Equals(
        [IO.Path]::GetDirectoryName($failedPath),
        $canonicalDirectory,
        [StringComparison]::Ordinal
      ) -or (
        -not [String]::Equals($failedName, 'failed', [StringComparison]::Ordinal) -and
        -not [String]::Equals($failedName, $managedFailedName, [StringComparison]::Ordinal)
      ) -or -not [IO.Directory]::Exists($canonicalDirectory)) {
      return
    }

    $updatedAt = [DateTime]::UtcNow.ToString(
      "yyyy-MM-dd'T'HH:mm:ss.fff'Z'",
      [Globalization.CultureInfo]::InvariantCulture
    )
    $json = '{"version":2,"sessionId":"' + $ExpectedSessionId +
      '","targetId":"' + $ExpectedTargetId +
      '","state":"failed","updatedAt":"' + $updatedAt + '"}' + "`n"
    $bytes = [Text.Encoding]::UTF8.GetBytes($json)
    $temporaryPath = $failedPath + '.' + $PID + '.' + [Guid]::NewGuid().ToString('N') + '.tmp'
    $file = [IO.File]::Open(
      $temporaryPath,
      [IO.FileMode]::CreateNew,
      [IO.FileAccess]::Write,
      [IO.FileShare]::None
    )
    try {
      $file.Write($bytes, 0, $bytes.Length)
      $file.Flush($true)
    } finally {
      $file.Dispose()
    }

    try {
      [IO.File]::Move($temporaryPath, $failedPath)
      $temporaryPath = $null
    } catch [IO.IOException] {
      if (-not [IO.File]::Exists($failedPath)) {
        throw
      }
    }
  } catch {
    # Preserve the original bootstrap failure and remain fail-closed if this
    # recovery marker cannot be published.
  } finally {
    if ($null -ne $temporaryPath) {
      try { [IO.File]::Delete($temporaryPath) } catch { }
    }
  }
}

$controllerSource = @'
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

namespace TerminalWindows
{
    public static class PowerShellController
    {
        private const uint CREATE_SUSPENDED = 0x00000004;
        private const uint CREATE_NEW_CONSOLE = 0x00000010;
        private const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
        private const uint STARTF_USESHOWWINDOW = 0x00000001;
        private const short SW_HIDE = 0;
        private const short SW_SHOWNORMAL = 1;
        private const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
        private const uint SYNCHRONIZE = 0x00100000;
        private const uint WAIT_OBJECT_0 = 0x00000000;
        private const uint WAIT_TIMEOUT = 0x00000102;
        private const uint WAIT_FAILED = 0xffffffff;
        private const uint CTRL_BREAK_EVENT = 1;
        private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
        private const int JobObjectBasicAccountingInformation = 1;
        private const int JobObjectBasicProcessIdList = 3;
        private const int JobObjectExtendedLimitInformation = 9;
        private const int ERROR_MORE_DATA = 234;
        private const uint MOVEFILE_REPLACE_EXISTING = 0x00000001;
        private const uint MOVEFILE_WRITE_THROUGH = 0x00000008;
        private const int CONTROLLER_WATCH_TIMEOUT_MS = 15000;
        private const int STD_INPUT_HANDLE = -10;
        private const int STD_OUTPUT_HANDLE = -11;
        private const uint ENABLE_VIRTUAL_TERMINAL_INPUT = 0x0200;
        private const uint ENABLE_VIRTUAL_TERMINAL_PROCESSING = 0x0004;
        private static readonly Regex UuidPattern = new Regex(
            "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89aAbB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$",
            RegexOptions.CultureInvariant);
        private static readonly Regex TokenPattern = new Regex(
            "^[A-Za-z0-9_-]{32,256}$",
            RegexOptions.CultureInvariant);
        private static readonly ConsoleControlHandler IgnoreControlHandler =
            delegate(uint controlType) { return true; };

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

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct STARTUPINFO
        {
            public int cb;
            public string lpReserved;
            public string lpDesktop;
            public string lpTitle;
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
        private struct PROCESS_INFORMATION
        {
            public IntPtr hProcess;
            public IntPtr hThread;
            public uint dwProcessId;
            public uint dwThreadId;
        }

        [UnmanagedFunctionPointer(CallingConvention.Winapi)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private delegate bool ConsoleControlHandler(uint controlType);

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern IntPtr CreateJobObject(IntPtr securityAttributes, string name);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool SetInformationJobObject(
            IntPtr job,
            int informationClass,
            ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION information,
            int informationLength);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool QueryInformationJobObject(
            IntPtr job,
            int informationClass,
            out JOBOBJECT_BASIC_ACCOUNTING_INFORMATION information,
            int informationLength,
            IntPtr returnLength);

        // A complete list of at most two PIDs is enough to prove that only
        // the wrapper shell and its console host remain.
        [StructLayout(LayoutKind.Sequential)]
        private struct JobShellProcessList
        {
            public uint AssignedCount;
            public uint ProcessCount;
            public UIntPtr FirstProcessId;
            public UIntPtr SecondProcessId;
        }

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool QueryInformationJobObject(
            IntPtr job,
            int informationClass,
            out JobShellProcessList information,
            int informationLength,
            IntPtr returnLength);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool QueryFullProcessImageNameW(
            IntPtr process, uint flags, StringBuilder executablePath, ref uint pathLength);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool TerminateJobObject(IntPtr job, uint exitCode);

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool CreateProcess(
            string applicationName,
            StringBuilder commandLine,
            IntPtr processAttributes,
            IntPtr threadAttributes,
            [MarshalAs(UnmanagedType.Bool)] bool inheritHandles,
            uint creationFlags,
            IntPtr environment,
            string currentDirectory,
            ref STARTUPINFO startupInfo,
            out PROCESS_INFORMATION processInformation);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern uint ResumeThread(IntPtr thread);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool TerminateProcess(IntPtr process, uint exitCode);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool GetExitCodeProcess(IntPtr process, out uint exitCode);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool CloseHandle(IntPtr handle);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr OpenProcess(uint desiredAccess, bool inheritHandle, uint processId);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool FreeConsole();

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool AllocConsole();

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr GetConsoleWindow();

        [DllImport("user32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool AttachConsole(uint processId);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool SetConsoleCtrlHandler(
            ConsoleControlHandler handler,
            [MarshalAs(UnmanagedType.Bool)] bool add);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool GenerateConsoleCtrlEvent(uint controlEvent, uint processGroupId);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr GetStdHandle(int nStdHandle);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool GetConsoleMode(IntPtr handle, out uint mode);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool SetConsoleMode(IntPtr handle, uint mode);


        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool PeekNamedPipe(
            IntPtr pipe,
            IntPtr buffer,
            uint bufferSize,
            IntPtr bytesRead,
            out uint totalBytesAvailable,
            IntPtr bytesLeftThisMessage);

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool MoveFileEx(string existingPath, string newPath, uint flags);

        [DllImport(
            "kernel32.dll",
            EntryPoint = "SetEnvironmentVariableW",
            SetLastError = true,
            CharSet = CharSet.Unicode,
            ExactSpelling = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool SetEnvironmentVariableNative(
            string name,
            string value);

        private sealed class ControllerWatch : IDisposable
        {
            private NamedPipeClientStream stream;
            private StreamReader reader;
            private StreamWriter writer;

            private ControllerWatch(
                NamedPipeClientStream connectedStream,
                StreamReader connectedReader,
                StreamWriter connectedWriter)
            {
                stream = connectedStream;
                reader = connectedReader;
                writer = connectedWriter;
            }

            public static ControllerWatch Connect(
                string endpoint,
                string token,
                string sessionId,
                string targetId)
            {
                if (String.IsNullOrEmpty(endpoint) && String.IsNullOrEmpty(token))
                {
                    return null;
                }
                if (String.IsNullOrEmpty(endpoint) || String.IsNullOrEmpty(token))
                {
                    throw new InvalidOperationException(
                        "Controller endpoint and authentication token must be provided together.");
                }
                if (!TokenPattern.IsMatch(token))
                {
                    throw new InvalidOperationException(
                        "Controller authentication token is invalid.");
                }

                const string prefix = @"\\.\pipe\";
                if (!endpoint.StartsWith(prefix, StringComparison.OrdinalIgnoreCase) ||
                    endpoint.Length == prefix.Length)
                {
                    throw new InvalidOperationException(
                        "Managed controller named-pipe endpoint is invalid.");
                }

                NamedPipeClientStream pipe = null;
                StreamReader pipeReader = null;
                StreamWriter pipeWriter = null;
                try
                {
                    pipe = new NamedPipeClientStream(
                        ".",
                        endpoint.Substring(prefix.Length),
                        PipeDirection.InOut,
                        PipeOptions.Asynchronous);
                    pipe.Connect(CONTROLLER_WATCH_TIMEOUT_MS);
                    UTF8Encoding encoding = new UTF8Encoding(false);
                    pipeReader = new StreamReader(pipe, encoding, false, 1024, true);
                    pipeWriter = new StreamWriter(pipe, encoding, 1024, true);
                    pipeWriter.NewLine = "\n";
                    pipeWriter.AutoFlush = true;

                    string target = targetId.ToLowerInvariant();
                    string request =
                        "{\"type\":\"watch\",\"authenticationToken\":\"" + token +
                        "\",\"requestId\":\"" + target +
                        "\",\"sessionId\":\"" + sessionId.ToLowerInvariant() +
                        "\",\"targetId\":\"" + target + "\"}";
                    pipeWriter.WriteLine(request);

                    Task<string> acknowledgementTask = pipeReader.ReadLineAsync();
                    if (!acknowledgementTask.Wait(CONTROLLER_WATCH_TIMEOUT_MS))
                    {
                        throw new TimeoutException(
                            "Timed out reading the managed controller watch acknowledgement.");
                    }
                    string acknowledgement = acknowledgementTask.Result;
                    string expected =
                        "{\"type\":\"watching\",\"requestId\":\"" + target + "\"}";
                    if (!String.Equals(acknowledgement, expected, StringComparison.Ordinal))
                    {
                        throw new InvalidOperationException(
                            "Managed controller watch authentication failed.");
                    }
                    return new ControllerWatch(pipe, pipeReader, pipeWriter);
                }
                catch
                {
                    if (pipeWriter != null) pipeWriter.Dispose();
                    if (pipeReader != null) pipeReader.Dispose();
                    if (pipe != null) pipe.Dispose();
                    throw;
                }
            }

            public bool IsDisconnected()
            {
                // NamedPipeClientStream.IsConnected is the reliable managed
                // connection state here. Do not use PeekNamedPipe as a health
                // probe: on Windows asynchronous named-pipe handles can make
                // PeekNamedPipe report failure even while the authenticated
                // watch connection is valid, which incorrectly triggered
                // shutdown immediately after ready was acknowledged.
                return stream == null || !stream.IsConnected;
            }

            public void SendState(string state)
            {
                if (writer == null)
                {
                    return;
                }
                writer.WriteLine(
                    "{\"type\":\"state\",\"state\":\"" + state + "\"}");
            }

            public void TrySendState(string state)
            {
                try
                {
                    SendState(state);
                }
                catch
                {
                    // Atomic recovery markers remain authoritative.
                }
            }

            public void Dispose()
            {
                try
                {
                    if (writer != null)
                    {
                        writer.Dispose();
                    }
                }
                finally
                {
                    writer = null;
                    try
                    {
                        if (reader != null)
                        {
                            reader.Dispose();
                        }
                    }
                    finally
                    {
                        reader = null;
                        if (stream != null)
                        {
                            stream.Dispose();
                        }
                        stream = null;
                    }
                }
            }
        }

        private static void ThrowLastError(string operation)
        {
            throw new Win32Exception(Marshal.GetLastWin32Error(), operation);
        }

        private static void TryReportError(Exception error)
        {
            try
            {
                Console.Error.WriteLine(error.Message);
            }
            catch
            {
                // Attaching to the managed console can invalidate inherited
                // standard handles. Recovery markers carry lifecycle truth.
            }
        }

        private static string Required(string value, string description)
        {
            if (String.IsNullOrEmpty(value))
            {
                throw new InvalidOperationException(
                    "Missing required controller " + description + ".");
            }
            return value;
        }

        private static string RequiredUuid(string value, string description)
        {
            string required = Required(value, description);
            if (!UuidPattern.IsMatch(required))
            {
                throw new InvalidOperationException("Invalid controller UUID.");
            }
            return required.ToLowerInvariant();
        }

        public static void SetProcessEnvironmentVariable(string name, string value)
        {
            name = Required(name, "environment variable name");
            if (name.IndexOf('=') >= 0)
            {
                throw new InvalidOperationException(
                    "Controller environment variable names cannot contain an equals sign.");
            }
            if (value == null)
            {
                value = String.Empty;
            }
            if (!SetEnvironmentVariableNative(name, value))
            {
                ThrowLastError("Setting a controller environment variable failed");
            }
        }

        private static string QuoteCreateProcessArgument(string value)
        {
            StringBuilder quoted = new StringBuilder();
            quoted.Append('"');
            int backslashes = 0;
            for (int index = 0; index < value.Length; index++)
            {
                char character = value[index];
                if (character == '\\')
                {
                    backslashes += 1;
                    continue;
                }
                if (character == '"')
                {
                    quoted.Append('\\', backslashes * 2 + 1);
                    quoted.Append('"');
                    backslashes = 0;
                    continue;
                }
                quoted.Append('\\', backslashes);
                backslashes = 0;
                quoted.Append(character);
            }
            quoted.Append('\\', backslashes * 2);
            quoted.Append('"');
            return quoted.ToString();
        }

        private static void ConfigureKillOnClose(IntPtr job)
        {
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits =
                new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
            limits.BasicLimitInformation.LimitFlags =
                JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if (!SetInformationJobObject(
                    job,
                    JobObjectExtendedLimitInformation,
                    ref limits,
                    Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION))))
            {
                ThrowLastError("SetInformationJobObject failed");
            }
        }

        private static bool IsJobEmpty(IntPtr job)
        {
            JOBOBJECT_BASIC_ACCOUNTING_INFORMATION accounting;
            if (!QueryInformationJobObject(
                    job,
                    JobObjectBasicAccountingInformation,
                    out accounting,
                    Marshal.SizeOf(typeof(JOBOBJECT_BASIC_ACCOUNTING_INFORMATION)),
                    IntPtr.Zero))
            {
                ThrowLastError("QueryInformationJobObject failed");
            }
            return accounting.ActiveProcesses == 0;
        }

        private static bool IsJobPossiblyActive(IntPtr job)
        {
            try
            {
                return !IsJobEmpty(job);
            }
            catch
            {
                return true;
            }
        }

        private static bool WaitForJobEmpty(IntPtr job, uint timeoutMs)
        {
            Stopwatch stopwatch = Stopwatch.StartNew();
            if (IsJobEmpty(job))
            {
                return true;
            }
            for (;;)
            {
                long remaining = (long)timeoutMs - stopwatch.ElapsedMilliseconds;
                if (remaining <= 0)
                {
                    break;
                }
                Thread.Sleep((int)Math.Min(50L, remaining));
                if (IsJobEmpty(job))
                {
                    return true;
                }
            }
            return IsJobEmpty(job);
        }

        private static long RequestedForceAt(string shutdownRequestFile, long fallbackForceAt)
        {
            try
            {
                string json = File.ReadAllText(shutdownRequestFile);
                Match match = Regex.Match(json, "\\\"forceAt\\\"\\s*:\\s*(null|[0-9]+)");
                if (!match.Success || match.Groups[1].Value == "null")
                {
                    return match.Success ? -1L : fallbackForceAt;
                }
                long value;
                return Int64.TryParse(match.Groups[1].Value, out value) && value >= 0
                    ? value
                    : fallbackForceAt;
            }
            catch
            {
                return fallbackForceAt;
            }
        }

        private static bool IsSystemConsoleHost(ulong processId)
        {
            if (processId == 0 || processId > UInt32.MaxValue) return false;
            IntPtr process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, (uint)processId);
            if (process == IntPtr.Zero) return false;
            try
            {
                StringBuilder executablePath = new StringBuilder(512);
                uint pathLength = (uint)executablePath.Capacity;
                return QueryFullProcessImageNameW(process, 0, executablePath, ref pathLength) &&
                    String.Equals(executablePath.ToString(), Path.Combine(Environment.SystemDirectory, "conhost.exe"),
                        StringComparison.OrdinalIgnoreCase);
            }
            finally
            {
                Close(ref process);
            }
        }

        private static bool? HasJobApplicationProcesses(IntPtr job, uint shellPid)
        {
            JobShellProcessList processes;
            if (!QueryInformationJobObject(
                    job,
                    JobObjectBasicProcessIdList,
                    out processes,
                    Marshal.SizeOf(typeof(JobShellProcessList)),
                    IntPtr.Zero))
            {
                return Marshal.GetLastWin32Error() == ERROR_MORE_DATA ? true : (bool?)null;
            }

            ulong firstPid = processes.FirstProcessId.ToUInt64();
            ulong secondPid = processes.SecondProcessId.ToUInt64();
            return processes.AssignedCount > processes.ProcessCount ||
                (processes.ProcessCount >= 1 && firstPid != shellPid && !IsSystemConsoleHost(firstPid)) ||
                (processes.ProcessCount >= 2 && secondPid != shellPid && !IsSystemConsoleHost(secondPid));
        }

        private static bool WaitForJobEmptyUntil(
            IntPtr job,
            long graceMs,
            string shutdownRequestFile,
            PROCESS_INFORMATION child,
            bool finishWrapperAfterApplications)
        {
            long fallbackForceAt = graceMs < 0
                ? -1L
                : DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + graceMs;
            for (;;)
            {
                if (IsJobEmpty(job))
                {
                    return true;
                }
                long forceAt = RequestedForceAt(shutdownRequestFile, fallbackForceAt);
                if (forceAt >= 0 && DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() >= forceAt)
                {
                    return false;
                }
                // Ctrl+Break can leave cmd.exe waiting at its batch-abort prompt
                // after the applications have exited. Reap only our wrapper and
                // still wait for the Job (including the console host) to empty.
                if (finishWrapperAfterApplications &&
                    HasJobApplicationProcesses(job, child.dwProcessId) == false &&
                    (WaitForSingleObject(child.hProcess, 0) == WAIT_OBJECT_0 || TerminateProcess(child.hProcess, 0)))
                {
                    finishWrapperAfterApplications = false;
                }
                Thread.Sleep(50);
            }
        }

        private static void AttachManagedConsole(uint processId)
        {
            FreeConsole();
            // A freshly resumed child needs a brief moment to initialize its
            // console before AttachConsole can bind to it. Retry for a short
            // window so fast-starting children (including the self-test
            // payload) are reliably attachable.
            int lastError = 0;
            for (int attempt = 0; attempt < 20; attempt++)
            {
                if (AttachConsole(processId))
                {
                    if (!SetConsoleCtrlHandler(IgnoreControlHandler, true))
                    {
                        ThrowLastError("SetConsoleCtrlHandler failed");
                    }
                    return;
                }
                lastError = Marshal.GetLastWin32Error();
                Thread.Sleep(25);
            }
            throw new Win32Exception(lastError, "AttachConsole failed");
        }

        private static void EnableChildVirtualTerminal(uint childPid)
        {
            // Configure the child's freshly-allocated CREATE_NEW_CONSOLE
            // console with virtual terminal input/output modes so that
            // interactive CLI programs (readline, inquirer, @inquirer/prompts,
            // nx, jest --watch, etc.) receive arrow keys as ANSI escape
            // sequences and can render cursor movement with ANSI output.
            //
            // The child is still CREATE_SUSPENDED at this point, so its main
            // thread has not started and there is no race with cmd.exe or
            // with the user's command reading stdin. We detach from the
            // controller's own console first, attach to the child's, set the
            // modes, and detach again. ENABLE_PROCESSED_INPUT is intentionally
            // preserved so Ctrl+C continues to be delivered as a CTRL_C_EVENT
            // (which becomes SIGINT for the user's program), matching the
            // pre-existing "Ctrl+C works" behavior.
            if (!FreeConsole())
            {
                return;
            }
            if (!AttachConsole(childPid))
            {
                // Best-effort fallback: leave the controller with a usable
                // console so the rest of the lifecycle still works. The
                // child keeps its default console mode in this rare path.
                AllocConsole();
                return;
            }
            try
            {
                IntPtr inputHandle = GetStdHandle(STD_INPUT_HANDLE);
                if (inputHandle != IntPtr.Zero && inputHandle != new IntPtr(-1))
                {
                    uint inputMode;
                    if (GetConsoleMode(inputHandle, out inputMode))
                    {
                        SetConsoleMode(
                            inputHandle,
                            inputMode | ENABLE_VIRTUAL_TERMINAL_INPUT);
                    }
                }
                IntPtr outputHandle = GetStdHandle(STD_OUTPUT_HANDLE);
                if (outputHandle != IntPtr.Zero && outputHandle != new IntPtr(-1))
                {
                    uint outputMode;
                    if (GetConsoleMode(outputHandle, out outputMode))
                    {
                        SetConsoleMode(
                            outputHandle,
                            outputMode | ENABLE_VIRTUAL_TERMINAL_PROCESSING);
                    }
                }
            }
            finally
            {
                FreeConsole();
            }
        }

        private static bool TrySendCtrlBreak()
        {
            bool sent = GenerateConsoleCtrlEvent(CTRL_BREAK_EVENT, 0);
            Thread.Sleep(50);
            return sent;
        }

        private static bool SupervisorExited(IntPtr supervisor)
        {
            uint result = WaitForSingleObject(supervisor, 0);
            if (result == WAIT_OBJECT_0)
            {
                return true;
            }
            if (result == WAIT_TIMEOUT)
            {
                return false;
            }
            ThrowLastError("Waiting for the supervisor process failed");
            return false;
        }

        private static string MarkerTimestamp()
        {
            return DateTime.UtcNow.ToString(
                "yyyy-MM-dd'T'HH:mm:ss.fff'Z'",
                CultureInfo.InvariantCulture);
        }

        private static void WriteStateMarker(
            string path,
            string sessionId,
            string targetId,
            string state)
        {
            if (String.IsNullOrEmpty(path) ||
                String.IsNullOrEmpty(sessionId) ||
                String.IsNullOrEmpty(targetId))
            {
                throw new InvalidOperationException(
                    "Marker path and identity are required.");
            }
            string parent = Path.GetDirectoryName(path);
            if (String.IsNullOrEmpty(parent))
            {
                throw new InvalidOperationException(
                    "Marker path must include a parent directory.");
            }
            Directory.CreateDirectory(parent);
            string json =
                "{\"version\":2,\"sessionId\":\"" + sessionId +
                "\",\"targetId\":\"" + targetId +
                "\",\"state\":\"" + state +
                "\",\"updatedAt\":\"" + MarkerTimestamp() + "\"}\n";
            byte[] bytes = new UTF8Encoding(false).GetBytes(json);

            string temporaryPath = null;
            for (int attempt = 0; attempt < 256; attempt++)
            {
                string candidate =
                    path + "." +
                    System.Diagnostics.Process.GetCurrentProcess().Id.ToString(
                        CultureInfo.InvariantCulture) + "." +
                    DateTime.UtcNow.Ticks.ToString(CultureInfo.InvariantCulture) + "." +
                    attempt.ToString(CultureInfo.InvariantCulture) + ".tmp";
                bool candidateCreated = false;
                try
                {
                    using (FileStream file = new FileStream(
                        candidate,
                        FileMode.CreateNew,
                        FileAccess.Write,
                        FileShare.None,
                        4096,
                        FileOptions.WriteThrough))
                    {
                        candidateCreated = true;
                        file.Write(bytes, 0, bytes.Length);
                        file.Flush(true);
                    }
                    temporaryPath = candidate;
                    break;
                }
                catch (IOException)
                {
                    if (candidateCreated)
                    {
                        try { File.Delete(candidate); } catch { }
                        throw;
                    }
                    // Retry only when CreateNew found an existing candidate.
                    if (!File.Exists(candidate))
                    {
                        throw;
                    }
                }
            }
            if (temporaryPath == null)
            {
                throw new IOException("Unable to allocate a temporary marker file.");
            }

            try
            {
                if (!MoveFileEx(
                        temporaryPath,
                        path,
                        MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH))
                {
                    ThrowLastError("Publishing marker failed");
                }
                temporaryPath = null;
            }
            finally
            {
                if (temporaryPath != null)
                {
                    try { File.Delete(temporaryPath); } catch { }
                }
            }
        }

        private static void TryWriteStateMarker(
            string path,
            string sessionId,
            string targetId,
            string state)
        {
            try
            {
                if (!String.IsNullOrEmpty(path) &&
                    !String.IsNullOrEmpty(sessionId) &&
                    !String.IsNullOrEmpty(targetId))
                {
                    WriteStateMarker(path, sessionId, targetId, state);
                }
            }
            catch
            {
                // The owner may already have removed its private state directory.
            }
        }

        private static void Close(ref IntPtr handle)
        {
            if (handle != IntPtr.Zero && handle != new IntPtr(-1))
            {
                CloseHandle(handle);
                handle = IntPtr.Zero;
            }
        }

        public static int SelfTest()
        {
            IntPtr job = IntPtr.Zero;
            IntPtr childProcess = IntPtr.Zero;
            IntPtr childThread = IntPtr.Zero;
            bool childCreated = false;
            bool childAssigned = false;

            try
            {
                job = CreateJobObject(IntPtr.Zero, null);
                if (job == IntPtr.Zero)
                {
                    ThrowLastError("Self-test CreateJobObject failed");
                }
                ConfigureKillOnClose(job);

                string comspec = Environment.GetEnvironmentVariable("ComSpec");
                if (String.IsNullOrEmpty(comspec))
                {
                    comspec = "cmd.exe";
                }

                STARTUPINFO startup = new STARTUPINFO();
                startup.cb = Marshal.SizeOf(typeof(STARTUPINFO));
                startup.dwFlags = STARTF_USESHOWWINDOW;
                startup.wShowWindow = SW_HIDE;
                PROCESS_INFORMATION child;
                StringBuilder commandLine = new StringBuilder(
                    QuoteCreateProcessArgument(comspec) +
                    " /d /q /c exit /b 0");
                uint flags =
                    CREATE_SUSPENDED |
                    CREATE_NEW_CONSOLE |
                    CREATE_UNICODE_ENVIRONMENT;
                if (!CreateProcess(
                        comspec,
                        commandLine,
                        IntPtr.Zero,
                        IntPtr.Zero,
                        false,
                        flags,
                        IntPtr.Zero,
                        null,
                        ref startup,
                        out child))
                {
                    ThrowLastError("Self-test CreateProcess failed");
                }
                childCreated = true;
                childProcess = child.hProcess;
                childThread = child.hThread;

                if (!AssignProcessToJobObject(job, childProcess))
                {
                    ThrowLastError("Self-test AssignProcessToJobObject failed");
                }
                childAssigned = true;
                if (ResumeThread(childThread) == UInt32.MaxValue)
                {
                    ThrowLastError("Self-test ResumeThread failed");
                }
                Close(ref childThread);

                uint processWait = WaitForSingleObject(childProcess, 5000);
                if (processWait == WAIT_FAILED)
                {
                    ThrowLastError("Self-test child wait failed");
                }
                if (processWait != WAIT_OBJECT_0)
                {
                    if (!TerminateJobObject(job, 1))
                    {
                        ThrowLastError(
                            "Self-test timed out and could not terminate its Job Object");
                    }
                    if (!WaitForJobEmpty(job, 5000))
                    {
                        throw new InvalidOperationException(
                            "Self-test timed out and its Job Object remained active.");
                    }
                    throw new TimeoutException(
                        "Self-test command did not exit within its deadline.");
                }

                uint exitCode;
                if (!GetExitCodeProcess(childProcess, out exitCode))
                {
                    ThrowLastError(
                        "Self-test could not read its child exit code");
                }
                if (exitCode != 0)
                {
                    throw new InvalidOperationException(
                        "Self-test command returned a non-zero exit code.");
                }
                if (!WaitForJobEmpty(job, 5000))
                {
                    throw new InvalidOperationException(
                        "Self-test Job Object did not become empty.");
                }
                return 0;
            }
            catch (Exception error)
            {
                if (childCreated && !childAssigned && childProcess != IntPtr.Zero)
                {
                    if (!TerminateProcess(childProcess, 1) &&
                        childThread != IntPtr.Zero)
                    {
                        // The self-test payload is only `exit 0`; allow that
                        // harmless suspended payload to finish rather than
                        // stranding it if termination is denied by policy.
                        ResumeThread(childThread);
                    }
                    WaitForSingleObject(childProcess, 5000);
                }
                if (childAssigned && job != IntPtr.Zero &&
                    IsJobPossiblyActive(job))
                {
                    TerminateJobObject(job, 1);
                    try { WaitForJobEmpty(job, 5000); } catch { }
                }
                TryReportError(error);
                return 1;
            }
            finally
            {
                Close(ref childThread);
                Close(ref childProcess);
                Close(ref job);
            }
        }

        public static int Run(
            string commandFile,
            string comspec,
            string workingDirectory,
            string title,
            string sessionId,
            string targetId,
            string targetToken,
            string readyFile,
            string stoppingFile,
            string stoppedFile,
            string failedFile,
            string forcedFile,
            string shutdownRequestFile,
            long graceMs,
            uint forceWaitMs,
            uint supervisorPid,
            string shutdownToken,
            string controlEndpoint,
            string controlToken)
        {
            IntPtr job = IntPtr.Zero;
            IntPtr supervisor = IntPtr.Zero;
            IntPtr childProcess = IntPtr.Zero;
            IntPtr childThread = IntPtr.Zero;
            ControllerWatch controllerWatch = null;
            bool childCreated = false;
            bool childAssigned = false;
            string canonicalSessionId = String.Empty;
            string canonicalTargetId = String.Empty;

            try
            {
                commandFile = Required(commandFile, "command-file");
                comspec = Required(comspec, "comspec");
                workingDirectory = Required(workingDirectory, "working directory");
                title = Required(title, "title");
                canonicalSessionId = RequiredUuid(sessionId, "session ID");
                canonicalTargetId = RequiredUuid(targetId, "target ID");
                targetToken = Required(targetToken, "target token");
                readyFile = Required(readyFile, "ready-file");
                stoppingFile = Required(stoppingFile, "stopping-file");
                stoppedFile = Required(stoppedFile, "stopped-file");
                failedFile = Required(failedFile, "failed-file");
                forcedFile = Required(forcedFile, "forced-file");
                shutdownRequestFile = Required(shutdownRequestFile, "shutdown-request-file");

                if (!File.Exists(commandFile))
                {
                    throw new FileNotFoundException(
                        "Command file does not exist.", commandFile);
                }
                if (!Directory.Exists(workingDirectory))
                {
                    throw new DirectoryNotFoundException(
                        "Working directory does not exist or is not a directory.");
                }
                if (!File.Exists(targetToken))
                {
                    throw new InvalidOperationException(
                        "Target ownership token disappeared before launch.");
                }
                if (!String.IsNullOrEmpty(shutdownToken) &&
                    !File.Exists(shutdownToken))
                {
                    throw new InvalidOperationException(
                        "Supervisor shutdown token disappeared before launch.");
                }

                Environment.SetEnvironmentVariable(
                    "TERMHELM_COMMAND_FILE",
                    commandFile,
                    EnvironmentVariableTarget.Process);

                if (supervisorPid != 0)
                {
                    supervisor = OpenProcess(SYNCHRONIZE, false, supervisorPid);
                    if (supervisor == IntPtr.Zero)
                    {
                        ThrowLastError(
                            "Unable to retain supervisor process handle");
                    }
                }

                controllerWatch = ControllerWatch.Connect(
                    controlEndpoint,
                    controlToken,
                    canonicalSessionId,
                    canonicalTargetId);

                job = CreateJobObject(IntPtr.Zero, null);
                if (job == IntPtr.Zero)
                {
                    ThrowLastError("CreateJobObject failed");
                }
                ConfigureKillOnClose(job);

                STARTUPINFO startup = new STARTUPINFO();
                startup.cb = Marshal.SizeOf(typeof(STARTUPINFO));
                startup.lpTitle = title;
                startup.dwFlags = STARTF_USESHOWWINDOW;
                startup.wShowWindow = SW_SHOWNORMAL;
                PROCESS_INFORMATION child;
                // Switch the target console to UTF-8 before cmd.exe reads the batch file.
                // Changing code page inside the batch file can garble its buffered contents.
                string codePageCommand = QuoteCreateProcessArgument(Path.Combine(Environment.SystemDirectory, "chcp.com"));
                StringBuilder commandLine = new StringBuilder(
                    QuoteCreateProcessArgument(comspec) +
                    " /d /q /v:off /s /c " +
                    "\"" + codePageCommand + " 65001 >nul & \"%TERMHELM_COMMAND_FILE%\"\"");
                // Detach from any inherited ConPTY pseudo-console, then allocate
                // a real Win32 console. On Windows 11, CREATE_NEW_CONSOLE
                // from a ConPTY-attached process creates an invisible
                // pseudo-console. FreeConsole+AllocConsole gives us a real
                // conhost-backed console so the child's CREATE_NEW_CONSOLE
                // gets a properly visible window.
                FreeConsole();
                AllocConsole();
                // NOTE: do NOT hide the controller's own console here.
                // Hiding it also makes the child's CREATE_NEW_CONSOLE
                // window invisible on Windows 11. Instead, the window
                // is hidden after the child is created.
                uint flags =
                    CREATE_SUSPENDED |
                    CREATE_NEW_CONSOLE |
                    CREATE_UNICODE_ENVIRONMENT;
                if (!CreateProcess(
                        comspec,
                        commandLine,
                        IntPtr.Zero,
                        IntPtr.Zero,
                        false,
                        flags,
                        IntPtr.Zero,
                        workingDirectory,
                        ref startup,
                        out child))
                {
                    ThrowLastError("CreateProcess failed");
                }
                childCreated = true;
                childProcess = child.hProcess;
                childThread = child.hThread;

                if (!AssignProcessToJobObject(job, childProcess))
                {
                    ThrowLastError("AssignProcessToJobObject failed");
                }
                childAssigned = true;
                // Capture the controller's console window before we detach
                // to configure the child's console. ShowWindow is still
                // applied later, after ResumeThread, to preserve the existing
                // Windows 11 timing where the child's CREATE_NEW_CONSOLE
                // window only becomes fully visible after the child main
                // thread starts.
                IntPtr ownConsole = GetConsoleWindow();
                // Enable VT input/output on the child's console while it is
                // still CREATE_SUSPENDED, so interactive CLIs in the target
                // receive arrow keys as ANSI escape sequences (and can emit
                // them) from the very first input event. See
                // EnableChildVirtualTerminal for the rationale.
                EnableChildVirtualTerminal(child.dwProcessId);
                if (ResumeThread(childThread) == UInt32.MaxValue)
                {
                    ThrowLastError("ResumeThread failed");
                }
                // The console is only needed for a graceful Ctrl+Break during
                // shutdown, so AttachManagedConsole is deferred to that path.
                Close(ref childThread);

                // Now that the child's visible console window exists, hide
                // our own allocated console.
                if (ownConsole != IntPtr.Zero)
                {
                    ShowWindow(ownConsole, SW_HIDE);
                }

                if (controllerWatch != null)
                {
                    controllerWatch.SendState("ready");
                }
                WriteStateMarker(
                    readyFile,
                    canonicalSessionId,
                    canonicalTargetId,
                    "ready");

                bool shutdownRequested = false;
                while (!IsJobEmpty(job))
                {
                    if (!File.Exists(targetToken) ||
                        (!String.IsNullOrEmpty(shutdownToken) &&
                         !File.Exists(shutdownToken)) ||
                        (supervisor != IntPtr.Zero &&
                         SupervisorExited(supervisor)) ||
                        (controllerWatch != null &&
                         controllerWatch.IsDisconnected()))
                    {
                        shutdownRequested = true;
                        break;
                    }
                    Thread.Sleep(100);
                }

                if (shutdownRequested && !IsJobEmpty(job))
                {
                    if (controllerWatch != null)
                    {
                        controllerWatch.TrySendState("stopping");
                    }
                    WriteStateMarker(
                        stoppingFile,
                        canonicalSessionId,
                        canonicalTargetId,
                        "stopping");
                    // Re-attach to the child's console to deliver a graceful
                    // Ctrl+Break. If the child already exited, its console is
                    // gone and we skip straight to forced termination below.
                    bool finishWrapperAfterApplications = false;
                    if (WaitForSingleObject(childProcess, 0) == WAIT_TIMEOUT)
                    {
                        try
                        {
                            AttachManagedConsole(child.dwProcessId);
                            try
                            {
                                bool hasApplications = HasJobApplicationProcesses(job, child.dwProcessId) == true;
                                finishWrapperAfterApplications = TrySendCtrlBreak() && hasApplications;
                            }
                            finally
                            {
                                FreeConsole();
                            }
                        }
                        catch
                        {
                            // Child console already torn down; fall through.
                        }
                    }
                    if (!WaitForJobEmptyUntil(job, graceMs, shutdownRequestFile, child, finishWrapperAfterApplications))
                    {
                        WriteStateMarker(
                            forcedFile,
                            canonicalSessionId,
                            canonicalTargetId,
                            "forced");
                        if (!TerminateJobObject(job, 143))
                        {
                            ThrowLastError("TerminateJobObject failed");
                        }
                        if (!WaitForJobEmpty(job, forceWaitMs))
                        {
                            throw new InvalidOperationException(
                                "Job Object remained active after forced termination.");
                        }
                    }
                }

                if (controllerWatch != null)
                {
                    controllerWatch.TrySendState("stopped");
                }
                WriteStateMarker(
                    stoppedFile,
                    canonicalSessionId,
                    canonicalTargetId,
                    "stopped");
                return 0;
            }
            catch (Exception error)
            {
                bool terminationConfirmed = !childCreated;
                if (childCreated && !childAssigned &&
                    childProcess != IntPtr.Zero)
                {
                    if (TerminateProcess(childProcess, 1) &&
                        WaitForSingleObject(childProcess, forceWaitMs) ==
                            WAIT_OBJECT_0)
                    {
                        terminationConfirmed = true;
                    }
                }
                if (childAssigned && job != IntPtr.Zero)
                {
                    try
                    {
                        if (!IsJobPossiblyActive(job))
                        {
                            terminationConfirmed = true;
                        }
                        else
                        {
                            TryWriteStateMarker(
                                forcedFile,
                                canonicalSessionId,
                                canonicalTargetId,
                                "forced");
                            if (TerminateJobObject(job, 1) &&
                                WaitForJobEmpty(job, forceWaitMs))
                            {
                                terminationConfirmed = true;
                            }
                        }
                    }
                    catch
                    {
                        terminationConfirmed = false;
                    }
                }
                if (terminationConfirmed)
                {
                    TryWriteStateMarker(
                        failedFile,
                        canonicalSessionId,
                        canonicalTargetId,
                        "failed");
                }
                TryReportError(error);
                return 1;
            }
            finally
            {
                try
                {
                    Close(ref childThread);
                    Close(ref childProcess);
                    Close(ref supervisor);
                    if (controllerWatch != null)
                    {
                        controllerWatch.Dispose();
                    }
                }
                finally
                {
                    // Closing this kill-on-close handle cannot be skipped even
                    // if named-pipe cleanup throws.
                    Close(ref job);
                }
            }
        }
    }
}
'@

$payload = $null
$payloadDirectory = $null
$expectedSessionId = $null
$expectedTargetId = $null
$commandFile = $null
$exitMessageFile = $null
$runEntered = $false
try {
  if ($SelfTest) {
    Add-Type -TypeDefinition $controllerSource -Language CSharp -ErrorAction Stop
    $selfTestExitCode = [TerminalWindows.PowerShellController]::SelfTest()
    exit $selfTestExitCode
  }

  if ([string]::IsNullOrWhiteSpace($PayloadPath)) {
    throw 'Missing required controller payload path.'
  }
  $payloadFullPath = [IO.Path]::GetFullPath($PayloadPath)
  $payloadDirectory = [IO.Path]::GetDirectoryName($payloadFullPath)
  try {
    $payloadFileName = [IO.Path]::GetFileName($payloadFullPath)
    $payloadSuffix = '.controller.json'
    if (-not $payloadFileName.EndsWith($payloadSuffix, [StringComparison]::Ordinal)) {
      throw 'Controller payload filename is invalid.'
    }
    $payloadIdentity = $payloadFileName.Substring(0, $payloadFileName.Length - $payloadSuffix.Length)
    $identitySeparator = $payloadIdentity.IndexOf('.')
    if ($identitySeparator -le 0 -or $identitySeparator -ne $payloadIdentity.LastIndexOf('.')) {
      throw 'Controller payload filename is invalid.'
    }
    $expectedSessionId = $payloadIdentity.Substring(0, $identitySeparator)
    $expectedTargetId = $payloadIdentity.Substring($identitySeparator + 1)
    $payloadJson = [IO.File]::ReadAllText($payloadFullPath, [Text.Encoding]::UTF8)
    $payload = $payloadJson | ConvertFrom-Json -ErrorAction Stop
    if (-not [String]::Equals(
        [string] $payload.sessionId,
        $expectedSessionId,
        [StringComparison]::Ordinal
      ) -or -not [String]::Equals(
        [string] $payload.targetId,
        $expectedTargetId,
        [StringComparison]::Ordinal
      )) {
      throw 'Controller payload identity does not match its filename.'
    }
    $expectedCommandFile = [IO.Path]::GetFullPath(
      [IO.Path]::Combine($payloadDirectory, "$expectedTargetId.cmd")
    )
    $actualCommandFile = [IO.Path]::GetFullPath([string] $payload.commandFile)
    if (-not [String]::Equals(
        $actualCommandFile,
        $expectedCommandFile,
        [StringComparison]::OrdinalIgnoreCase
      )) {
      throw 'Controller command-file identity is invalid.'
    }
    $commandFile = $actualCommandFile
    $payloadExitMessageFile = [string] $payload.exitMessageFile
    if (-not [String]::IsNullOrWhiteSpace($payloadExitMessageFile)) {
      $expectedExitMessageFile = [IO.Path]::GetFullPath(
        [IO.Path]::Combine($payloadDirectory, "$expectedTargetId.exit-message.txt")
      )
      $actualExitMessageFile = [IO.Path]::GetFullPath($payloadExitMessageFile)
      if (-not [String]::Equals(
          $actualExitMessageFile,
          $expectedExitMessageFile,
          [StringComparison]::OrdinalIgnoreCase
        )) {
        throw 'Controller exit-message-file identity is invalid.'
      }
      $exitMessageFile = $actualExitMessageFile
    } else {
      $exitMessageFile = ''
    }
  } finally {
    # The payload contains target environment values and the authenticated
    # control token. It must not remain on disk once parsing has finished.
    [IO.File]::Delete($payloadFullPath)
    if ([IO.File]::Exists($payloadFullPath)) {
      throw 'Controller payload deletion could not be confirmed.'
    }
  }

  # Parse and delete the secret-bearing payload before compiling. Target
  # environment variables are still applied only after compilation succeeds.
  Add-Type -TypeDefinition $controllerSource -Language CSharp -ErrorAction Stop
  foreach ($entry in $payload.environment) {
    [TerminalWindows.PowerShellController]::SetProcessEnvironmentVariable(
      [string] $entry.key,
      [string] $entry.value
    )
  }
  [TerminalWindows.PowerShellController]::SetProcessEnvironmentVariable(
    'TERMHELM_EXIT_MESSAGE_FILE',
    [string] $payload.exitMessageFile
  )

  $comspec = [string] $payload.comspec
  $workingDirectory = [string] $payload.cwd
  $title = [string] $payload.title
  $sessionId = [string] $payload.sessionId
  $targetId = [string] $payload.targetId
  $targetToken = [string] $payload.targetToken
  $readyFile = [string] $payload.readyFile
  $stoppingFile = [string] $payload.stoppingFile
  $stoppedFile = [string] $payload.stoppedFile
  $failedFile = [string] $payload.failedFile
  $forcedFile = [string] $payload.forcedFile
  $shutdownRequestFile = [string] $payload.shutdownRequestFile
  $graceMs = [Int64] $payload.graceMs
  $forceWaitMs = [UInt32] $payload.forceWaitMs
  $supervisorPid = [UInt32] $payload.supervisorPid
  $shutdownToken = [string] $payload.shutdownToken
  $controlEndpoint = [string] $payload.controlEndpoint
  $controlToken = [string] $payload.controlToken

  $runEntered = $true
  $exitCode = [TerminalWindows.PowerShellController]::Run(
    $commandFile,
    $comspec,
    $workingDirectory,
    $title,
    $sessionId,
    $targetId,
    $targetToken,
    $readyFile,
    $stoppingFile,
    $stoppedFile,
    $failedFile,
    $forcedFile,
    $shutdownRequestFile,
    $graceMs,
    $forceWaitMs,
    $supervisorPid,
    $shutdownToken,
    $controlEndpoint,
    $controlToken
  )
  exit $exitCode
} catch {
  $launchError = $_
  if (-not $runEntered -and $null -ne $payload) {
    Write-PreLaunchFailureMarker $payload $payloadDirectory $expectedSessionId $expectedTargetId
  }
  [Console]::Error.WriteLine($launchError.Exception.GetBaseException().Message)
  exit 1
} finally {
  # Command and exit-message files are needed only while the Job is active.
  # Remove them after confirmed completion even if the launching Node process
  # exited without observing its plain-session completion promise.
  foreach ($privatePath in @($commandFile, $exitMessageFile)) {
    if (-not [String]::IsNullOrWhiteSpace($privatePath)) {
      try { [IO.File]::Delete($privatePath) } catch { }
    }
  }
}
