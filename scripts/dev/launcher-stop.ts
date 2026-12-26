import type { ChildProcess } from "node:child_process";
import { join } from "node:path";
import type { EventEmitter } from "node:events";
import type { RuntimeProfile } from "../../src/models/config/define-runtime-isolation.js";
import { LAUNCHER_STOP_MS, noteIncompleteStop, STOP_RECORD_FAILURE } from "../../src/backend/app/bootstrap/stop-limit.js";
import { forceDevelopmentChild, stopDevelopmentChild } from "./windows-launch.js";

interface StopTarget {
  readonly workspace?: string;
  readonly profile?: RuntimeProfile;
  readonly marker?: string;
}

function live(child: ChildProcess): boolean {
  return child.exitCode === null && child.signalCode === null;
}

async function recordStop(target: StopTarget, write: (message: string) => void, backend?: ChildProcess) {
  try {
    if (target.marker !== undefined) {
      noteIncompleteStop(target.marker, write);
      return;
    }
    const { noteWorkspaceStop } = await import("../../src/backend/app/bootstrap/workspace-stop.js");
    const workspace = target.workspace ?? (await import("../../src/backend/app/config/runtime-isolation.js")).applicationDataWorkspace(undefined, target.profile);
    if (!backend || live(backend)) noteWorkspaceStop(workspace, write);
  } catch {
    write(STOP_RECORD_FAILURE);
  }
}

export async function forceLauncherStop(
  children: readonly ChildProcess[], backend: ChildProcess | undefined, target: StopTarget, write: (message: string) => void,
): Promise<boolean> {
  if (target.marker !== undefined || backend && live(backend)) await recordStop(target, write, backend);
  let closed = true;
  for (const child of children) if (!forceDevelopmentChild(child)) closed = false;
  return closed;
}

export async function leaveLauncherFiles(
  children: readonly ChildProcess[], target: StopTarget, files: string, write: (message: string) => void,
) {
  for (const child of children) {
    child.channel?.unref();
    child.unref();
  }
  write(`Stop incomplete. Relay left the ${files} in place.`);
  await recordStop(target, write);
}

export function stopDeadline(signals: readonly EventEmitter[], expire: (interrupt: boolean) => void | Promise<void>, timed = true) {
  let forcing = false;
  const deadline = timed ? setTimeout(() => { void timeout(); }, LAUNCHER_STOP_MS) : undefined;
  const sources = new Set(process.platform === "win32" ? signals : []);
  async function timeout() {
    forcing = true;
    try { await expire(false); }
    finally { forcing = false; }
  }
  function cancel() {
    clearTimeout(deadline);
    for (const source of sources) source.off("SIGINT", interrupt);
  }
  function interrupt() {
    if (forcing) return;
    cancel();
    void expire(true);
  }
  for (const source of sources) source.on("SIGINT", interrupt);
  return cancel;
}

export interface Managed {
  readonly name: string;
  readonly child: ChildProcess;
  closed: boolean;
  signalSent?: NodeJS.Signals;
}

export function signalDashboard(managed: Managed[], signal: NodeJS.Signals, profile: RuntimeProfile) {
  for (const item of managed) {
    if (item.closed || !live(item.child)) continue;
    if (stopDevelopmentChild(item.child, signal, item.name === "bff" && profile !== "production")) item.signalSent = signal;
  }
}

export async function forceDashboardStop(managed: Managed[], config: StopTarget & {
  store?: string;
  writeError: (message: string) => void;
}, interrupt: boolean) {
  const { store, writeError } = config;
  const write = (message: string) => writeError(`${message}\n`);
  const open = managed.filter(item => !item.closed);
  const children = open.map(item => item.child);
  const backend = store ? undefined : open.find(item => item.name === "bff")?.child;
  const closed = await forceLauncherStop(children, backend, config, write);
  if (!interrupt && closed) return "forced";
  const target = store ? { marker: join(store, "stop-incomplete") } : config;
  await leaveLauncherFiles(children, target, store ? "seeded folders" : "dashboard files", write);
  return "incomplete";
}
