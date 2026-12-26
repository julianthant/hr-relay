import { isMainThread } from "node:worker_threads";
import koffi from "koffi";

if (isMainThread) {
  if (process.platform !== "win32" || !["x64", "arm64"].includes(process.arch)) throw new Error("unsupported-windows-child-job");
  const kernel = koffi.load("kernel32.dll");
  const create = kernel.func("void * __stdcall CreateJobObjectW(void *, void *)");
  const configure = kernel.func("int __stdcall SetInformationJobObject(void *, int, void *, uint32)");
  const assign = kernel.func("int __stdcall AssignProcessToJobObject(void *, void *)");
  const current = kernel.func("void * __stdcall GetCurrentProcess()");
  const job: unknown = create(null, null);
  const extendedLimits = Buffer.alloc(144);
  const killOnJobClose = 0x2000;
  extendedLimits.writeUInt32LE(killOnJobClose, 16);
  if (!job || !configure(job, 9, extendedLimits, extendedLimits.length) || !assign(job, current())) {
    throw new Error("windows-child-job-refused");
  }
}
