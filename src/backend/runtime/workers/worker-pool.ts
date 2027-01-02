import type { JsonValue } from "../../../rules/validation/canonical-json.js";
import { IsoInstantSchema } from "../../../rules/identity/ids.js";
import type { MonotonicDeadlineHandle } from "../scheduling/deadline-scheduler.js";
import type { WorkerControlRequest, WorkerParentMessage, WorkerStopReason } from "./worker-messages.js";
import { isWorkerIpcChannelClosed } from "./worker-ipc-router.js";
import { refreshIdleTimers } from "./worker-pool-idle.js";
import { settledWithin, WORKER_EXIT_SETTLEMENT_TIMEOUT_MS } from "./worker-pool-settlement.js";
import type { WorkerPoolMember, WorkerProcessPort, WorkerExitFact, WorkerMemberView, WorkerTarget, WorkerPoolDependencies, MemberRecord } from "./worker-pool-member.js";
import { WorkerPoolError, WorkerSetupRefusedError, view, exitFact, settle, cancelTimers, rejectPending, observeMember, receive } from "./worker-pool-member.js";

export const WORKER_READY_TIMEOUT_MS = 60_000;
export const WORKER_GRACEFUL_STOP_TIMEOUT_MS = 120_000;
export const WORKER_SIGTERM_TIMEOUT_MS = 30_000, WORKER_EXIT_OBSERVATION_TIMEOUT_MS = 5_000;
export { WORKER_IDLE_TIMEOUT_MS } from "./worker-pool-idle.js";

const settlementOverdue = (): WorkerPoolError => new WorkerPoolError("WORKER_EXIT_SETTLEMENT_FAILED");

export {
  WorkerPoolError, WorkerSetupRefusedError, type WorkerPoolMember, type WorkerPoolDependencies,
  type WorkerProcessPort, type WorkerExitFact, type WorkerMemberView, type WorkerTarget
};

function after(ms: number, run: () => void, deps: WorkerPoolDependencies): MonotonicDeadlineHandle {
  return deps.scheduler.schedule(deps.clock.monotonicMs() + ms, run);
}

function createMembership(deps: WorkerPoolDependencies) {
  const timeouts = {
    readyMs: WORKER_READY_TIMEOUT_MS, gracefulMs: WORKER_GRACEFUL_STOP_TIMEOUT_MS,
    sigtermMs: WORKER_SIGTERM_TIMEOUT_MS, exitObservationMs: WORKER_EXIT_OBSERVATION_TIMEOUT_MS, settlementMs: WORKER_EXIT_SETTLEMENT_TIMEOUT_MS, ...deps.timeouts
  };
  const records = new Map<string, MemberRecord>();
  const pendingWakes = new Set<string>();
  const at = () => IsoInstantSchema.parse(deps.clock.now().toISOString());
  const awaitSettlement = <Result>(work: Promise<Result>): Promise<Result> => settledWithin(work, timeouts.settlementMs, (ms, run) => after(ms, run, deps), settlementOverdue);
  const changed = (record: MemberRecord) => observeMember(deps, record);
  const refreshIdle = (workflowId: string): void => refreshIdleTimers({ ...deps, records, stop: record => stopRecord(pool, record, "idle") }, workflowId);
  const pool = { deps, records, pendingWakes, timeouts, at, awaitSettlement, changed, refreshIdle };
  return pool;
}

type Pool = ReturnType<typeof createMembership>;

function readinessFailure(fact: WorkerExitFact) {
  if (fact.outcome === "setup-refused") return new WorkerSetupRefusedError(fact.failureCode);
  const cause = fact.outcome === "crashed" && fact.failureCode !== undefined ? new WorkerPoolError(fact.failureCode) : undefined;
  return new WorkerPoolError("WORKER_EXITED", { cause });
}

function observedExit(record: MemberRecord, code: number | null, signal: string | null, at: Pool["at"]): WorkerExitFact {
  const identity = { code, signal, at: at(), ...(record.port.wasForced?.() ? { forced: true as const } : {}) };
  return record.stopping !== undefined && !record.channelLost
    ? { ...identity, outcome: "stopped", ...(record.stopReason === undefined ? {} : { reason: record.stopReason }) }
    : !identity.forced && record.setupRefusal !== undefined && code === 1 && signal === null
      ? { ...identity, outcome: "setup-refused", failureCode: record.setupRefusal }
      : { ...identity, outcome: "crashed", ...(record.failureCode === undefined ? {} : { failureCode: record.failureCode }) };
}

async function onExit(pool: Pool, record: MemberRecord, code: number | null, signal: string | null): Promise<void> {
  const { at, refreshIdle, changed, deps } = pool;
  const fact = observedExit(record, code, signal, at);
  record.state = "exited";
  record.held = undefined;
  record.exit = { fact, state: "pending" };
  cancelTimers(record);
  refreshIdle(record.member.workflowId);
  rejectPending(record, new WorkerPoolError("WORKER_EXITED"));
  record.ready?.(readinessFailure(fact));
  record.ready = undefined;
  record.resolveExited();
  try {
    changed(record);
  } finally {
    const exit = record.exit = await settle(deps, record, fact);
    try { if (exit.state === "failed") deps.onFault?.(record.member, exit.cause, record.port.pid); }
    finally { changed(record); }
  }
}

function observeExit(pool: Pool, record: MemberRecord): void {
  const { timeouts, changed } = pool;
  record.timers.push(after(timeouts.exitObservationMs, () => {
    if (record.state === "exited") return;
    record.held ??= "exit-unobserved"; record.ready?.(new WorkerPoolError("WORKER_EXIT_UNOBSERVED")); record.ready = undefined;
    changed(record);
    record.resolveExited();
  }, pool.deps));
}

function kill(pool: Pool, record: MemberRecord, signal: "SIGTERM" | "SIGKILL"): void {
  const { deps, changed } = pool;
  if (record.state === "exited") return;
  const windows = deps.platform === "win32";
  if (record.port.kill(windows ? undefined : signal)) return;
  if (windows) {
    const failure = record.port.killFailure?.();
    const delivered = record.port.kill(undefined);
    if (failure !== undefined) {
      try {
        deps.onFault?.(record.member, failure, record.port.pid);
      } catch (error) {
        record.stopFailures.push(new AggregateError([failure, error], "worker force reporting failed"));
      }
    }
    if (delivered) return;
  }
  record.held = "kill-undelivered";
  changed(record);
}

async function sendStop(pool: Pool, record: MemberRecord, reason: WorkerStopReason): Promise<void> {
  const { deps, timeouts } = pool;
  const finalDeadline = deps.clock.monotonicMs() + timeouts.gracefulMs
    + (deps.platform === "win32" ? 0 : timeouts.sigtermMs) + timeouts.exitObservationMs;
  const sent = Promise.withResolvers<unknown>();
  try {
    record.port.send({ kind: "worker-stop", reason, mode: "after-run" }, sent.resolve);
  } catch (error) { sent.resolve(error); }
  const exitedFirst = Symbol();
  let error = await Promise.race([sent.promise, record.exited.then(() => exitedFirst)]);
  if (error === exitedFirst) {
    const timeout = new WorkerPoolError("WORKER_REQUEST_TIMED_OUT");
    const remaining = Math.min(timeouts.exitObservationMs, finalDeadline - deps.clock.monotonicMs());
    if (record.state === "exited" && remaining > 0) {
      const deadline = after(remaining, () => sent.resolve(timeout), deps);
      try { error = await sent.promise; } finally { deadline.cancel(); }
    } else error = timeout;
  }
  if (error === null) return;
  if (isWorkerIpcChannelClosed(error)) {
    if (record.state !== "exited") {
      const observed = Promise.withResolvers<void>();
      const window = after(timeouts.exitObservationMs, observed.resolve, deps);
      try { await Promise.race([record.exited, observed.promise]); } finally { window.cancel(); }
    }
    if (record.state === "exited") {
      try { deps.onStopChannelClosed?.(record.member, error); }
      catch (failure) { throw new AggregateError([error, failure], "worker stop channel observation failed", { cause: failure }); }
      return;
    }
  }
  if (reason === "shutdown") record.stopFailures.push(error);
  deps.onFault?.(record.member, error, record.port.pid);
}

function escalate(pool: Pool, record: MemberRecord, reason: WorkerStopReason, immediate: boolean): Promise<void> {
  const { refreshIdle, changed, timeouts, deps } = pool;
  if (record.stopping !== undefined) return record.stopping;
  if (record.state === "exited") return record.exited;
  record.stopReason = reason;
  record.state = "stopping";
  record.stopping = record.exited;
  refreshIdle(record.member.workflowId);
  changed(record);
  const lastResort = (): void => { kill(pool, record, "SIGKILL"); observeExit(pool, record); };
  if (immediate) { lastResort(); return record.stopping; }
  const reported = sendStop(pool, record, reason).catch((error: unknown) => { record.stopFailures.push(error); });
  record.stopping = Promise.all([record.exited, reported]).then(() => undefined);
  record.timers.push(after(timeouts.gracefulMs, () => {
    if (deps.platform === "win32") { lastResort(); return; }
    kill(pool, record, "SIGTERM");
    record.timers.push(after(timeouts.sigtermMs, lastResort, deps));
  }, pool.deps));
  return record.stopping;
}

function fault(pool: Pool, record: MemberRecord, error: unknown, immediate = record.state === "starting"): void {
  const { deps } = pool;
  record.channelLost ||= record.state === "running" && isWorkerIpcChannelClosed(error);
  deps.onFault?.(record.member, error, record.port.pid);
  if (immediate && record.stopping !== undefined && record.state !== "exited") { kill(pool, record, "SIGKILL"); observeExit(pool, record); return; }
  void escalate(pool, record, "fault", immediate);
}

async function stopRecord(pool: Pool, record: MemberRecord, reason: WorkerStopReason): Promise<WorkerExitFact> {
  const { awaitSettlement } = pool;
  const ownsStop = record.state !== "exited" && record.stopping === undefined;
  if (record.state !== "exited") await escalate(pool, record, reason, false);
  if (record.state === "exited") await awaitSettlement(record.settled);
  const fact = exitFact(record);
  if (ownsStop && record.stopFailures.length) throw new AggregateError(record.stopFailures.splice(0), "worker stop reporting failed");
  return fact;
}

function awaitReply(pool: Pool, record: MemberRecord, message: Extract<WorkerParentMessage, { requestId: string }>, deadlineMs: number): Promise<JsonValue> {
  const { refreshIdle } = pool;
  return new Promise((resolve, reject) => {
    const timer = after(deadlineMs, () => {
      if (record.pending.delete(message.requestId)) reject(new WorkerPoolError("WORKER_REQUEST_TIMED_OUT"));
      refreshIdle(record.member.workflowId);
    }, pool.deps);
    record.pending.set(message.requestId, { resolve, reject, timer });
    refreshIdle(record.member.workflowId);
    record.port.send(message, error => {
      if (error === null || !record.pending.delete(message.requestId)) return;
      timer.cancel();
      reject(error);
      fault(pool, record, error);
    });
  });
}

function createRequests(pool: Pool) {
  const { records, deps, at, timeouts } = pool;
  const current = (target: WorkerTarget): MemberRecord => {
    const record = records.get(target.workerId);
    if (record === undefined || record.lifetimeId !== target.lifetimeId || record.version !== target.expectedVersion) throw new WorkerPoolError("WORKER_TARGET_STALE");
    return record;
  };
  return {
    async stop(target: WorkerTarget, reason: WorkerStopReason): Promise<WorkerExitFact> { return await stopRecord(pool, current(target), reason); },
    waitForIdleStop(workerId: string): Promise<void> | undefined {
      const record = records.get(workerId);
      return record?.stopReason === "idle" ? record.stopping : undefined;
    },

    async request(target: WorkerTarget, request: WorkerControlRequest, deadlineMs: number): Promise<JsonValue> {
      const record = current(target);
      if (record.state !== "running") throw new WorkerPoolError(record.state === "exited" ? "WORKER_EXITED" : "WORKER_BUSY");
      return await awaitReply(pool, record, { kind: "worker-request", requestId: deps.ids.uuid(), sequence: ++record.requestSequence, sentAt: at(), deadlineMs, request }, deadlineMs);
    },

    async pause(target: WorkerTarget): Promise<WorkerMemberView> {
      const record = current(target);
      if (record.state !== "running") throw new WorkerPoolError(record.state === "exited" ? "WORKER_EXITED" : "WORKER_BUSY");
      await awaitReply(pool, record, { kind: "worker-pause", requestId: deps.ids.uuid(), sequence: ++record.requestSequence }, timeouts.readyMs);
      return view(record);
    },

    async resume(target: WorkerTarget): Promise<WorkerMemberView> {
      const record = current(target);
      if (record.state !== "running") throw new WorkerPoolError(record.state === "exited" ? "WORKER_EXITED" : "WORKER_BUSY");
      await awaitReply(pool, record, { kind: "worker-resume", requestId: deps.ids.uuid(), sequence: ++record.requestSequence }, timeouts.readyMs);
      return view(record);
    },

  };
}

function attachWorker(pool: Pool, record: MemberRecord): void {
  const { timeouts, changed, deps, refreshIdle } = pool;
  const { port } = record;
  const messages = { deps, changed, refreshIdle, fault: fault.bind(undefined, pool) };
  port.onExit((code, signal) => {
    if (record.state === "exited") return;
    void onExit(pool, record, code, signal).catch((error: unknown) => { record.stopFailures.push(error); }).finally(() => { record.resolveSettled(); });
  });
  port.onDisconnect(() => { if (record.state !== "exited") rejectPending(record, new WorkerPoolError("WORKER_EXITED")); });
  port.onError(error => { if (record.state !== "exited") fault(pool, record, error); });
  port.onWorkerMessage(raw => { receive(messages, record, raw); });
  record.timers.push(after(timeouts.readyMs, () => {
    if (record.state !== "starting") return;
    const error = new WorkerPoolError("WORKER_START_TIMED_OUT", { detail: record.port.pid === undefined ? {} : { pid: record.port.pid } });
    record.ready?.(error); record.ready = undefined;
    void escalate(pool, record, "fault", true);
  }, deps));
  changed(record);
}

function spawnWorker(pool: Pool, member: WorkerPoolMember, prior: MemberRecord | undefined) {
  const { deps, records, at } = pool;
  let port: WorkerProcessPort;
  try { port = deps.spawn(member); }
  catch (error) { if (prior !== undefined) prior.settling = false; throw error; }
  const exited = Promise.withResolvers<void>(), settled = Promise.withResolvers<void>();
  const record: MemberRecord = {
    member, lifetimeId: deps.ids.uuid(), port, startedAt: at(), version: 0, state: "starting", directive: "run", settling: false,
    activity: undefined, browsers: new Map(), browserSystems: undefined, stopReason: undefined, channelLost: false, failureCode: undefined, setupRefusal: undefined, held: undefined, exit: undefined, stopFailures: [],
    pending: new Map(), requestSequence: 0, timers: [], idleSince: undefined, idleTimer: undefined, stopping: undefined, exited: exited.promise, resolveExited: exited.resolve,
    settled: settled.promise, resolveSettled: settled.resolve, ready: undefined
  };
  records.set(member.workerId, record);
  const readiness = new Promise<Error | undefined>(resolve => { record.ready = resolve; });
  return { record, readiness, port };
}

async function startMember(pool: Pool, member: WorkerPoolMember): Promise<WorkerMemberView> {
  const { records, awaitSettlement, deps, changed, at } = pool;
  const exiting = records.get(member.workerId);
  if (exiting?.exit?.state === "pending") {
    await awaitSettlement(exiting.settled);
    exitFact(exiting);
  }
  const prior = records.get(member.workerId);
  if (prior !== undefined && (prior.state !== "exited" || prior.settling)) throw new WorkerPoolError(prior.held === undefined ? "WORKER_ALREADY_RUNNING" : "WORKER_EXIT_UNOBSERVED");
  if (prior?.exit?.state === "failed") {
    prior.settling = true;
    const retry = settle(deps, prior, prior.exit.fact);
    try { prior.exit = await awaitSettlement(retry); exitFact(prior); changed(prior); }
    catch (error) { void retry.then(() => { prior.settling = false; }); throw error; }
  }
  const { record, readiness, port } = spawnWorker(pool, member, prior);
  if (port.pid === undefined) {
    const failure = await new Promise<Error>(resolve => { port.onError(resolve); });
    cancelTimers(record);
    record.state = "exited";
    record.exit = { fact: { code: null, signal: null, at: at(), outcome: "crashed" }, state: "settled" };
    changed(record); record.resolveSettled(); record.resolveExited();
    throw new WorkerPoolError("WORKER_START_FAILED", { cause: failure });
  }
  attachWorker(pool, record);
  const failure = await readiness;
  if (failure === undefined) return view(record);
  await record.exited;
  if (record.held !== undefined) throw new WorkerPoolError("WORKER_EXIT_UNOBSERVED", { cause: failure });
  await awaitSettlement(record.settled);
  throw failure;
}

export function createWorkerPool(deps: WorkerPoolDependencies) {
  const pool = createMembership(deps);
  const { records, pendingWakes, refreshIdle, awaitSettlement } = pool;
  const takeStopFailures = (reason: WorkerStopReason): unknown[] => [...records.values()]
    .filter(record => record.stopReason === reason).flatMap(record => record.stopFailures.splice(0));
  return Object.freeze({
    takeShutdownStopFailures: (): readonly unknown[] => takeStopFailures("shutdown"),
    snapshot(): readonly WorkerMemberView[] { return Object.freeze([...records.values()].map(view)); },
    wakeForWork(workflowId: string): void {
      if (pendingWakes.has(workflowId)) return;
      pendingWakes.add(workflowId);
      queueMicrotask(() => {
        pendingWakes.delete(workflowId);
        for (const record of records.values()) {
          if (record.member.workflowId !== workflowId || record.state !== "running" || record.directive !== "run") continue;
          record.idleSince = undefined;
          const report = (error: unknown): void => { if (error !== null && record.state === "running") fault(pool, record, error); };
          try { record.port.send({ kind: "worker-work-available" }, report); }
          catch (error) { report(error); }
        }
        refreshIdle(workflowId);
      });
    },
    start: startMember.bind(undefined, pool),
    ...createRequests(pool),
    async stopAll(reason: WorkerStopReason): Promise<readonly WorkerMemberView[]> {
      for (; ;) {
        const open = [...records.values()].filter(record => record.state === "exited" ? record.exit?.state === "pending" : record.held === undefined);
        if (open.length === 0) break;
        await Promise.all(open.map(record => record.state === "exited" ? awaitSettlement(record.settled) : escalate(pool, record, reason, false)));
      }
      const stops = [...records.values()].map(record => record.stopping);
      await Promise.all(stops.filter(stop => stop !== undefined));
      const views = Object.freeze([...records.values()].map(view));
      if (reason !== "shutdown") {
        const failures = takeStopFailures(reason);
        if (failures.length > 0) {
          requireStoppedPool(views);
          throw new AggregateError(failures, "worker stop reporting failed");
        }
      }
      return views;
    },
  });
}
export type WorkerPool = ReturnType<typeof createWorkerPool>;

export function requireStoppedPool(views: readonly WorkerMemberView[]): void {
  const unobserved = views.filter(view => view.state !== "exited" || view.held !== undefined || view.exit === undefined);
  if (unobserved.length !== 0) throw new WorkerPoolError("WORKER_EXIT_UNOBSERVED", { cause: unobserved.map(view => ({ workerId: view.member.workerId, pid: view.pid })) });
  if (views.some(view => view.exit?.settlement === "failed")) throw new WorkerPoolError("WORKER_EXIT_SETTLEMENT_FAILED");
}
