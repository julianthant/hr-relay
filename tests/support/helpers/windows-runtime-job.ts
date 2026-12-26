import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import { isNativeKoffi } from "../../../src/backend/storage/windows-path-security.js";
import { captureNode } from "./owned-child.js";

function loadKernel() {
  const native: unknown = createRequire(import.meta.url)("koffi");
  if (!isNativeKoffi(native)) throw new Error("windows-runtime-job-unavailable");
  return native.load("kernel32.dll");
}

function createJob() {
  const kernel = loadKernel();
  const create = kernel.func("void * __stdcall CreateJobObjectW(void *, str16)");
  const configure = kernel.func("int __stdcall SetInformationJobObject(void *, int, void *, uint32)");
  const open = kernel.func("void * __stdcall OpenProcess(uint32, int, uint32)");
  const assign = kernel.func("int __stdcall AssignProcessToJobObject(void *, void *)");
  const terminate = kernel.func("int __stdcall TerminateJobObject(void *, uint32)");
  const query = kernel.func("int __stdcall QueryInformationJobObject(void *, int, void *, uint32, void *)");
  const close = kernel.func("int __stdcall CloseHandle(void *)");
  const job: unknown = create(null, null);
  if (job === null) throw new Error("windows-runtime-job-create");
  function release(handle: unknown) {
    if (!close(handle)) throw new Error("windows-runtime-job-release");
  }
  let failed = false;
  function stop() {
    if (!terminate(job, 1)) failed = true;
  }
  return {
    stop,
    assign(pid: number) {
      const limits = Buffer.alloc(144);
      limits.writeUInt32LE(0x2000, 16);
      if (!configure(job, 9, limits, limits.length)) throw new Error("windows-runtime-job-configure");
      const child: unknown = open(0x0101, 0, pid);
      if (child === null) throw new Error("windows-runtime-job-open");
      try {
        if (!assign(job, child)) throw new Error("windows-runtime-job-assign");
      } finally {
        release(child);
      }
    },
    async dispose() {
      try {
        stop();
        if (failed) throw new Error("windows-runtime-job-terminate");
        const accounting = Buffer.alloc(48);
        const deadline = AbortSignal.timeout(5000);
        for (;;) {
          if (!query(job, 1, accounting, accounting.length, null)) throw new Error("windows-runtime-job-query");
          if (accounting.readUInt32LE(40) === 0) return;
          await delay(10, undefined, { signal: deadline });
        }
      } finally {
        release(job);
      }
    },
  };
}

export async function captureWindowsTree(args: string[], options: {
  executable: string; cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; deadline: AbortSignal;
}) {
  options.deadline.throwIfAborted();
  const job = createJob();
  let closed: Promise<void> | undefined;
  const gate = 'const chunks = [];\nfor await (const chunk of process.stdin) chunks.push(chunk);\nif (Buffer.concat(chunks).toString() !== "go") process.exit(1);';
  try {
    const result = captureNode(["--import=data:text/javascript," + encodeURIComponent(gate), ...args], { ...options, signal: options.deadline });
    const child = result.child;
    closed = new Promise<void>(resolve => child.once("close", () => resolve()));
    child.once("exit", job.stop);
    try {
      if (child.pid === undefined || !child.stdin) throw new Error("windows-runtime-job-start");
      job.assign(child.pid);
      child.stdin.end("go");
    } catch (error) {
      child.kill();
      await Promise.allSettled([result]);
      throw error;
    }
    return await result;
  } finally {
    await closed;
    await job.dispose();
  }
}
