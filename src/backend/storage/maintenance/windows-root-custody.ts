import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { RuntimeAdmission } from "../admission/admission.js";
import { hasUnprovedSourceClosure, retainAuthoritySourceClosure, retainUnprovedSourceOwners } from "../source-closure.js";
import { loadNative } from "../windows-native-path.js";
import { profileProcessQuery } from "./process-closure.js";

type Native = ReturnType<typeof loadNative>;
type Reason = "busy" | "changed" | "command" | "unproved";

class CustodyError extends Error {
  constructor(reason: Reason) {
    super(`windows-root-${reason}`);
  }
}

function requireProof(value: unknown): asserts value {
  if (!value) throw new CustodyError("unproved");
}

const processScript = String.raw`
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
$stage = 10
trap { exit $stage }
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
foreach ($p in (Get-CimInstance Win32_Process -Property ProcessId,CommandLine,Name,SessionId)) {
  if (!$p.Name) { exit 17 }
  if ($null -eq $p.ProcessId -or $null -eq $p.SessionId) { exit 18 }
  if ($p.ProcessId -eq $PID) { $seen = $true }
  if (!$p.CommandLine -and $p.ProcessId -gt 4 -and $p.SessionId -eq $session) {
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
  if ($p.CommandLine -and $p.CommandLine.Replace('/', '\').IndexOf($root, [StringComparison]::OrdinalIgnoreCase) -ge 0) { exit 27 }
}
if (!$seen) { exit 28 }
$stage = 29
[Console]::Write("clear")
`;

function checkCommands(root: string): void {
  const result = profileProcessQuery.spawnSync("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", processScript], {
      input: Buffer.from(root).toString("base64"), encoding: "utf8", timeout: 10_000, windowsHide: true,
    });
  requireProof(result.error === undefined && result.signal === null && result.stderr === "");
  if (result.status === 27 && result.stdout === "") throw new CustodyError("command");
  requireProof(result.status === 0 && result.stdout === "clear");
}

function restartManager(native: Native) {
  const library = native.koffi.load("C:\\Windows\\System32\\rstrtmgr.dll");
  const start = library.func("uint32 __stdcall RmStartSession(_Out_ uint32 *, uint32, void *)");
  const register = library.func("uint32 __stdcall RmRegisterResources(uint32, uint32, str16 *, uint32, void *, uint32, void *)");
  const list = library.func("uint32 __stdcall RmGetList(uint32, _Out_ uint32 *, _Inout_ uint32 *, void *, _Out_ uint32 *)");
  const end = library.func("uint32 __stdcall RmEndSession(uint32)");
  return (files: string[]) => {
    if (files.length === 0) return false;
    const session = [0];
    requireProof(start(session, 0, Buffer.alloc(66)) === 0);
    using resources = new DisposableStack();
    resources.defer(() => {
      if (end(session[0]) !== 0) {
        throw retainAuthoritySourceClosure([new CustodyError("unproved")], { nativeResource: { session, library } });
      }
    });
    requireProof(register(session[0], files.length, files, 0, null, 0, null) === 0);
    const needed = [0];
    const count = [0];
    const reboot = [0];
    const status: unknown = list(session[0], needed, count, null, reboot);
    if (status === 234 && needed[0] > 0) return true;
    requireProof(status === 0 && needed[0] === 0 && count[0] === 0 && reboot[0] === 0);
    return false;
  };
}

function rootChecks({ kernel }: Native) {
  const query = kernel.func("uint32 __stdcall QueryDosDeviceW(str16, void *, uint32)");
  const first = kernel.func("void * __stdcall FindFirstStreamW(str16, int, void *, uint32)");
  const next = kernel.func("int __stdcall FindNextStreamW(void *, void *)");
  const close = kernel.func("int __stdcall FindClose(void *)");
  const lastError = kernel.func("uint32 __stdcall GetLastError()");
  return {
    drive(root: string) {
      requireProof(/^[a-z]:\\/iu.test(root));
      const device = Buffer.alloc(2048);
      const length: unknown = query(root.slice(0, 2), device, device.length / 2);
      requireProof(typeof length === "number" && length > 0 && length <= device.length / 2);
      const targets = device.toString("utf16le", 0, length * 2);
      const end = targets.indexOf("\0");
      requireProof(end > 0 && /^\\Device\\HarddiskVolume[0-9]+$/iu.test(targets.slice(0, end)));
    },
    streams(path: string, directory: boolean) {
      const data = Buffer.alloc(600);
      const search: unknown = first(path, 0, data, 0);
      if (search === -1n || search === 0xffffffffffffffffn) {
        requireProof(lastError() === 38 && directory);
        return;
      }
      requireProof(typeof search === "bigint" && search !== 0n);
      using resources = new DisposableStack();
      resources.defer(() => {
        if (close(search) === 0) {
          throw retainAuthoritySourceClosure([new CustodyError("unproved")], { nativeResource: { search, kernel } });
        }
      });
      const unnamed = !directory && data.toString("utf16le", 8, 24) === "::$DATA\0";
      const complete = unnamed && next(search, data) === 0 && lastError() === 38;
      resources.dispose();
      requireProof(complete);
    },
  };
}

function inventory(native: Native, root: string, checks: ReturnType<typeof rootChecks>) {
  const entries = new Map<string, string>();
  const identities = new Set<string>();
  const files: string[] = [];
  let busy = false;
  function visit(path: string, ancestor: boolean): void {
    const stat = lstatSync(path, { bigint: true });
    requireProof(stat.isDirectory() || stat.isFile() && !ancestor && path !== root);
    const shared = native.custodyProbe(path, false);
    requireProof(shared && shared.device === stat.dev && shared.inode === stat.ino && shared.directory === stat.isDirectory());
    const identity = `${String(shared.device)}/${String(shared.inode)}`;
    requireProof(!identities.has(identity));
    identities.add(identity);
    entries.set(path, identity);
    if (ancestor) return;
    checks.streams(path, shared.directory);
    const probe = native.custodyProbe(path, true);
    if (!probe) busy = true;
    else if (probe.device !== shared.device || probe.inode !== shared.inode || probe.directory !== shared.directory) throw new CustodyError("changed");
    if (!shared.directory) files.push(path);
    else for (const name of readdirSync(path).sort()) visit(join(path, name), false);
  }
  checks.drive(root);
  requireProof(resolve(root) === root && realpathSync.native(root) === root);
  const parents: string[] = [];
  for (let path = dirname(root); ; path = dirname(path)) {
    parents.push(path);
    if (dirname(path) === path) break;
  }
  for (const parent of parents.reverse()) visit(parent, true);
  visit(root, false);
  return { entries, files, busy };
}

function census(root: string) {
  const native = loadNative();
  const hasUsers = restartManager(native);
  const checks = rootChecks(native);
  let baseline: Map<string, string> | undefined;
  return () => {
    let clear = false;
    for (let attempt = 0; attempt < 5; attempt++) {
      const { entries, files, busy } = inventory(native, root, checks);
      baseline ??= entries;
      if (baseline.size !== entries.size) throw new CustodyError("changed");
      for (const [path, id] of entries) if (baseline.get(path) !== id) throw new CustodyError("changed");
      checkCommands(root);
      const available = !busy && !hasUsers(files);
      if (clear && available) return;
      clear = available;
    }
    throw new CustodyError("busy");
  };
}

function guarded<T>(admission: RuntimeAdmission, observe: () => T): T {
  try {
    return observe();
  } catch (error) {
    if (hasUnprovedSourceClosure(error)) {
      admission.retainSourceClosure(error);
      throw error;
    }
    throw error instanceof CustodyError ? error : new CustodyError("unproved");
  }
}

function checkedStep(step: (check: () => void) => undefined, check: () => void): void {
  try {
    step(check);
  } catch (error) {
    try {
      check();
    } catch (final) {
      throw new AggregateError([error, final], "windows-root-unproved", { cause: final });
    }
    throw error;
  }
  check();
}

export function withWindowsRootCustody(admission: RuntimeAdmission, root: string, step: (check: () => void) => undefined): void {
  using resources = new DisposableStack();
  const operation = guarded(admission, () => admission.machine.beginOfflineMaintenance());
  let retained = false;
  resources.defer(() => {
    if (!retained) guarded(admission, () => operation.release());
  });
  const observe = guarded(admission, () => {
    const context = admission.readInstallationContext();
    requireProof(context && root.startsWith(context.workspace + "\\"));
    return census(root);
  });
  const check = () => guarded(admission, () => {
    admission.machine.assertOfflineMaintenance(operation);
    observe();
    admission.machine.assertOfflineMaintenance(operation);
  });
  try {
    check();
    checkedStep(step, check);
  } catch (error) {
    retained = hasUnprovedSourceClosure(error);
    if (retained) {
      retainUnprovedSourceOwners(error, { admission, restore: operation });
      admission.retainSourceClosure(error);
    }
    throw error;
  }
}
