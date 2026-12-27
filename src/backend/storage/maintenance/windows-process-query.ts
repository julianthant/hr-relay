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
        Exited = false;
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
    public static int Stage = 41;
    public static string Protected;
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool GetProcessInformation(IntPtr process, int kind, out uint value, uint size);
    [DllImport("wtsapi32.dll", ExactSpelling=true)]
    static extern bool WTSEnumerateProcessesW(IntPtr server, int reserved, int version, out IntPtr entries, out int count);
    [DllImport("wtsapi32.dll")]
    static extern void WTSFreeMemory(IntPtr entries);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern UIntPtr VirtualQueryEx(IntPtr process, IntPtr address, out Page page, UIntPtr size);
    [DllImport("kernel32.dll")]
    static extern void GetSystemInfo(out SystemInfo info);
    [StructLayout(LayoutKind.Explicit, Size=48)]
    struct SystemInfo { [FieldOffset(16)] public IntPtr Maximum; }
    [DllImport("api-ms-win-core-memory-l1-1-4.dll", SetLastError=true)]
    static extern bool QueryVirtualMemoryInformation(IntPtr process, IntPtr address, int kind, out Region region, UIntPtr size, out UIntPtr returned);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, ExactSpelling=true)]
    static extern int K32GetMappedFileNameW(IntPtr process, IntPtr address, System.Text.StringBuilder name, int capacity);
    [StructLayout(LayoutKind.Sequential)]
    struct Page {
        public IntPtr Address, Allocation;
        public uint Protection;
        public UIntPtr Size;
        public uint State, Access, Type;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct Region {
        public IntPtr Allocation;
        public uint Protection, Flags;
        public UIntPtr Size, Commit;
    }
    public static uint[] Owners(string user) {
        IntPtr entries;
        int count;
        if (IntPtr.Size != 8 || !WTSEnumerateProcessesW(IntPtr.Zero, 0, 1, out entries, out count)) throw new InvalidOperationException();
        try {
            var owners = new System.Collections.Generic.List<uint>();
            for (int i = 0; i < count; i++) {
                IntPtr entry = IntPtr.Add(entries, checked(i * 24));
                uint id = unchecked((uint)Marshal.ReadInt32(entry, 4));
                if (id <= 4) continue;
                IntPtr sid = Marshal.ReadIntPtr(entry, 16);
                Stage = 46;
                if (sid == IntPtr.Zero) throw new InvalidOperationException();
                if (new System.Security.Principal.SecurityIdentifier(sid).Value == user) owners.Add(id);
            }
            return owners.ToArray();
        } finally {
            WTSFreeMemory(entries);
        }
    }
    static bool FileView(IntPtr handle, Page page, string root, System.Text.StringBuilder name) {
        Region region;
        UIntPtr returned;
        UIntPtr size = new UIntPtr(32);
        Stage = 47;
        if (!QueryVirtualMemoryInformation(handle, page.Address, 0, out region, size, out returned) ||
            returned != size || region.Allocation != page.Allocation) throw new InvalidOperationException();
        if ((region.Flags & 6) == 0) {
            if ((region.Flags & 8) == 0 || page.Type != 0x40000) throw new InvalidOperationException();
            return false;
        }
        Stage = 48;
        int length = K32GetMappedFileNameW(handle, page.Address, name, name.Capacity);
        if (length <= 0 || length >= name.Capacity || length != name.Length) throw new InvalidOperationException();
        return name.ToString().StartsWith(root, StringComparison.OrdinalIgnoreCase);
    }
    static bool Scan(IntPtr handle, string root) {
        var name = new System.Text.StringBuilder(32768);
        SystemInfo info;
        GetSystemInfo(out info);
        long maximum = info.Maximum.ToInt64();
        if (maximum < 0x7fff0000) throw new InvalidOperationException();
        IntPtr previous = new IntPtr(-1);
        long address = 0;
        UIntPtr size = new UIntPtr(48);
        while (address <= maximum) {
            Page page;
            Stage = 49;
            UIntPtr read = VirtualQueryEx(handle, new IntPtr(address), out page, size);
            if (read != size || page.Address.ToInt64() != address || page.Size == UIntPtr.Zero) throw new InvalidOperationException();
            if (page.Type == 0x40000 || page.Type == 0x1000000) {
                if (page.Allocation != previous && FileView(handle, page, root, name)) return true;
                previous = page.Allocation;
            } else if (page.State != 0x10000 && page.Type != 0x20000) throw new InvalidOperationException();
            address = checked(address + (long)page.Size.ToUInt64());
        }
        return false;
    }
    static InvalidOperationException Refusal(int stage) {
        Stage = stage;
        return new InvalidOperationException();
    }
    static int IdentityStage(int first) {
        if (Failure.StartsWith("GetProcessId:", StringComparison.Ordinal)) return first;
        if (Failure.StartsWith("GetProcessTimes:", StringComparison.Ordinal)) return first + 1;
        if (Failure.StartsWith("ProcessIdentity:", StringComparison.Ordinal)) return first + 2;
        if (Failure.StartsWith("GetExitCodeProcess:", StringComparison.Ordinal)) return first + 3;
        return 50;
    }
    public static bool Mapped(uint id, long expected, string root) {
        Stage = 50;
        Protected = null;
        IntPtr handle = OpenProcess(0x400, false, id);
        if (handle == IntPtr.Zero) {
            int error = Marshal.GetLastWin32Error();
            IntPtr limited = OpenProcess(0x1000, false, id);
            if (limited == IntPtr.Zero) throw Refusal(62);
            try {
                long created, after;
                if (!SameProcess(limited, id, expected, out created)) {
                    if (Exited) return false;
                    throw Refusal(IdentityStage(63));
                }
                uint level;
                if (error != 5) throw Refusal(67);
                if (!GetProcessInformation(limited, 7, out level, 4)) throw Refusal(68);
                if (level > 4 && level != 8) throw Refusal(69);
                if (!SameProcess(limited, id, expected, out after)) throw Refusal(Exited ? 74 : IdentityStage(70));
                if (created != after) throw Refusal(75);
                Protected = "|" + id + ":" + created + ":" + level;
                return false;
            } finally {
                if (!CloseHandle(limited)) { Stage = 53; throw new InvalidOperationException(); }
            }
        }
        try {
            Stage = 51;
            long start, end;
            if (!SameProcess(handle, id, expected, out start)) {
                if (Exited) return false;
                throw new InvalidOperationException();
            }
            bool mapped = Scan(handle, root);
            Stage = 52;
            if ((!SameProcess(handle, id, expected, out end) && !Exited) || start != end) throw new InvalidOperationException();
            return mapped;
        } finally {
            if (!CloseHandle(handle)) { Stage = 53; throw new InvalidOperationException(); }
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
$starts = @{}
$stage = 16
foreach ($p in (Get-CimInstance Win32_Process -Property ProcessId,CommandLine,Name,SessionId,CreationDate)) {
  if (!$p.Name) { exit 17 }
  if ($null -eq $p.ProcessId -or $null -eq $p.SessionId) { exit 18 }
  if ($p.ProcessId -eq $PID) { $seen = $true }
  $created = if ($p.CreationDate) { $p.CreationDate.ToFileTimeUtc() } else { 0 }
  if ($created -or !$starts.ContainsKey([uint32]$p.ProcessId)) { $starts[[uint32]$p.ProcessId] = $created }
  $command = $p.CommandLine
  if ([string]::IsNullOrWhiteSpace($command) -and $p.ProcessId -gt 4) {
    $stage = 36
    if (!("CommandReader" -as [type])) { Initialize-CommandReader }
    $command = [CommandReader]::Read($p.ProcessId, $created)
    $failure = [CommandReader]::Failure
    if ($failure -like "CloseHandle:*") { exit 37 }
    if ($failure -match "^(ProcessIdentity|GetProcessId|GetProcessTimes|GetExitCodeProcess):") { exit 38 }
    if ([CommandReader]::Exited) { continue }
  }
  if ([string]::IsNullOrWhiteSpace($command) -and $p.ProcessId -gt 4 -and $p.SessionId -eq $session) {
    $refusal = 0
    try {
      $owner = Invoke-CimMethod -InputObject $p -MethodName GetOwnerSid
      if ($owner.ReturnValue -ne 0) { $refusal = 21 }
      elseif ([string]::IsNullOrWhiteSpace($owner.Sid)) { $refusal = 22 }
      elseif ($owner.Sid -eq $user) { $refusal = 23 }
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
$stage = 41
if (!("CommandReader" -as [type])) { Initialize-CommandReader }
try { $owners = [CommandReader]::Owners($user) } catch { exit ([CommandReader]::Stage) }
if ($owners -notcontains $PID -or $owners -notcontains $relayPid) { exit 42 }
$stage = 43
$prefix = $volume + $root.Substring(2) + '\'
$levels = ""
foreach ($id in ($owners | Sort-Object)) {
  if (!$starts.ContainsKey($id)) { exit 60 }
  if ($starts[$id] -eq 0) { exit 61 }
  if (!$starts[$id]) { exit 44 }
  try { $mapped = [CommandReader]::Mapped($id, $starts[$id], $prefix) } catch { exit ([CommandReader]::Stage) }
  if ($mapped) { exit 45 }
  $levels += [CommandReader]::Protected
}
$stage = 29
[Console]::Write("clear" + $levels)
`;
