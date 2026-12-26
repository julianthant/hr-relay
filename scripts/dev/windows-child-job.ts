import { isMainThread } from "node:worker_threads";
import koffi from "koffi";
import { isNativeKoffi } from "../../src/backend/app/host/native-koffi.ts";
import { windowsJobObject } from "../../src/backend/app/host/windows-job-object.ts";

if (isMainThread) {
  if (process.platform !== "win32" || !["x64", "arm64"].includes(process.arch) || !isNativeKoffi(koffi)) throw new Error("unsupported-windows-child-job");
  const kernel = koffi.load("kernel32.dll");
  const job = windowsJobObject(kernel);
  const current = kernel.func("void * __stdcall GetCurrentProcess()");
  const handle = job.create();
  job.limit(handle);
  job.assign(handle, current());
}
