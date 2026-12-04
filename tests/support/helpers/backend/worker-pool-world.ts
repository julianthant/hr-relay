import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createWorkerPool, type WorkerExitFact, type WorkerPoolDependencies, type WorkerPoolMember, type WorkerProcessPort } from "../../../../src/backend/runtime/workers/worker-pool.js";
import type { WorkerParentMessage } from "../../../../src/backend/runtime/workers/worker-messages.js";
import { manualClock } from "../../../../src/rules/time/clock.js";

const PROFILE = "6b0e0c36-6a8b-4f6b-9a39-0b6d2b9a1e11";
export const member: WorkerPoolMember = { workflowId: "person-lookup", workerId: "person-lookup-worker-1", ordinal: 1, poolIndex: 1 };
export const flush = () => new Promise<void>(resolve => { setImmediate(resolve); });

function fakePort(pid: number | undefined) {
  const sent: WorkerParentMessage[] = [], kills: (string | undefined)[] = [];
  let exitListener: ((code: number | null, signal: string | null) => void) | undefined;
  let errorListener: ((error: Error) => void) | undefined;
  let disconnectListener: (() => void) | undefined;
  let messageListener: ((message: unknown) => void) | undefined;
  const state = { killResult: true, disconnected: false, sendError: null as Error | null };
  const port: WorkerProcessPort = {
    pid,
    send(message, callback) { sent.push(message); callback(state.sendError); },
    kill(signal) { kills.push(signal); return state.killResult; },
    disconnect() { state.disconnected = true; },
    onDisconnect(listener) { disconnectListener = listener; },
    onExit(listener) { exitListener = listener; },
    onError(listener) { errorListener = listener; },
    onWorkerMessage(listener) { messageListener = listener; },
  };
  return { port, sent, kills, state,
    exit(code: number | null = 0, signal: string | null = null) { exitListener?.(code, signal); },
    disconnect() { disconnectListener?.(); },
    error(error: Error) { errorListener?.(error); },
    message(message: unknown) { messageListener?.(message); },
    ready(overrides: Record<string, unknown> = {}) {
      messageListener?.({ kind: "worker-ready", workerId: member.workerId, pid, profileId: PROFILE, sessionGeneration: 3,
        browserSystems: [], activity: { state: "idle" }, ...overrides });
    } };
}

export function world(options: Partial<Pick<WorkerPoolDependencies, "platform" | "onChange" | "hasQueuedWork">> & { settle?: (exit: WorkerExitFact) => void | Promise<void> } = {}) {
  const clock = manualClock(new Date("2026-11-06T12:00:00.000Z"));
  const timers: { at: number; run: () => void; cancelled: boolean }[] = [];
  const ports: ReturnType<typeof fakePort>[] = [];
  const settled: WorkerExitFact[] = [];
  const faults: unknown[] = [];
  const faultOrigins: (Readonly<{ workerId: string; pid?: number }>)[] = [];
  const closedStops: unknown[] = [];
  let nextPid: number | undefined = 4242;
  const pool = createWorkerPool({ profileId: PROFILE, sessionGeneration: 3, clock, platform: options.platform ?? "darwin", ids: { uuid: randomUUID },
    timeouts: { readyMs: 1_000, gracefulMs: 2_000, sigtermMs: 3_000, exitObservationMs: 500 },
    scheduler: { schedule(at, run) { const timer = { at, run, cancelled: false }; timers.push(timer); return { cancel() { timer.cancelled = true; } }; } },
    ...(options.hasQueuedWork === undefined ? {} : { hasQueuedWork: options.hasQueuedWork }),
    spawn: () => { const port = fakePort(nextPid); ports.push(port); return port.port; },
    settleExit: async (_member, exit) => { settled.push(exit); await options.settle?.(exit); },
    onFault: (faulted, error, pid) => { faults.push(error); faultOrigins.push({ workerId: faulted.workerId, ...(pid === undefined ? {} : { pid }) }); }, onStopChannelClosed: (_member, error) => { closedStops.push(error); }, onChange: view => { options.onChange?.(view); } });
  return { pool, ports, settled, faults, faultOrigins, closedStops, clock,
    set nextPid(value: number | undefined) { nextPid = value; },
    async advance(ms: number) {
      clock.advanceMonotonic(ms);
      for (const timer of timers.filter(entry => !entry.cancelled && entry.at <= clock.monotonicMs()).sort((a, b) => a.at - b.at)) {
        if (timer.cancelled) continue;
        timer.cancelled = true; timer.run();
      }
      await flush();
    } };
}

export async function running(w: ReturnType<typeof world>, worker = member) {
  const started = w.pool.start(worker); await flush();
  const port = w.ports.at(-1); assert.ok(port);
  port.ready({ workerId: worker.workerId });
  const view = await started;
  return { port, view, target: { workerId: worker.workerId, lifetimeId: view.lifetimeId, expectedVersion: view.version } };
}
