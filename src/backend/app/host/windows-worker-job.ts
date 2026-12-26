import { isMainThread } from "node:worker_threads";

async function joinWindowsJob(name: string | undefined) {
  if (!name || !/^Local\\RelayWorker-[a-f0-9-]{36}$/u.test(name)) throw new Error("worker-job-name-required");
  const { load } = await import("koffi");
  const library = load("kernel32.dll");
  const open = library.func("void * __stdcall OpenJobObjectW(uint32, int, str16)");
  const assign = library.func("int __stdcall AssignProcessToJobObject(void *, void *)");
  const current = library.func("void * __stdcall GetCurrentProcess()");
  const close = library.func("int __stdcall CloseHandle(void *)");
  const assignProcess = 1;
  const handle: unknown = open(assignProcess, 0, name);
  if (handle === null) throw new Error("worker-job-open-failed");
  try {
    if (assign(handle, current()) === 0) throw new Error("worker-job-assignment-failed");
  } finally {
    if (close(handle) === 0) throw new Error("worker-job-release-failed");
  }
}

if (process.platform === "win32" && isMainThread && process.execArgv.some(arg => arg.startsWith("--import="))) await joinWindowsJob(process.argv.pop());
