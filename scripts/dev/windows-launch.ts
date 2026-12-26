import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { createWindowsJob, spawnInWindowsJob } from "../../src/backend/runtime/windows-job.js";
import { existingWindowsLocalFolder } from "../../src/backend/app/config/windows-local-data.js";
import { windowsLocalApplicationData } from "../../src/models/config/secrets.js";

export function checkedLocalAppData(parent?: NodeJS.ProcessEnv) {
  const localAppData = windowsLocalApplicationData(parent);
  if (process.platform !== "win32") return localAppData;
  if (!localAppData || localAppData !== windowsLocalApplicationData() || !existingWindowsLocalFolder(localAppData, { exact: true })) {
    throw new Error("invalid-local-appdata");
  }
  return localAppData;
}

export function ownedNodeArgs(args: readonly string[]) {
  if (process.platform !== "win32") return args;
  return [`--import=${new URL("./windows-child-job.ts", import.meta.url).href}`, ...args];
}

export function spawnDevelopmentChild(command: string, args: readonly string[], options: SpawnOptions, owned = true) {
  if (process.platform !== "win32" || !owned) return spawn(command, args, options);
  const gate = new URL("../../src/backend/app/host/windows-worker-job.ts", import.meta.url);
  const ipc = Array.isArray(options.stdio) && options.stdio[3] === "ipc";
  const input = Array.isArray(options.stdio) && options.stdio[0] === "ignore" ? "ignore" : "inherit";
  const job = spawnInWindowsJob(createWindowsJob(), () => spawn(command, [`--import=${gate.href}`, ...args], {
    ...options, stdio: [input, "inherit", "inherit", ipc ? "ipc" : "ignore", "pipe"],
  }), "worker");
  job.child.once("exit", () => {
    try {
      job.reconcileExit();
    } catch (error) {
      job.child.emit("error", error);
    }
  });
  return job.child;
}

export function stopDevelopmentChild(child: ChildProcess, signal: NodeJS.Signals, backend: boolean) {
  if (process.platform === "win32" && backend && child.connected) {
    child.disconnect();
    return false;
  }
  return child.kill(signal);
}

export function onDevelopmentChildClose(child: ChildProcess, done: (code: number | null, signal: NodeJS.Signals | null) => void) {
  if (process.platform !== "win32" || !child.connected) {
    child.once("close", done);
    return;
  }
  function disconnected() {
    child.off("close", closed);
    if (child.exitCode !== null || child.signalCode !== null) done(child.exitCode, child.signalCode);
    else child.once("exit", done);
  }
  function closed(code: number | null, signal: NodeJS.Signals | null) {
    child.off("disconnect", disconnected);
    done(code, signal);
  }
  child.once("close", closed);
  child.once("disconnect", disconnected);
}
