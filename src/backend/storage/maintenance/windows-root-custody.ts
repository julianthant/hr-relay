import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { RuntimeAdmission } from "../admission/admission.js";
import { hasUnprovedSourceClosure, retainAuthoritySourceClosure } from "../source-closure.js";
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
$root = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd()))
if (!$root) { exit 2 }
$seen = $false
foreach ($p in (Get-CimInstance Win32_Process -Property ProcessId,CommandLine,Name,SessionId)) {
  if ($p.ProcessId -eq $PID) { $seen = $true }
  if (!$p.Name) { exit 2 }
  if (!$p.CommandLine -and $p.ProcessId -gt 4 -and $p.SessionId -eq [Diagnostics.Process]::GetCurrentProcess().SessionId) {
    $owner = Invoke-CimMethod -InputObject $p -MethodName GetOwnerSid
    if ($owner.ReturnValue -eq 0 -and (!$owner.Sid -or $owner.Sid -eq [Security.Principal.WindowsIdentity]::GetCurrent().User.Value)) { exit 2 }
    if ($owner.ReturnValue -notin 0,2,3) { exit 2 }
  }
  if ($p.CommandLine -and $p.CommandLine.Replace('/', '\').IndexOf($root, [StringComparison]::OrdinalIgnoreCase) -ge 0) { exit 1 }
}
if (!$seen) { exit 2 }
[Console]::Write("clear")
`;

function checkCommands(root: string): void {
  const result = profileProcessQuery.spawnSync("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", processScript], {
      input: Buffer.from(root).toString("base64"), encoding: "utf8", timeout: 10_000, windowsHide: true,
    });
  requireProof(result.error === undefined && result.signal === null && result.stderr === "");
  if (result.status === 1 && result.stdout === "") throw new CustodyError("command");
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

function inventory(native: Native, root: string) {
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
    const probe = native.custodyProbe(path, true);
    if (!probe) busy = true;
    else if (probe.device !== shared.device || probe.inode !== shared.inode || probe.directory !== shared.directory) throw new CustodyError("changed");
    if (!shared.directory) files.push(path);
    else for (const name of readdirSync(path).sort()) visit(join(path, name), false);
  }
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
  let baseline: Map<string, string> | undefined;
  return () => {
    let clear = false;
    for (let attempt = 0; attempt < 5; attempt++) {
      const { entries, files, busy } = inventory(native, root);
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
    if (hasUnprovedSourceClosure(error)) admission.retainSourceClosure(error);
    throw error instanceof CustodyError ? error : new CustodyError("unproved");
  }
}

export function withWindowsRootCustody(admission: RuntimeAdmission, root: string, step: (check: () => void) => undefined): void {
  using resources = new DisposableStack();
  const operation = guarded(admission, () => admission.machine.beginOfflineMaintenance());
  resources.defer(() => guarded(admission, () => operation.release()));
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
  check();
  resources.defer(check);
  step(check);
}
