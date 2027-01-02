import { channel } from "node:diagnostics_channel";
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { OfflineMaintenanceOperation } from "../admission/lifetime-lock.js";
import type { RuntimeAdmission } from "../admission/admission.js";
import { hasUnprovedSourceClosure, retainAuthoritySourceClosure, retainUnprovedSourceOwners } from "../source-closure.js";
import { loadCustodyNative } from "../windows-backup-handles.js";
import { type QueryOutcome, windowsCommandState } from "./process-closure.js";

type Native = ReturnType<typeof loadCustodyNative>;
type Reason = "busy" | "changed" | "command" | "protected-process" | "unproved";

type InventoryStep = "entry" | "streams" | "exclusive";
type Stage = `inventory ${InventoryStep} ${"retirement" | "other"}` | `protected-process ${string}` | "inventory" | "process-query" | `process-query ${QueryOutcome}` | "protected-set-drift" | "restart-manager";
const stages = new WeakMap<Error, Stage>();

export function custodyFailureStage(error: Error) {
  return stages.get(error);
}

class CustodyError extends Error {
  constructor(reason: Reason) {
    super(`windows-root-${reason}`);
  }
}

export class LinkedCustodyFileError extends CustodyError {
  constructor(readonly path: string) {
    super("unproved");
    stages.set(this, "inventory");
  }
}

function atStage<T>(stage: Stage | (() => Stage), observe: () => T): T {
  try {
    return observe();
  } catch (error) {
    if (hasUnprovedSourceClosure(error)) throw error;
    const refusal = error instanceof CustodyError ? error : new CustodyError("unproved");
    if (!stages.has(refusal)) stages.set(refusal, typeof stage === "function" ? stage() : stage);
    throw refusal;
  }
}

function requireProof(value: unknown): asserts value {
  if (!value) throw new CustodyError("unproved");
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
      return targets.slice(0, end);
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

function probeEntry(native: Native, path: string, directoryOnly: boolean) {
  const stat = lstatSync(path, { bigint: true });
  requireProof(stat.isDirectory() || stat.isFile() && !directoryOnly);
  if (stat.isFile() && stat.nlink !== 1n) throw new LinkedCustodyFileError(path);
  const shared = native.custodyProbe(path, false);
  requireProof(shared && shared.device === stat.dev && shared.inode === stat.ino && shared.directory === stat.isDirectory());
  return shared;
}

function inventory(native: Native, root: string, checks: ReturnType<typeof rootChecks>) {
  const entries = new Map<string, string>();
  const identities = new Set<string>();
  const files: string[] = [];
  let busy = false;
  function visit(path: string, ancestor: boolean): void {
    const member = path.endsWith(".manifest.json.retiring") ? "retirement" : "other";
    const shared = atStage(`inventory entry ${member}`, () => probeEntry(native, path, ancestor || path === root));
    const identity = `${String(shared.device)}/${String(shared.inode)}`;
    requireProof(!identities.has(identity));
    identities.add(identity);
    entries.set(path, identity);
    if (ancestor) return;
    atStage(`inventory streams ${member}`, () => checks.streams(path, shared.directory));
    const probe = atStage(`inventory exclusive ${member}`, () => native.custodyProbe(path, true));
    if (!probe) busy = true;
    else if (probe.device !== shared.device || probe.inode !== shared.inode || probe.directory !== shared.directory) throw new CustodyError("changed");
    if (!shared.directory) files.push(path);
    else for (const name of readdirSync(path).sort()) visit(join(path, name), false);
  }
  const volume = checks.drive(root);
  requireProof(resolve(root) === root && realpathSync.native(root) === root);
  const parents: string[] = [];
  for (let path = dirname(root); ; path = dirname(path)) {
    parents.push(path);
    if (dirname(path) === path) break;
  }
  for (const parent of parents.reverse()) visit(parent, true);
  visit(root, false);
  return { entries, files, busy, volume };
}

function pinEntries(native: Native, entries: Map<string, string>, pins: DisposableStack) {
  for (const [path, id] of entries) {
    if (native.pinIdentity(path, pins) !== id) throw new CustodyError("changed");
  }
}

const PROTECTION_LEVEL_ANTIMALWARE_LIGHT = "3";

function blockingProtectedProcesses(evidence: string) {
  return evidence.split("|").filter(record => record.split(":")[2] !== PROTECTION_LEVEL_ANTIMALWARE_LIGHT).join("|");
}

function protectedRefusal(evidence: string) {
  const error = new CustodyError("protected-process");
  const processes = evidence.split("|").slice(1).map(record => {
    const [, , level, image] = record.split(":");
    return `${image} level=${level}`;
  });
  stages.set(error, `protected-process ${processes.join(", ")}`);
  channel("relay.windows.process-query").publish("protected-process");
  return error;
}

function census(root: string) {
  const native = loadCustodyNative();
  const hasUsers = atStage("restart-manager", () => restartManager(native));
  const checks = atStage("inventory", () => rootChecks(native));
  let baseline: Map<string, string> | undefined;
  let protectedProcesses: string | undefined;
  const clearProcesses = (volume: string) => {
    let stage: Stage = "process-query spawn";
    const state = atStage(() => stage, () => {
      const result = windowsCommandState(root, volume, outcome => { stage = `process-query ${outcome}`; });
      if (result === "command") stage = "process-query";
      if (result === "command" || result === "unproved") throw new CustodyError(result);
      return result;
    });
    if (state === "mapped" || state === "retry") return false;
    const blocking = blockingProtectedProcesses(state.protected);
    protectedProcesses ??= blocking;
    atStage("protected-set-drift", () => requireProof(protectedProcesses === blocking));
    return true;
  };
  return (pins?: DisposableStack) => {
    let clear = false;
    for (let attempt = 0; attempt < 5; attempt++) {
      const { entries, files, busy, volume } = atStage("inventory", () => inventory(native, root, checks));
      baseline ??= entries;
      if (baseline.size !== entries.size) throw new CustodyError("changed");
      for (const [path, id] of entries) if (baseline.get(path) !== id) throw new CustodyError("changed");
      const available = clearProcesses(volume) && !busy && !atStage("restart-manager", () => hasUsers(files));
      if (clear && available) {
        requireProof(protectedProcesses !== undefined);
        if (protectedProcesses !== "clear") throw protectedRefusal(protectedProcesses);
        if (pins) pinEntries(native, entries, pins);
        return;
      }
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

export function windowsClosureCensus(admission: RuntimeAdmission, operation: OfflineMaintenanceOperation, roots: readonly string[]) {
  const observers = guarded(admission, () => {
    admission.machine.assertOfflineMaintenance(operation);
    const context = admission.readInstallationContext();
    requireProof(context && roots.length && roots.every(root => root.startsWith(context.workspace + "\\")));
    return roots.map(root => census(root));
  });
  return (pins?: DisposableStack) => guarded(admission, () => {
    admission.machine.assertOfflineMaintenance(operation);
    for (const observe of observers) observe(pins);
    admission.machine.assertOfflineMaintenance(operation);
  });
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
  const check = windowsClosureCensus(admission, operation, [root]);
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
