import { commandReader } from "./windows-command-reader.js";

const processScript = String.raw`
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
$stage = 10
trap { exit $stage }
$stage = 55
if ($hosted) { [Console]::WriteLine("compiling") }
Add-Type -TypeDefinition @'
${commandReader}
'@
if ($hosted) { [Console]::WriteLine("compiled") }
$stage = 10
function Invoke-Census($root, $volume) {
trap { exit $stage }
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
$starts = [System.Collections.Generic.Dictionary[uint32,long]]::new()
$stage = 16
foreach ($p in (Get-CimInstance Win32_Process -Property ProcessId,CommandLine,Name,SessionId,CreationDate)) {
  if (!$p.Name) { exit 17 }
  if ($null -eq $p.ProcessId -or $null -eq $p.SessionId) { exit 18 }
  if ($p.ProcessId -eq $PID) { $seen = $true }
  $created = if ($p.CreationDate) { $p.CreationDate.ToFileTimeUtc() } else { [long]0 }
  if ($created -or !$starts.ContainsKey([uint32]$p.ProcessId)) { $starts[[uint32]$p.ProcessId] = $created }
  $command = $p.CommandLine
  if ([string]::IsNullOrWhiteSpace($command) -and $p.ProcessId -gt 4) {
    $stage = 36
    $command = [CommandReader]::Read($p.ProcessId, $created)
    $failure = [CommandReader]::Failure
    if ($failure -like "CloseHandle:*") { exit 37 }
    if ($failure -eq "ProcessExiting:258") { return "retry:56" }
    if ($failure -match "^(ProcessIdentity|GetProcessId|GetProcessTimes|GetExitCodeProcess|WaitForSingleObject):") { exit 38 }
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
try { $owners = [CommandReader]::Owners($user) } catch { exit ([CommandReader]::Stage) }
if ($owners -notcontains $PID -or $owners -notcontains $relayPid) { exit 42 }
$stage = 43
$prefix = $volume + $root.Substring(2) + '\'
try { $mapped = [CommandReader]::Mapped($owners, $starts, $prefix) } catch {
  if ([CommandReader]::Stage -in 50,51,52 -and [CommandReader]::Failure -eq "ProcessExiting:258") { return "retry:56" }
  if ([CommandReader]::Stage -eq 60) { return "retry:60" }
  if ([CommandReader]::Stage -eq 62 -and [CommandReader]::Vanished) { return "retry:62" }
  exit ([CommandReader]::Stage)
}
if ($mapped) { return "mapped" }
$stage = 29
return ("clear" + [CommandReader]::Protected)
}
`;

export const singleQuery = processScript + String.raw`
$root = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd()))
$result = Invoke-Census $root $volume
if ($result -eq "mapped") { exit 45 }
[Console]::Write($result)
`;

export const queryLoop = '$hosted = $true\n[Console]::WriteLine("powershell")\n' + processScript + String.raw`
while ($null -ne ($request = [Console]::ReadLine())) {
  $parts = $request.Split(":")
  if ($parts.Count -ne 3) { exit 10 }
  $root = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($parts[1]))
  $volume = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($parts[2]))
  $result = Invoke-Census $root $volume
  [Console]::WriteLine($parts[0] + ":" + $result)
}
`;
