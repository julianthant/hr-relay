import { execFile } from "node:child_process";
import { loadavg } from "node:os";
import { isAbsolute, relative } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { z } from "zod";
import { systemClock } from "../../src/rules/time/clock.js";

export const timeoutMs = 30_000;
const initialIdleMs = 120_000;
const settleWindowMs = 30_000;
const settleTimeoutMs = 180_000;
const settlePollMs = 5_000;
const exec = promisify(execFile);
export const checkpoints = ["idle after ready", "after dashboard reads", "five minutes after reads"] as const;

type ProcessRow = { pid: number; parent: number; rssBytes: number; command: string };
type Classified = Omit<ProcessRow, "parent" | "command"> & { role: string; browserPid?: number };
export type Measured = Classified & { privateBytes: number };
export type Sample = { checkpoint: typeof checkpoints[number]; processes: Measured[]; load: number[]; roleDrift?: ReadonlyMap<string, number> };
type ChargeReading = { atMs: number; processes: readonly Omit<Measured, "rssBytes">[] };
export class UnstableProcessSampleError extends Error {}
export class IncompleteTrialError extends Error {}

export function within(root: string, path: string): boolean {
  const from = relative(root, path);
  return isAbsolute(path) && !isAbsolute(from) && from !== ".." && !from.startsWith("../");
}

export function classifyProcesses(ps: string, backendPid: number, dashboardDirectory: string, workspace: string): Classified[] {
  const rows = ps.split("\n").flatMap(line => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/u.exec(line);
    return match !== null && !match[4].startsWith("Z") ? [{ pid: Number(match[1]), parent: Number(match[2]), rssBytes: Number(match[3]) * 1024, command: match[5] }] : [];
  });
  const byPid = new Map(rows.map(row => [row.pid, row]));
  const descendant = (row: ProcessRow, ancestor: number): boolean => {
    let current: ProcessRow | undefined = row;
    while (current !== undefined && current.pid > 1) {
      if (current.pid === ancestor) return true;
      current = byPid.get(current.parent);
    }
    return false;
  };
  const browsers = rows.flatMap(row => {
    const directory = / --user-data-dir=(\S+)/u.exec(row.command)?.[1];
    if (directory === undefined || / --type=/u.test(row.command) || !/Chromium|Chrome for Testing|chrome-headless-shell/u.test(row.command)) return [];
    if (directory === dashboardDirectory) return [{ row, directory, name: "dashboard Chromium" }];
    if (descendant(row, backendPid) && within(workspace, directory)) return [{ row, directory, name: "workflow Chromium" }];
    return [];
  });
  if (!byPid.has(backendPid) || !browsers.some(browser => browser.name === "dashboard Chromium")) throw new Error("footprint-root-process-missing");
  return rows.flatMap<Classified>(row => {
    const crashHandler = /(?:chrome_crashpad_handler| --type=crashpad-handler)(?:\s|$)/u.test(row.command);
    const database = crashHandler ? / --database=(\S+)/u.exec(row.command)?.[1] : undefined;
    const browser = browsers.find(root => descendant(row, root.row.pid)
      || database !== undefined && within(root.directory, database));
    const { pid, rssBytes } = row;
    if (browser !== undefined) {
      const leaf = pid === browser.row.pid ? "browser" : crashHandler ? "crash handler"
        : / --utility-sub-type=([\w.]+)/u.exec(row.command)?.[1] ?? / --type=([\w-]+)/u.exec(row.command)?.[1];
      if (leaf === undefined) throw new UnstableProcessSampleError(`footprint-unclassified-Chromium-process ${String(pid)}`);
      return [{ pid, rssBytes, browserPid: browser.row.pid, role: `${browser.name} (${leaf})` }];
    }
    if (!descendant(row, backendPid)) {
      if (database !== undefined && within(workspace, database)) throw new Error("footprint-orphaned-Chromium-crash-handler");
      return [];
    }
    return [backendProcess(row, backendPid)];
  });
}

function backendProcess(row: ProcessRow, backendPid: number): Classified {
  const { pid, rssBytes } = row;
  const worker = /\/secure-env-bootstrap\.[jt]s cli worker ([\w-]+) /u.exec(row.command)?.[1];
  const settings = /\/profile-settings-processes\.[jt]s .* (editor|ordinary-command)(?:\s|$)/u.exec(row.command)?.[1];
  const role = pid === backendPid ? "dashboard backend"
    : worker !== undefined ? `workflow worker (${worker})`
    : settings !== undefined ? `profile settings (${settings})`
    : /\/backup-inspection-worker\.[jt]s(?:\s|$)/u.test(row.command) ? "backup inspection"
      : /\/caffeinate(?:\s|$)/u.test(row.command) ? "keep-awake"
      : /\/esbuild(?:\s|$)/u.test(row.command) ? "TypeScript loader service" : undefined;
  if (role === undefined) throw new UnstableProcessSampleError(`footprint-unclassified-process ${String(pid)}`);
  return { pid, rssBytes, role };
}

export function parseFootprints(output: string, expectedPids: readonly number[]): Map<number, number> {
  const charges = new Map<number, number>();
  let pid: number | undefined;
  for (const line of output.split("\n")) {
    const header = /\[(\d+)\]:\s+\d+-bit\s+Footprint:/u.exec(line);
    if (header !== null) pid = Number(header[1]);
    const measure = /^\s*phys_footprint:\s+(\d+) B\s*$/u.exec(line);
    if (measure === null) continue;
    if (pid === undefined || charges.has(pid)) throw new Error("footprint-unbound-private-charge");
    charges.set(pid, Number(measure[1]));
  }
  if (charges.size !== expectedPids.length || expectedPids.some(expected => !charges.has(expected))) throw new Error("footprint-incomplete-footprints");
  return charges;
}

export function spreadPercent(values: readonly number[]): number {
  const low = Math.min(...values), high = Math.max(...values);
  return low === high ? 0 : (high - low) / low * 100;
}

export function roleChargeDrift(
  preceding: readonly (readonly Pick<Measured, "role" | "privateBytes">[])[],
  checkpoint: readonly Pick<Measured, "role" | "privateBytes">[],
): Map<string, number> {
  if (preceding.length === 0) throw new IncompleteTrialError("footprint-idle-drift-coverage-missing");
  const charges = [...preceding, checkpoint].map(rows => {
    const byRole = new Map<string, number>();
    for (const row of rows) byRole.set(row.role, (byRole.get(row.role) ?? 0) + row.privateBytes);
    return byRole;
  });
  const roles = new Set(charges.flatMap(byRole => [...byRole.keys()]));
  return new Map([...roles].map(role => [role, spreadPercent(charges.map(byRole => byRole.get(role) ?? 0))]));
}

type ProcessIdentity = Pick<Classified, "pid" | "role" | "browserPid">;

function processLabel(row: ProcessIdentity): string {
  return `${row.role} (PID ${row.pid}${row.browserPid === undefined ? "" : `, Chromium root PID ${row.browserPid}`})`;
}

function inventoryChanges(first: readonly ProcessIdentity[], second: readonly ProcessIdentity[]): string[] {
  const missingFrom = (rows: readonly ProcessIdentity[], other: readonly ProcessIdentity[]) =>
    rows.filter(row => !other.some(current =>
      current.pid === row.pid && current.role === row.role && current.browserPid === row.browserPid));
  return [
    ...missingFrom(first, second).map(row => `removed ${processLabel(row)}`),
    ...missingFrom(second, first).map(row => `added ${processLabel(row)}`),
  ];
}

export function settleBlocker(window: readonly ChargeReading[]): { kind: "duration" | "charge" | "inventory"; detail: string } | undefined {
  const first = window[0], latest = window.at(-1);
  if (first === undefined || latest === undefined || latest.atMs - first.atMs < settleWindowMs) {
    return { kind: "duration", detail: "fewer than 30 seconds of readings" };
  }
  for (const reading of window.slice(1)) {
    const changes = inventoryChanges(first.processes, reading.processes);
    if (changes.length > 0) return { kind: "inventory", detail: changes.join(", ") };
  }
  const drifting = first.processes.flatMap(row => {
    const values = window.flatMap(reading => reading.processes.filter(current => current.pid === row.pid).map(current => current.privateBytes));
    const spread = spreadPercent(values);
    return spread < 2 ? [] : [`${processLabel(row)} ${Math.min(...values)}–${Math.max(...values)} bytes (${spread.toFixed(2)}%)`];
  });
  return drifting.length > 0 ? { kind: "charge", detail: drifting.join(", ") } : undefined;
}

async function processes(backendPid: number, dashboardDirectory: string, workspace: string, signal: AbortSignal) {
  const { stdout } = await exec("/bin/ps", ["-axww", "-o", "pid=,ppid=,rss=,stat=,command="],
    { timeout: 5000, maxBuffer: 8 * 1024 * 1024, signal });
  return classifyProcesses(stdout, backendPid, dashboardDirectory, workspace);
}

async function measure(rows: Classified[], signal: AbortSignal): Promise<Measured[]> {
  const pids = rows.map(row => row.pid);
  const { stdout } = await exec("/usr/bin/footprint", ["--noCategories", "-f", "bytes", ...pids.map(String)], { timeout: 15_000, signal }).catch(() => {
    throw new Error("footprint-kernel-sample-failed");
  });
  const charges = parseFootprints(stdout, pids);
  return rows.map(row => ({ ...row, privateBytes: z.int().nonnegative().parse(charges.get(row.pid)) }));
}

type SampleSource = { pid: number; dashboardDirectory: string; workspace: string; assertWindow: () => void };
type Sampler = (checkpoint: Sample["checkpoint"], signal: AbortSignal) => Promise<Sample>;

export function processSampler(pid: number, dashboardDirectory: string, workspace: string, assertWindow: () => void): Sampler {
  return sampleProcesses.bind(undefined, { pid, dashboardDirectory, workspace, assertWindow });
}

async function sampleProcesses({ pid, dashboardDirectory, workspace, assertWindow }: SampleSource,
  checkpoint: Sample["checkpoint"], signal: AbortSignal): Promise<Sample> {
  signal.throwIfAborted();
  assertWindow();
  const inventory = await processes(pid, dashboardDirectory, workspace, signal);
  if (inventory.some(row => row.role.startsWith("workflow Chromium"))) throw new Error("footprint-unexpected-workflow-browser");
  const load = loadavg();
  const [measured] = await Promise.allSettled([measure(inventory, signal)]);
  const after = await processes(pid, dashboardDirectory, workspace, signal);
  const changes = inventoryChanges(inventory, after);
  if (changes.length > 0) throw new UnstableProcessSampleError(changes.join(", "));
  if (measured.status === "rejected") throw measured.reason;
  assertWindow();
  return { checkpoint, processes: measured.value, load };
}

export async function idleSample(sample: Sampler, readyAt: number, active: AbortSignal): Promise<Sample> {
  const idleAt = readyAt + initialIdleMs;
  const readings: Measured[][] = [];
  for (let at = idleAt - settleWindowMs; at < idleAt; at += settlePollMs) {
    await delay(Math.max(0, at - systemClock.monotonicMs()), undefined, { signal: active });
    const remaining = idleAt - systemClock.monotonicMs();
    if (remaining <= 0) break;
    const deadline = AbortSignal.timeout(Math.ceil(remaining));
    try {
      const reading = await sample(checkpoints[0], AbortSignal.any([active, deadline]));
      if (!deadline.aborted) readings.push(reading.processes);
    } catch (error) {
      active.throwIfAborted();
      if (!deadline.aborted && !(error instanceof UnstableProcessSampleError)) throw error;
      process.stderr.write("Idle drift reading unavailable: process inventory changed or sample ran past the fixed checkpoint\n");
    }
  }
  await delay(Math.max(0, Math.ceil(idleAt - systemClock.monotonicMs())), undefined, { signal: active });
  const atMs = systemClock.monotonicMs() - readyAt;
  try {
    const reading = await sample(checkpoints[0], AbortSignal.any([active, AbortSignal.timeout(timeoutMs)]));
    const plannedReadings = Math.ceil(settleWindowMs / settlePollMs) + 1;
    process.stderr.write(`Fixed idle sample started at ${atMs.toFixed(0)} ms with ${String(readings.length + 1)} of ${String(plannedReadings)} drift readings\n`);
    return { ...reading, roleDrift: roleChargeDrift(readings, reading.processes) };
  } catch (error) {
    if (!(error instanceof UnstableProcessSampleError)) throw error;
    process.stderr.write(`Fixed idle sample unavailable: ${error.message}\n`);
    throw new IncompleteTrialError("footprint-fixed-idle-inventory-unstable");
  }
}

export async function settledSample(sample: Sampler, checkpoint: Sample["checkpoint"], active: AbortSignal): Promise<Sample> {
  const started = systemClock.monotonicMs();
  const deadline = AbortSignal.timeout(settleTimeoutMs);
  const signal = AbortSignal.any([active, deadline]);
  const window: ChargeReading[] = [];
  let lastInventory = "none observed";
  let lastCharge = "none observed";
  try {
    for (;;) {
      const reading = await attempt();
      if (reading !== undefined) return reading;
      await delay(settlePollMs, undefined, { signal });
    }
  } catch (error) {
    active.throwIfAborted();
    if (!deadline.aborted) {
      if (error instanceof IncompleteTrialError) process.stderr.write(`Checkpoint failed: ${checkpoint} (${error.message})\n`);
      throw error;
    }
    process.stderr.write(`Checkpoint did not settle: ${checkpoint} within ${String(settleTimeoutMs)} ms\n`);
    process.stderr.write(`Last inventory instability: ${lastInventory}\nLast private-charge drift: ${lastCharge}\n`);
    throw new IncompleteTrialError("footprint-checkpoint-settle-timeout");
  }

  async function attempt() {
    try {
      const reading = await sample(checkpoint, signal);
      signal.throwIfAborted();
      const atMs = systemClock.monotonicMs();
      window.push({ atMs, processes: reading.processes });
      const blocker = windowBlocker(window, atMs);
      if (blocker === undefined) {
        process.stderr.write(`Checkpoint settled: ${checkpoint} after ${(atMs - started).toFixed(0)} ms\n`);
        return reading;
      }
      if (blocker.kind === "inventory") lastInventory = blocker.detail;
      if (blocker.kind === "charge") lastCharge = blocker.detail;
    } catch (error) {
      if (!(error instanceof UnstableProcessSampleError)) throw error;
      lastInventory = error.message;
      window.length = 0;
    }
    return undefined;
  }
}

function windowBlocker(window: ChargeReading[], atMs: number) {
  while (window[1] !== undefined && window[1].atMs <= atMs - settleWindowMs) window.shift();
  return settleBlocker(window);
}
