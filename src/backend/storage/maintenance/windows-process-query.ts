export const processScript = String.raw`
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
$stage = 10
trap { exit $stage }
function Initialize-CommandReader {
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class CommandReader {
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern IntPtr OpenProcess(uint access, bool inherit, uint id);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern uint GetProcessId(IntPtr handle);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool GetProcessTimes(IntPtr handle, out long created, out long exited, out long kernel, out long user);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool GetExitCodeProcess(IntPtr handle, out uint code);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool CloseHandle(IntPtr handle);
    [DllImport("ntdll.dll")]
    static extern int NtQueryInformationProcess(IntPtr handle, int kind, IntPtr buffer, int size, out int returned);

    public static string Failure;
    public static bool Exited;
    static string Fail(string call, int status) {
        Failure = call + ":" + status;
        return null;
    }

    static bool SameProcess(IntPtr handle, uint id, long expected, out long created) {
        long exited, kernel, user;
        uint code;
        created = 0;
        uint observed = GetProcessId(handle);
        if (observed == 0) Fail("GetProcessId", Marshal.GetLastWin32Error());
        else if (!GetProcessTimes(handle, out created, out exited, out kernel, out user)) Fail("GetProcessTimes", Marshal.GetLastWin32Error());
        else if (observed != id || expected <= 0 || created / 10 != expected / 10) Fail("ProcessIdentity", -1);
        else if (!GetExitCodeProcess(handle, out code)) Fail("GetExitCodeProcess", Marshal.GetLastWin32Error());
        else {
            Exited = code != 259;
            return !Exited;
        }
        return false;
    }

    public static string Read(uint id, long expected) {
        Failure = null;
        Exited = false;
        IntPtr handle = OpenProcess(0x1000, false, id);
        if (handle == IntPtr.Zero) return Fail("OpenProcess", Marshal.GetLastWin32Error());
        try {
            long before, after;
            if (!SameProcess(handle, id, expected, out before)) return null;
            const int capacity = 65536 + 16;
            IntPtr data = Marshal.AllocHGlobal(capacity);
            try {
                int returned;
                int status = NtQueryInformationProcess(handle, 60, data, capacity, out returned);
                if (!SameProcess(handle, id, expected, out after)) return null;
                if (before != after) return Fail("ProcessIdentity", -2);
                if (status != 0) return Fail("NtQueryInformationProcess", status);
                int header = 2 * IntPtr.Size;
                if (returned < header || returned > capacity) return Fail("ReturnLength", -1);
                int length = (ushort)Marshal.ReadInt16(data);
                int maximum = (ushort)Marshal.ReadInt16(data, 2);
                IntPtr text = Marshal.ReadIntPtr(data, IntPtr.Size);
                if (length == 0 || length % 2 != 0 || length > maximum || maximum > returned - header ||
                    text != IntPtr.Add(data, header)) return Fail("CommandBuffer", -1);
                return Marshal.PtrToStringUni(text, length / 2);
            } finally {
                Marshal.FreeHGlobal(data);
            }
        } finally {
            if (!CloseHandle(handle)) Fail("CloseHandle", Marshal.GetLastWin32Error());
        }
    }
}
'@
}
$root = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd()))
if (!$root) { exit 11 }
$stage = 12
$drive = $root.Substring(0, 2)
$disk = @(Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='$drive'")
if ($disk.Count -ne 1) { exit 13 }
if ($disk[0].DriveType -ne 3) { exit 14 }
if ($disk[0].ProviderName) { exit 15 }
$stage = 19
$session = [Diagnostics.Process]::GetCurrentProcess().SessionId
if ($null -eq $session) { exit 19 }
$stage = 30
$user = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
if (!$user) { exit 30 }
$seen = $false
$stage = 16
foreach ($p in (Get-CimInstance Win32_Process -Property ProcessId,CommandLine,Name,SessionId,CreationDate)) {
  if (!$p.Name) { exit 17 }
  if ($null -eq $p.ProcessId -or $null -eq $p.SessionId) { exit 18 }
  if ($p.ProcessId -eq $PID) { $seen = $true }
  $command = $p.CommandLine
  if (!$command -and $p.ProcessId -gt 4) {
    $stage = 36
    if (!("CommandReader" -as [type])) { Initialize-CommandReader }
    $created = if ($p.CreationDate) { $p.CreationDate.ToFileTimeUtc() } else { 0 }
    $command = [CommandReader]::Read($p.ProcessId, $created)
    $failure = [CommandReader]::Failure
    if ($failure -like "CloseHandle:*") { exit 37 }
    if ($failure -match "^(ProcessIdentity|GetProcessId|GetProcessTimes|GetExitCodeProcess):") { exit 38 }
    if ([CommandReader]::Exited) { continue }
  }
  if ($requireProfileCommands -and $p.ProcessId -gt 4 -and [string]::IsNullOrWhiteSpace($command)) { exit 39 }
  if (!$command -and $p.ProcessId -gt 4 -and $p.SessionId -eq $session) {
    $refusal = 0
    try {
      $owner = Invoke-CimMethod -InputObject $p -MethodName GetOwnerSid
      if ($owner.ReturnValue -notin 0,2,3) { $refusal = 21 }
      elseif ($owner.ReturnValue -eq 0 -and !$owner.Sid) { $refusal = 22 }
      elseif ($owner.ReturnValue -eq 0 -and $owner.Sid -eq $user) { $refusal = 23 }
    } catch {
      $refusal = 20
    }
    if ($refusal) {
      $stage = 24
      $fresh = @(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CommandLine -Filter "ProcessId=$PID OR ProcessId=$($p.ProcessId)")
      if ($fresh.ProcessId -contains $p.ProcessId) {
        if ($refusal -ne 23) { exit $refusal }
        if ($p.ProcessId -eq $PID) { exit 31 }
        $query = $fresh | Where-Object { $_.ProcessId -eq $PID }
        if ($query.ParentProcessId -eq $p.ProcessId) { exit 32 }
        if (($fresh | Where-Object { $_.ProcessId -eq $p.ProcessId }).CommandLine) { exit 33 }
        if ($p.Name -eq "node.exe") { exit 34 }
        if ($p.Name -eq "conhost.exe") { exit 35 }
        exit 23
      }
      if ($fresh.Count -ne 1 -or $fresh[0].ProcessId -ne $PID) { exit 25 }
    }
  }
  $stage = 26
  if ($command -and $command.Replace('/', '\').IndexOf($root, [StringComparison]::OrdinalIgnoreCase) -ge 0) { exit 27 }
}
if (!$seen) { exit 28 }
$stage = 29
[Console]::Write("clear")
`;
