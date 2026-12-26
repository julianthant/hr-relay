import type { ChildProcess } from "node:child_process";
import { Writable } from "node:stream";
import { createRequire } from "node:module";
import { windowsJobObject } from "../app/host/windows-job-object.js";
import { isNativeKoffi } from "../app/host/native-koffi.js";

function bindings() {
  const native: unknown = createRequire(import.meta.url)("koffi");
  if (process.platform !== "win32" || !["x64", "arm64"].includes(process.arch) || !isNativeKoffi(native)) {
    throw new Error("worker-job-native-unavailable");
  }
  const kernel = native.load("kernel32.dll");
  return {
    ...windowsJobObject(kernel),
    query: kernel.func("int __stdcall QueryInformationJobObject(void *, int, void *, uint32, void *)"),
    open: kernel.func("void * __stdcall OpenProcess(uint32, int, uint32)"),
    close: kernel.func("int __stdcall CloseHandle(void *)"),
  };
}

type Kernel = ReturnType<typeof bindings>;
let api: Kernel | undefined;

function retryClose(close: () => unknown, failures: unknown[]) {
  try {
    close();
  } catch (first) {
    failures.push(first);
    try {
      close();
    } catch (second) {
      failures.push(second);
    }
  }
}

function unwind(error: unknown, close: () => unknown): never {
  const failures = [error];
  retryClose(close, failures);
  if (failures.length > 1) throw new AggregateError(failures, "worker-job-start-cleanup-failed");
  throw error;
}

function withProcess(kernel: Kernel, pid: number, use: (handle: unknown) => void) {
  const terminateSetQuotaAndQuery = 0x0001 | 0x0100 | 0x1000;
  const handle: unknown = kernel.open(terminateSetQuotaAndQuery, 0, pid);
  if (handle === null) throw new Error("job-child-open-failed");
  const failures: unknown[] = [];
  try {
    use(handle);
  } catch (error) {
    failures.push(error);
  }
  retryClose(() => {
    if (kernel.close(handle) === 0) throw new Error("job-child-release-failed");
  }, failures);
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, "job-child-cleanup-failed");
}

export function createWindowsJob() {
  const kernel = api ??= bindings();
  const handle = kernel.create();
  let closed = false;
  function close() {
    if (closed) return false;
    if (kernel.close(handle) === 0) throw new Error("worker-job-close-failed");
    closed = true;
    return true;
  }
  try {
    kernel.limit(handle);
  } catch (error) {
    unwind(error, close);
  }
  function assign(pid: number) {
    withProcess(kernel, pid, child => kernel.assign(handle, child));
  }
  function activeProcesses() {
    const basicAccounting = Buffer.alloc(48);
    if (kernel.query(handle, 1, basicAccounting, basicAccounting.length, null) === 0) return undefined;
    return basicAccounting.readUInt32LE(40);
  }
  return { assign, activeProcesses, close, closed: () => closed };
}

function openGate(child: ChildProcess, kind: "worker" | "browser") {
  const gate = child.stdio.at(kind === "worker" ? 4 : 5);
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
  let forced = false;
  function closeJob() {
    if (job.closed()) return false;
    try {
      const closed = job.close();
      if (closed) failure = undefined;
      return closed;
    } catch (error) {
      failure = { error };
      return failure;
    }
  }
  function kill() {
    if (job.closed()) return false;
    const active = job.activeProcesses();
    if (closeJob() !== true) return false;
    forced = active !== 0;
    return true;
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
    if (child.pid === undefined) {
      child.once("error", error => {
        const failures: unknown[] = [];
        retryClose(job.close, failures);
        if (failures.length) error.cause = new AggregateError(failures, "worker-job-start-cleanup-failed", { cause: error.cause });
      });
    } else {
      child.once("exit", closeJob);
      job.assign(child.pid);
      openGate(child, kind);
    }
    return { child, kill, reconcileExit, closed: job.closed, wasForced: () => forced, killFailure: () => failure?.error };
  } catch (error) {
    return failedStart(error, job, child, kind);
  }
}

function failedStart(error: unknown, job: ReturnType<typeof createWindowsJob>, child: ChildProcess | undefined, kind: "worker" | "browser"): never {
  const failures = [error];
  try {
    if (child?.pid !== undefined) {
      child.stdio.at(kind === "worker" ? 4 : 5)?.destroy();
      if (!child.kill("SIGKILL")) failures.push(new Error("job-child-stop-unproved"));
    }
  } catch (stop) {
    failures.push(stop);
  }
  retryClose(job.close, failures);
  if (kind === "browser" && child?.pid !== undefined) throw new WindowsBrowserContainmentError(failures);
  if (failures.length > 1) throw new AggregateError(failures, "worker-job-start-cleanup-failed");
  throw error;
}
