import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { createWindowsJob, spawnInWindowsJob } from "../../src/backend/runtime/windows-job.js";
import { backendEntry } from "../../src/backend/app/host/backend-entry.js";
import { existingWindowsLocalFolder } from "../../src/backend/app/config/windows-local-data.js";
import { windowsJobEnvironment, windowsLocalApplicationData } from "../../src/models/config/secrets.js";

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

type Owner = { job: ReturnType<typeof createWindowsJob>; resume?: () => void };
const owners = new Map<ChildProcess, Owner>();

function closeOwnedJob(child: ChildProcess, owner: Owner) {
  try {
    owner.job.close();
  } catch (error) {
    child.emit("error", error);
    return;
  }
  owner.resume?.();
}

export function forceDevelopmentChild(child: ChildProcess) {
  const owner = owners.get(child);
  if (!owner) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    return;
  }
  closeOwnedJob(child, owner);
  if (!owner.job.closed()) closeOwnedJob(child, owner);
}

export function spawnDevelopmentChild(command: string, args: readonly string[], options: SpawnOptions, owned = true) {
  if (process.platform !== "win32" || !owned) return spawn(command, args, options);
  const gate = backendEntry(new URL("../../src/backend/app/host/windows-worker-job.js", import.meta.url));
  const ipc = Array.isArray(options.stdio) && options.stdio[3] === "ipc";
  const input = Array.isArray(options.stdio) && options.stdio[0] === "ignore" ? "ignore" : "inherit";
  const job = createWindowsJob();
  const { child, reconcileExit } = spawnInWindowsJob(job, () => spawn(command, [`--import=${gate.href}`, ...args], {
    ...options, env: windowsJobEnvironment(options.env), stdio: [input, "inherit", "inherit", ipc ? "ipc" : "ignore", "pipe"],
  }), "worker");
  const owner = { job };
  owners.set(child, owner);
  child.once("exit", () => {
    try {
      reconcileExit();
    } catch (error) {
      child.emit("error", error);
      if (!job.closed()) closeOwnedJob(child, owner);
    }
  });
  return child;
}

export function stopDevelopmentChild(child: ChildProcess, signal: NodeJS.Signals, backend: boolean) {
  if (process.platform === "win32" && backend && child.connected) {
    child.disconnect();
    return false;
  }
  return child.kill(signal);
}

export function onDevelopmentChildClose(child: ChildProcess, done: (code: number | null, signal: NodeJS.Signals | null) => void) {
  function finish(code: number | null, signal: NodeJS.Signals | null) {
    const owner = owners.get(child);
    if (owner && !owner.job.closed()) {
      owner.resume = () => finish(code, signal);
      return;
    }
    owners.delete(child);
    done(code, signal);
  }
  if (process.platform !== "win32" || !child.connected || child.pid === undefined) {
    child.once("close", finish);
    return;
  }
  function disconnected() {
    child.off("close", closed);
    if (child.exitCode !== null || child.signalCode !== null) finish(child.exitCode, child.signalCode);
    else child.once("exit", finish);
  }
  function closed(code: number | null, signal: NodeJS.Signals | null) {
    child.off("disconnect", disconnected);
    finish(code, signal);
  }
  child.once("close", closed);
  child.once("disconnect", disconnected);
}
