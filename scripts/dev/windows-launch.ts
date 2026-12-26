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

function retire(child: ChildProcess, owner: Owner) {
  if (owner.job.closed() && owners.delete(child)) return owner.resume;
}

function closeOwnedJob(child: ChildProcess, owner: Owner, close: () => unknown) {
  try {
    close();
  } catch (first) {
    try {
      if (!owner.job.closed()) owner.job.close();
    } catch (retry) {
      if (first instanceof Error && first !== retry && first.cause === undefined && Object.isExtensible(first)) first.cause = retry;
    }
    const resume = retire(child, owner);
    try { child.emit("error", first); }
    finally { resume?.(); }
    return;
  }
  retire(child, owner)?.();
}

export function forceDevelopmentChild(child: ChildProcess): boolean {
  const owner = owners.get(child);
  if (owner) {
    closeOwnedJob(child, owner, owner.job.close);
    return owner.job.closed();
  }
  if (child.exitCode === null && child.signalCode === null && (process.platform !== "win32" || child.pid !== undefined)) child.kill("SIGKILL");
  return true;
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
  if (child.pid === undefined) child.once("error", () => retire(child, owner)?.());
  else child.once("exit", () => closeOwnedJob(child, owner, reconcileExit));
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
    if (owner) {
      owner.resume = () => done(code, signal);
      return;
    }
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
