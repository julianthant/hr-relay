import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { isNativeKoffi } from "../storage/windows-path-security.js";

function bindings() {
  const native: unknown = createRequire(import.meta.url)("koffi");
  if (process.platform !== "win32" || !["x64", "arm64"].includes(process.arch) || !isNativeKoffi(native)) {
    throw new Error("worker-job-native-unavailable");
  }
  const kernel = native.load("kernel32.dll");
  return {
    create: kernel.func("void * __stdcall CreateJobObjectW(void *, str16)"),
    lastError: kernel.func("uint32 __stdcall GetLastError()"),
    configure: kernel.func("int __stdcall SetInformationJobObject(void *, int, void *, uint32)"),
    close: kernel.func("int __stdcall CloseHandle(void *)"),
  };
}

let api: ReturnType<typeof bindings> | undefined;

export function createWindowsJob() {
  const kernel = api ??= bindings();
  const name = `Local\\RelayWorker-${randomUUID()}`;
  const handle: unknown = kernel.create(null, name);
  if (handle === null) throw new Error("worker-job-create-failed");
  let closed = false;
  function close() {
    if (closed) return false;
    if (kernel.close(handle) === 0) throw new Error("worker-job-close-failed");
    closed = true;
    return true;
  }
  try {
    if (kernel.lastError() === 183) throw new Error("worker-job-already-exists");
    const extendedLimitInformation = Buffer.alloc(144);
    const killOnJobClose = 0x2000;
    extendedLimitInformation.writeUInt32LE(killOnJobClose, 16);
    if (kernel.configure(handle, 9, extendedLimitInformation, extendedLimitInformation.length) === 0) {
      throw new Error("worker-job-limit-failed");
    }
    return { name, close };
  } catch (error) {
    close();
    throw error;
  }
}
