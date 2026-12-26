import type { ChildProcess } from "node:child_process";
import { Writable } from "node:stream";
import { createRequire } from "node:module";
import { isNativeKoffi } from "../native-koffi.js";

function bindings() {
  const native: unknown = createRequire(import.meta.url)("koffi");
  if (process.platform !== "win32" || !["x64", "arm64"].includes(process.arch) || !isNativeKoffi(native)) {
    throw new Error("worker-job-native-unavailable");
  }
  const kernel = native.load("kernel32.dll");
  return {
    create: kernel.func("void * __stdcall CreateJobObjectW(void *, str16)"),
    configure: kernel.func("int __stdcall SetInformationJobObject(void *, int, void *, uint32)"),
    open: kernel.func("void * __stdcall OpenProcess(uint32, int, uint32)"),
    assign: kernel.func("int __stdcall AssignProcessToJobObject(void *, void *)"),
    contains: kernel.func("int __stdcall IsProcessInJob(void *, void *, void *)"),
    times: kernel.func("int __stdcall GetProcessTimes(void *, void *, void *, void *, void *)"),
    processes: native.load("ntdll.dll").func("int __stdcall NtQuerySystemInformation(uint32, void *, uint32, void *)"),
    close: kernel.func("int __stdcall CloseHandle(void *)"),
  };
}

type Kernel = ReturnType<typeof bindings>;
let api: Kernel | undefined;
type ProcessIdentity = { pid: number; parent: number; started: bigint };

function snapshot(kernel: Kernel) {
  const length = Buffer.alloc(4);
  for (let size = 1024 * 1024; size <= 64 * 1024 * 1024; size *= 2) {
    const buffer = Buffer.alloc(size);
    const result: unknown = kernel.processes(5, buffer, size, length);
    const statusInfoLengthMismatch = -1073741820;
    if (result === statusInfoLengthMismatch) continue;
    if (result !== 0) throw new Error("browser-job-snapshot-failed");
    const rows: ProcessIdentity[] = [];
    for (let offset = 0; offset + 96 <= length.readUInt32LE(); ) {
      rows.push({ pid: buffer.readUInt32LE(offset + 80), parent: buffer.readUInt32LE(offset + 88), started: buffer.readBigUInt64LE(offset + 32) });
      const next = buffer.readUInt32LE(offset);
      if (next === 0) return rows;
      if (next < 96) break;
      offset += next;
    }
    throw new Error("browser-job-snapshot-invalid");
  }
  throw new Error("browser-job-snapshot-too-large");
}

function withProcess(kernel: Kernel, pid: number, use: (handle: unknown) => void) {
  const terminateSetQuotaAndQuery = 0x0001 | 0x0100 | 0x1000;
  const handle: unknown = kernel.open(terminateSetQuotaAndQuery, 0, pid);
  if (handle === null) throw new Error("job-child-open-failed");
  try {
    use(handle);
  } finally {
    if (kernel.close(handle) === 0) throw new Error("job-child-release-failed");
  }
}

function member(kernel: Kernel, job: unknown, handle: unknown) {
  const inside = Buffer.alloc(4);
  if (kernel.contains(handle, job, inside) === 0) throw new Error("job-membership-unproved");
  return inside.readUInt32LE() !== 0;
}

function startedAt(kernel: Kernel, handle: unknown) {
  const started = Buffer.alloc(8), unused = Buffer.alloc(8);
  if (kernel.times(handle, started, unused, unused, unused) === 0) throw new Error("browser-job-start-time-unproved");
  return started.readBigUInt64LE();
}

function checkBrowserTree(kernel: Kernel, job: unknown, pid: number, handle: unknown) {
  const rows = snapshot(kernel);
  const root = rows.find(row => row.pid === pid);
  if (!root || root.started === 0n || root.started !== startedAt(kernel, handle)) throw new Error("browser-job-root-unproved");
  const tree = new Map([[pid, root]]);
  const failures: unknown[] = [];
  for (const parent of tree.values()) {
    for (const child of rows) {
      if (child.parent !== parent.pid || tree.has(child.pid) || child.started < parent.started) continue;
      tree.set(child.pid, child);
      try {
        checkDescendant(kernel, job, child);
      } catch (error) {
        failures.push(error);
      }
    }
  }
  if (failures.length) throw new AggregateError(failures, "browser-job-descendant-uncontained");
}

function checkDescendant(kernel: Kernel, job: unknown, child: ProcessIdentity) {
  withProcess(kernel, child.pid, handle => {
    if (startedAt(kernel, handle) !== child.started) {
      throw new Error("browser-job-descendant-identity-unproved");
    }
    if (member(kernel, job, handle)) return;
    if (kernel.assign(job, handle) === 0) throw new Error("browser-job-descendant-cleanup-failed");
    throw new Error("browser-job-descendant-escaped");
  });
}

export function createWindowsJob() {
  const kernel = api ??= bindings();
  const handle: unknown = kernel.create(null, null);
  if (handle === null) throw new Error("worker-job-create-failed");
  let closed = false;
  function close() {
    if (closed) return false;
    if (kernel.close(handle) === 0) throw new Error("worker-job-close-failed");
    closed = true;
    return true;
  }
  try {
    const extendedLimitInformation = Buffer.alloc(144);
    const killOnJobClose = 0x2000;
    extendedLimitInformation.writeUInt32LE(killOnJobClose, 16);
    if (kernel.configure(handle, 9, extendedLimitInformation, extendedLimitInformation.length) === 0) throw new Error("worker-job-limit-failed");
  } catch (error) {
    close();
    throw error;
  }
  function assign(pid: number, browser: boolean) {
    withProcess(kernel, pid, child => {
      if (kernel.assign(handle, child) === 0 || !member(kernel, handle, child)) throw new Error("job-child-assignment-failed");
      if (browser) checkBrowserTree(kernel, handle, pid, child);
    });
  }
  return { assign, close, closed: () => closed };
}

function openWorkerGate(child: ChildProcess) {
  const gate = child.stdio[4];
  if (!(gate instanceof Writable)) throw new Error("worker-job-gate-missing");
  gate.on("error", error => {
    if (child.exitCode === null && child.signalCode === null) child.emit("error", error);
  });
  gate.end(Buffer.of(1));
}

export class WindowsBrowserContainmentError extends AggregateError {
  constructor(errors: unknown[]) {
    super(errors, "browser-job-containment-failed");
    this.name = "WindowsBrowserContainmentError";
  }
}

export function spawnInWindowsJob<Child extends ChildProcess>(job: ReturnType<typeof createWindowsJob>, spawn: () => Child, kind: "worker" | "browser") {
  let failure: { error: unknown } | undefined;
  function kill() {
    try {
      const closed = job.close();
      if (closed) failure = undefined;
      return closed;
    } catch (error) {
      failure = { error };
      return false;
    }
  }
  function reconcileExit() {
    if (failure) {
      const { error } = failure;
      failure = undefined;
      throw error;
    }
    if (!job.closed()) job.close();
  }
  let child: Child | undefined;
  try {
    child = spawn();
    if (child.pid === undefined) job.close();
    else {
      job.assign(child.pid, kind === "browser");
      child.once("exit", kill);
      if (kind === "worker") openWorkerGate(child);
    }
    return { child, kill, reconcileExit, closed: job.closed };
  } catch (error) {
    const failures = [error];
    try {
      if (child?.pid !== undefined && !child.kill("SIGKILL")) failures.push(new Error("job-child-stop-unproved"));
    } catch (stop) {
      failures.push(stop);
    }
    try {
      job.close();
    } catch (close) {
      failures.push(close);
    }
    if (kind === "browser" && child?.pid !== undefined) throw new WindowsBrowserContainmentError(failures);
    if (failures.length > 1) throw new AggregateError(failures, "worker-job-start-cleanup-failed");
    throw error;
  }
}
