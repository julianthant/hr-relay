import { ERROR_CATALOG, type ErrorCatalogCode } from "../../../models/failures/error-catalog.js";
import type { WorkerSetupRefusalCode } from "../../../models/run/worker-control.js";
import type { JsonValue } from "../../../rules/validation/canonical-json.js";
import type { Clock } from "../../../rules/time/clock.js";
import { IsoInstantSchema, type BrowserSystemId } from "../../../rules/identity/ids.js";
import type { MonotonicDeadlineHandle, MonotonicDeadlineScheduler } from "../scheduling/deadline-scheduler.js";
import { WorkerChildMessageSchema, type WorkerActivity, type WorkerChildBrowserObservation, type WorkerControlRequest,
  type WorkerDirective, type WorkerParentMessage, type WorkerStopReason } from "./worker-messages.js";
import { isWorkerIpcChannelClosed, WorkerIpcProtocolError } from "./worker-ipc-router.js";

export interface WorkerPoolMember {
  readonly workflowId: string;
  readonly workerId: string;
  readonly ordinal: number;
  readonly poolIndex: number;
}

/** The pool's view of one spawned OS process; composition binds it to a ChildProcess and the pipe's IPC router. */
export interface WorkerProcessPort {
  readonly pid: number | undefined;
  send(message: WorkerParentMessage, callback: (error: Error | null) => void): void;
  /** `undefined` on Windows, where the only kill is TerminateProcess. */
  kill(signal: "SIGTERM" | "SIGKILL" | undefined): boolean;
  disconnect(): void;
  onDisconnect(listener: () => void): void;
  onExit(listener: (code: number | null, signal: string | null) => void): void;
  reconcileExit?(fact: WorkerExitFact): Promise<void>;
  onError(listener: (error: Error) => void): void;
  onWorkerMessage(listener: (message: unknown) => void): void;
}

export type WorkerExitFact = Readonly<{
  readonly code: number | null;
  readonly signal: string | null;
  readonly at: string;
}> & Readonly<
  | { outcome: "stopped"; reason?: WorkerStopReason }
  | { outcome: "crashed"; failureCode?: ErrorCatalogCode }
  | { outcome: "setup-refused"; failureCode: WorkerSetupRefusalCode }
>;

export interface WorkerMemberView {
  readonly member: WorkerPoolMember;
  readonly lifetimeId: string;
  readonly version: number;
  readonly state: "starting" | "running" | "stopping" | "exited";
  readonly directive: WorkerDirective;
  readonly pid: number | undefined;
  readonly startedAt: string;
  readonly activity: WorkerActivity | undefined;
  readonly browsers: readonly WorkerChildBrowserObservation[];
  /** The descriptor's browser systems, as the child reported them when ready. */
  readonly browserSystems?: readonly BrowserSystemId[];
  readonly exit: (WorkerExitFact & { readonly settlement: "settled" | "failed" }) | undefined;
  /** A stop whose OS exit was not observed in time, or whose kill could not be delivered; no replacement may start. */
  readonly held: "exit-unobserved" | "kill-undelivered" | undefined;
}

export interface WorkerTarget {
  readonly workerId: string;
  readonly lifetimeId: string;
  readonly expectedVersion: number;
}

export const WORKER_READY_TIMEOUT_MS = 60_000;
export const WORKER_GRACEFUL_STOP_TIMEOUT_MS = 120_000;
export const WORKER_SIGTERM_TIMEOUT_MS = 30_000;
export const WORKER_EXIT_OBSERVATION_TIMEOUT_MS = 5_000;
export const WORKER_IDLE_TIMEOUT_MS = 5 * 60_000;
const EXCESS_IDLE_TIMEOUT_MS = 30_000;

export class WorkerPoolError extends Error {
  /** Value-free supervisor facts for the fault line: the child pid and, for an identity mismatch, the first field that differed. */
  readonly detail: Readonly<{ pid?: number; field?: string }>;
  constructor(readonly code: ErrorCatalogCode, options?: ErrorOptions & { detail?: Readonly<{ pid?: number; field?: string }> }) {
    super(ERROR_CATALOG[code].text, options); this.name = "WorkerPoolError"; this.detail = options?.detail ?? {};
  }
}

export class WorkerSetupRefusedError extends WorkerPoolError {
  constructor(override readonly code: WorkerSetupRefusalCode) {
    super(code);
    this.name = "WorkerSetupRefusedError";
  }
}

export interface WorkerPoolDependencies {
  readonly profileId: string;
  readonly sessionGeneration: number;
  readonly spawn: (member: WorkerPoolMember) => WorkerProcessPort;
  /** Settles the runs and leases of a process that existed; runs once per exit and again only on an explicit retry. */
  readonly settleExit: (member: WorkerPoolMember, exit: WorkerExitFact) => void | Promise<void>;
  readonly clock: Clock;
  readonly scheduler: MonotonicDeadlineScheduler;
  /** Retain a runnable worker while admitted work may still be waiting for a claim. */
  readonly hasQueuedWork?: (workflowId: string) => boolean;
  readonly platform: NodeJS.Platform;
  readonly ids: Readonly<{ uuid(): string }>;
  readonly timeouts?: Partial<Readonly<{ readyMs: number; gracefulMs: number; sigtermMs: number; exitObservationMs: number }>>;
  readonly onChange?: (view: WorkerMemberView) => void;
  readonly onFault?: (member: WorkerPoolMember, error: unknown, pid?: number) => void;
  /** A stop send that failed only because the member's channel had closed and its exit was observed. */
  readonly onStopChannelClosed?: (member: WorkerPoolMember, error: unknown) => void;
}

interface PendingReply {
  resolve(result: JsonValue): void;
  reject(error: Error): void;
  timer: MonotonicDeadlineHandle;
}

type ExitSettlement = Readonly<{ fact: WorkerExitFact }> & Readonly<
  | { state: "pending" | "settled" }
  | { state: "failed"; cause: unknown }
>;

interface MemberRecord {
  readonly member: WorkerPoolMember;
  readonly lifetimeId: string;
  readonly port: WorkerProcessPort;
  readonly startedAt: string;
  version: number;
  state: WorkerMemberView["state"];
  directive: WorkerDirective;
  /** Set for the whole settlement retry, before its await, so a second start cannot spawn. */
  settling: boolean;
  activity: WorkerActivity | undefined;
  readonly browsers: Map<string, WorkerChildBrowserObservation>;
  browserSystems: readonly BrowserSystemId[] | undefined;
  stopReason: WorkerStopReason | undefined;
  failureCode: ErrorCatalogCode | undefined;
  setupRefusal: WorkerSetupRefusalCode | undefined;
  held: WorkerMemberView["held"];
  exit: ExitSettlement | undefined;
  readonly stopFailures: unknown[];
  readonly pending: Map<string, PendingReply>;
  requestSequence: number;
  timers: MonotonicDeadlineHandle[];
  idleSince: number | undefined;
  idleTimer: MonotonicDeadlineHandle | undefined;
  stopping: Promise<void> | undefined;
  /** Resolves when the OS exit is observed or the bounded observation window closes. */
  readonly exited: Promise<void>;
  resolveExited(): void;
  /** Resolves only when the first settlement of an observed OS exit has finished. */
  readonly settled: Promise<void>;
  resolveSettled(): void;
  ready: ((error: Error | undefined) => void) | undefined;
}

async function settleWorkerExit(deps: WorkerPoolDependencies, record: MemberRecord, fact: WorkerExitFact): Promise<ExitSettlement> {
  try {
    if (record.port.reconcileExit !== undefined) await record.port.reconcileExit(fact);
    await deps.settleExit(record.member, fact);
    return { fact, state: "settled" };
  } catch (cause) { return { fact, state: "failed", cause }; }
}

export function createWorkerPool(deps: WorkerPoolDependencies) {
  const timeouts = { readyMs: WORKER_READY_TIMEOUT_MS, gracefulMs: WORKER_GRACEFUL_STOP_TIMEOUT_MS,
    sigtermMs: WORKER_SIGTERM_TIMEOUT_MS, exitObservationMs: WORKER_EXIT_OBSERVATION_TIMEOUT_MS, ...deps.timeouts };
  const records = new Map<string, MemberRecord>();
  const pendingWakes = new Set<string>();
  const at = () => IsoInstantSchema.parse(deps.clock.now().toISOString());
  const after = (ms: number, run: () => void): MonotonicDeadlineHandle => deps.scheduler.schedule(deps.clock.monotonicMs() + ms, run);

  const view = (record: MemberRecord): WorkerMemberView => {
    const exit = record.exit;
    return Object.freeze({
      member: record.member, lifetimeId: record.lifetimeId, version: record.version, state: record.state, directive: record.directive, pid: record.port.pid,
      startedAt: record.startedAt, activity: record.activity, browsers: Object.freeze([...record.browsers.values()]), held: record.held,
      exit: exit === undefined || exit.state === "pending" ? undefined : { ...exit.fact, settlement: exit.state },
      ...(record.browserSystems === undefined ? {} : { browserSystems: record.browserSystems }),
    });
  };
  const changed = (record: MemberRecord): void => {
    record.version += 1;
    try { deps.onChange?.(view(record)); }
    catch (error) {
      try { deps.onFault?.(record.member, error, record.port.pid); }
      catch (failure) {
        if (record.stopping === undefined) throw failure;
        record.stopFailures.push(new AggregateError([error, failure], "worker stop observation failed", { cause: error }));
      }
    }
  };
  const cancelTimers = (record: MemberRecord): void => { for (const timer of record.timers) timer.cancel(); record.timers = []; };
  const cancelIdleTimer = (record: MemberRecord): void => { record.idleTimer?.cancel(); record.idleTimer = undefined; };

  // The OS exit event is the only proof of death; nothing else moves a spawned member to exited.
  const onExit = async (record: MemberRecord, code: number | null, signal: string | null): Promise<void> => {
    const identity = { code, signal, at: at() };
    const fact: WorkerExitFact = record.stopping !== undefined
      ? { ...identity, outcome: "stopped", ...(record.stopReason === undefined ? {} : { reason: record.stopReason }) }
      : record.setupRefusal !== undefined && code === 1 && signal === null
        ? { ...identity, outcome: "setup-refused", failureCode: record.setupRefusal }
        : { ...identity, outcome: "crashed", ...(record.failureCode === undefined ? {} : { failureCode: record.failureCode }) };
    record.state = "exited";
    record.held = undefined;
    record.exit = { fact, state: "pending" };
    cancelTimers(record);
    refreshIdleTimers(record.member.workflowId);
    rejectPending(record, new WorkerPoolError("WORKER_EXITED"));
    record.ready?.(fact.outcome === "setup-refused" ? new WorkerSetupRefusedError(fact.failureCode) : new WorkerPoolError("WORKER_EXITED"));
    record.ready = undefined;
    record.resolveExited();
    try {
      changed(record);
    } finally {
      const exit = record.exit = await settleWorkerExit(deps, record, fact);
      try { if (exit.state === "failed") deps.onFault?.(record.member, exit.cause, record.port.pid); }
      finally { changed(record); }
    }
  };

  const observeExit = (record: MemberRecord): void => {
    record.timers.push(after(timeouts.exitObservationMs, () => {
      if (record.state === "exited") return;
      record.held ??= "exit-unobserved";
      changed(record);
      record.resolveExited();
    }));
  };
  const kill = (record: MemberRecord, signal: "SIGTERM" | "SIGKILL"): void => {
    if (record.state === "exited") return;
    if (!record.port.kill(deps.platform === "win32" ? undefined : signal)) { record.held = "kill-undelivered"; changed(record); }
  };

  // A child that already exited closes its channel before its exit event arrives; that send failure is the stop's expected end once the exit is seen.
  const sendStop = async (record: MemberRecord, reason: WorkerStopReason): Promise<void> => {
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
        const deadline = after(remaining, () => sent.resolve(timeout));
        try { error = await sent.promise; } finally { deadline.cancel(); }
      } else error = timeout;
    }
    if (error === null) return;
    if (isWorkerIpcChannelClosed(error)) {
      if (record.state !== "exited") {
        const observed = Promise.withResolvers<void>();
        const window = after(timeouts.exitObservationMs, observed.resolve);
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
  };

  /** Bounded escalation; resolves when the OS exit is observed or the observation window closes. */
  const escalate = (record: MemberRecord, reason: WorkerStopReason, immediate: boolean): Promise<void> => {
    if (record.stopping !== undefined) return record.stopping;
    if (record.state === "exited") return record.exited;
    record.stopReason = reason;
    record.state = "stopping";
    record.stopping = record.exited;
    refreshIdleTimers(record.member.workflowId);
    changed(record);
    const lastResort = (): void => { kill(record, "SIGKILL"); observeExit(record); };
    if (immediate) { lastResort(); return record.stopping; }
    const reported = sendStop(record, reason).catch((error: unknown) => { record.stopFailures.push(error); });
    record.stopping = Promise.all([record.exited, reported]).then(() => undefined);
    record.timers.push(after(timeouts.gracefulMs, () => {
      if (deps.platform === "win32") { lastResort(); return; }
      kill(record, "SIGTERM");
      record.timers.push(after(timeouts.sigtermMs, lastResort));
    }));
    return record.stopping;
  };

  const fault = (record: MemberRecord, error: unknown, immediate = record.state === "starting"): void => {
    deps.onFault?.(record.member, error, record.port.pid);
    if (immediate && record.stopping !== undefined && record.state !== "exited") { kill(record, "SIGKILL"); observeExit(record); return; }
    void escalate(record, "fault", immediate);
  };

  const receive = (record: MemberRecord, raw: unknown): void => {
    if (record.state === "exited") return;
    const parsed = WorkerChildMessageSchema.safeParse(raw);
    if (!parsed.success) {
      record.port.disconnect();
      fault(record, new WorkerIpcProtocolError(typeof raw === "object" && raw !== null && "kind" in raw ? String(raw.kind) : "invalid"), true);
      return;
    }
    const message = parsed.data;
    if (message.kind === "worker-ready") {
      const field = record.state !== "starting" || record.setupRefusal !== undefined ? "state" : message.workerId !== record.member.workerId ? "workerId"
        : message.pid !== record.port.pid ? "pid" : message.profileId !== deps.profileId ? "profileId"
          : message.sessionGeneration !== deps.sessionGeneration ? "sessionGeneration" : undefined;
      if (field !== undefined) {
        const error = new WorkerPoolError("WORKER_IDENTITY_MISMATCH", { detail: { ...(record.port.pid === undefined ? {} : { pid: record.port.pid }), field } });
        record.ready?.(error); record.ready = undefined;
        fault(record, error);
        return;
      }
      record.activity = message.activity;
      record.browserSystems = Object.freeze(message.browserSystems);
      record.directive = message.activity.state === "paused" ? "pause" : "run";
      record.state = "running";
      cancelTimers(record); changed(record);
      refreshIdleTimers(record.member.workflowId);
      record.ready?.(undefined); record.ready = undefined;
    } else if (message.kind === "worker-activity") {
      record.activity = message.activity; changed(record);
      refreshIdleTimers(record.member.workflowId);
    } else if (message.kind === "worker-browser") {
      if (message.observation.health === "closed") record.browsers.delete(message.observation.sessionId);
      else record.browsers.set(message.observation.sessionId, message.observation);
      changed(record);
    } else if (message.kind === "worker-failed") {
      record.failureCode = message.code;
    } else if (message.kind === "worker-setup-refused") {
      if (record.state !== "starting" || record.setupRefusal !== undefined) {
        fault(record, new WorkerIpcProtocolError(message.kind));
        return;
      }
      record.setupRefusal = message.code;
    } else {
      const pending = record.pending.get(message.requestId);
      if (pending === undefined) { deps.onFault?.(record.member, new WorkerPoolError("WORKER_REQUEST_TIMED_OUT"), record.port.pid); return; }
      record.pending.delete(message.requestId); pending.timer.cancel();
      if (message.outcome.state === "done") {
        const directive = directiveOf(message.outcome.result);
        if (directive !== undefined) { record.directive = directive; changed(record); }
        pending.resolve(message.outcome.result);
      } else pending.reject(new WorkerPoolError(message.outcome.code));
      refreshIdleTimers(record.member.workflowId);
    }
  };

  const directiveOf = (result: JsonValue): WorkerDirective | undefined => {
    if (typeof result !== "object" || result === null || Array.isArray(result) || !("directive" in result)) return undefined;
    return result.directive === "run" || result.directive === "pause" ? result.directive : undefined;
  };
  const rejectPending = (record: MemberRecord, error: Error): void => {
    for (const pending of record.pending.values()) { pending.timer.cancel(); pending.reject(error); }
    record.pending.clear();
  };
  const awaitReply = (record: MemberRecord, message: Extract<WorkerParentMessage, { requestId: string }>, deadlineMs: number): Promise<JsonValue> =>
    new Promise((resolve, reject) => {
      const timer = after(deadlineMs, () => {
        if (record.pending.delete(message.requestId)) reject(new WorkerPoolError("WORKER_REQUEST_TIMED_OUT"));
        refreshIdleTimers(record.member.workflowId);
      });
      record.pending.set(message.requestId, { resolve, reject, timer });
      refreshIdleTimers(record.member.workflowId);
      record.port.send(message, error => {
        if (error === null || !record.pending.delete(message.requestId)) return;
        timer.cancel();
        reject(error);
        fault(record, error);
      });
    });

  const current = (target: WorkerTarget): MemberRecord => {
    const record = records.get(target.workerId);
    if (record === undefined || record.lifetimeId !== target.lifetimeId || record.version !== target.expectedVersion) throw new WorkerPoolError("WORKER_TARGET_STALE");
    return record;
  };
  const exitFact = (record: MemberRecord): WorkerExitFact & { settlement: "settled" } => {
    if (record.exit === undefined || record.exit.state === "pending" || record.held !== undefined) throw new WorkerPoolError("WORKER_EXIT_UNOBSERVED");
    if (record.exit.state === "failed") throw new WorkerPoolError("WORKER_EXIT_SETTLEMENT_FAILED", { cause: record.exit.cause });
    return { ...record.exit.fact, settlement: "settled" };
  };

  const takeStopFailures = (reason: WorkerStopReason): unknown[] => [...records.values()]
    .filter(record => record.stopReason === reason).flatMap(record => record.stopFailures.splice(0));

  const stopRecord = async (record: MemberRecord, reason: WorkerStopReason): Promise<WorkerExitFact> => {
    const ownsStop = record.state !== "exited" && record.stopping === undefined;
    if (record.state !== "exited") await escalate(record, reason, false);
    // Escalation proves only OS exit. A stop also needs the exit settlement.
    if (record.state === "exited") await record.settled;
    const fact = exitFact(record);
    if (ownsStop && record.stopFailures.length) throw new AggregateError(record.stopFailures.splice(0), "worker stop reporting failed");
    return fact;
  };

  function refreshIdleTimers(workflowId: string): void {
    const now = deps.clock.monotonicMs();
    const idle = [...records.values()].filter(record => {
      if (record.member.workflowId !== workflowId) return false;
      cancelIdleTimer(record);
      if (record.state !== "running" || record.pending.size > 0 || (record.activity?.state !== "idle" && record.activity?.state !== "paused")) {
        record.idleSince = undefined;
        return false;
      }
      record.idleSince ??= now;
      return true;
    });
    // Keep the most recently idle worker that can claim work. Each deadline belongs to its current lifetime.
    idle.sort((a, b) => Number(b.directive === "run") - Number(a.directive === "run") || (b.idleSince ?? now) - (a.idleSince ?? now));
    for (const [index, record] of idle.entries()) {
      const deadline = (record.idleSince ?? now) + (index === 0 ? WORKER_IDLE_TIMEOUT_MS : EXCESS_IDLE_TIMEOUT_MS);
      record.idleTimer = deps.scheduler.schedule(deadline, () => {
        try {
          if (index === 0 && record.directive === "run" && deps.hasQueuedWork?.(workflowId)) {
            record.idleSince = undefined;
            refreshIdleTimers(workflowId);
            return;
          }
          void stopRecord(record, "idle").catch((error: unknown) => { deps.onFault?.(record.member, error, record.port.pid); });
        } catch (error) { deps.onFault?.(record.member, error, record.port.pid); }
      });
    }
  }

  return Object.freeze({
    takeShutdownStopFailures: (): readonly unknown[] => takeStopFailures("shutdown"),
    snapshot(): readonly WorkerMemberView[] { return Object.freeze([...records.values()].map(view)); },

    wakeForWork(workflowId: string): void {
      if (pendingWakes.has(workflowId)) return;
      pendingWakes.add(workflowId);
      queueMicrotask(() => {
        pendingWakes.delete(workflowId);
        for (const record of records.values()) {
          // Activity messages can trail a worker's return to idle. The child decides when it can claim.
          if (record.member.workflowId !== workflowId || record.state !== "running" || record.directive !== "run") continue;
          record.idleSince = undefined;
          const report = (error: unknown): void => { if (error !== null) deps.onFault?.(record.member, error, record.port.pid); };
          try { record.port.send({ kind: "worker-work-available" }, report); }
          catch (error) { report(error); }
        }
        refreshIdleTimers(workflowId);
      });
    },

    async start(member: WorkerPoolMember): Promise<WorkerMemberView> {
      const exiting = records.get(member.workerId);
      // An observed exit stays reserved until its first settlement finishes; a failure stays the member's refusal.
      if (exiting?.exit?.state === "pending") {
        await exiting.settled;
        exitFact(exiting);
      }
      const prior = records.get(member.workerId);
      if (prior !== undefined && (prior.state !== "exited" || prior.settling)) throw new WorkerPoolError(prior.held === undefined ? "WORKER_ALREADY_RUNNING" : "WORKER_EXIT_UNOBSERVED");
      if (prior?.exit?.state === "failed") {
        prior.settling = true;
        try { prior.exit = await settleWorkerExit(deps, prior, prior.exit.fact); exitFact(prior); changed(prior); }
        catch (error) { prior.settling = false; throw error; }
      }
      // A settled prior stays reserved until its replacement is published, so a start from onChange cannot spawn twice.
      let port: WorkerProcessPort;
      try { port = deps.spawn(member); }
      catch (error) { if (prior !== undefined) prior.settling = false; throw error; }
      const exited = Promise.withResolvers<void>(), settled = Promise.withResolvers<void>();
      const record: MemberRecord = { member, lifetimeId: deps.ids.uuid(), port, startedAt: at(), version: 0, state: "starting", directive: "run", settling: false,
        activity: undefined, browsers: new Map(), browserSystems: undefined, stopReason: undefined, failureCode: undefined, setupRefusal: undefined, held: undefined, exit: undefined, stopFailures: [],
        pending: new Map(), requestSequence: 0, timers: [], idleSince: undefined, idleTimer: undefined, stopping: undefined, exited: exited.promise, resolveExited: exited.resolve,
        settled: settled.promise, resolveSettled: settled.resolve, ready: undefined };
      records.set(member.workerId, record);
      const readiness = new Promise<Error | undefined>(resolve => { record.ready = resolve; });
      if (port.pid === undefined) {
        // Only a spawn the OS refused has no pid; that process never existed, so it claimed nothing.
        const failure = await new Promise<Error>(resolve => { port.onError(resolve); });
        cancelTimers(record);
        record.state = "exited";
        record.exit = { fact: { code: null, signal: null, at: at(), outcome: "crashed" }, state: "settled" };
        changed(record); record.resolveSettled(); record.resolveExited();
        throw new WorkerPoolError("WORKER_START_FAILED", { cause: failure });
      }
      port.onExit((code, signal) => {
        if (record.state === "exited") return;
        void onExit(record, code, signal).catch((error: unknown) => { record.stopFailures.push(error); }).finally(() => { record.resolveSettled(); });
      });
      port.onDisconnect(() => { if (record.state !== "exited") rejectPending(record, new WorkerPoolError("WORKER_EXITED")); });
      port.onError(error => { if (record.state !== "exited") fault(record, error); });
      port.onWorkerMessage(raw => { receive(record, raw); });
      record.timers.push(after(timeouts.readyMs, () => {
        if (record.state !== "starting") return;
        const error = new WorkerPoolError("WORKER_START_TIMED_OUT", { detail: record.port.pid === undefined ? {} : { pid: record.port.pid } });
        record.ready?.(error); record.ready = undefined;
        void escalate(record, "fault", true);
      }));
      changed(record);
      const failure = await readiness;
      if (failure === undefined) return view(record);
      await record.exited;
      if (record.held !== undefined) throw new WorkerPoolError("WORKER_EXIT_UNOBSERVED", { cause: failure });
      await record.settled;
      throw failure;
    },

    async stop(target: WorkerTarget, reason: WorkerStopReason): Promise<WorkerExitFact> {
      return await stopRecord(current(target), reason);
    },

    waitForIdleStop(workerId: string): Promise<void> | undefined {
      const record = records.get(workerId);
      return record?.stopReason === "idle" ? record.stopping : undefined;
    },

    async request(target: WorkerTarget, request: WorkerControlRequest, deadlineMs: number): Promise<JsonValue> {
      const record = current(target);
      if (record.state !== "running") throw new WorkerPoolError(record.state === "exited" ? "WORKER_EXITED" : "WORKER_BUSY");
      return await awaitReply(record, { kind: "worker-request", requestId: deps.ids.uuid(), sequence: ++record.requestSequence, sentAt: at(), deadlineMs, request }, deadlineMs);
    },

    async pause(target: WorkerTarget): Promise<WorkerMemberView> {
      const record = current(target);
      if (record.state !== "running") throw new WorkerPoolError(record.state === "exited" ? "WORKER_EXITED" : "WORKER_BUSY");
      await awaitReply(record, { kind: "worker-pause", requestId: deps.ids.uuid(), sequence: ++record.requestSequence }, timeouts.readyMs);
      return view(record);
    },

    async resume(target: WorkerTarget): Promise<WorkerMemberView> {
      const record = current(target);
      if (record.state !== "running") throw new WorkerPoolError(record.state === "exited" ? "WORKER_EXITED" : "WORKER_BUSY");
      await awaitReply(record, { kind: "worker-resume", requestId: deps.ids.uuid(), sequence: ++record.requestSequence }, timeouts.readyMs);
      return view(record);
    },

    /** Stops every member that has not exited, waits for any first exit settlement, and waits only within each member's bounded escalation. */
    async stopAll(reason: WorkerStopReason): Promise<readonly WorkerMemberView[]> {
      // Sweep until quiet: a Start that was waiting on a first settlement may publish a member mid-shutdown.
      for (;;) {
        const open = [...records.values()].filter(record => record.state === "exited" ? record.exit?.state === "pending" : record.held === undefined);
        if (open.length === 0) break;
        await Promise.all(open.map(record => record.state === "exited" ? record.settled : escalate(record, reason, false)));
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

/** Refuses unless every member's exit was observed and settled; shutdown, logout and account switch require it. */
export function requireStoppedPool(views: readonly WorkerMemberView[]): void {
  const unobserved = views.filter(view => view.state !== "exited" || view.held !== undefined || view.exit === undefined);
  if (unobserved.length !== 0) throw new WorkerPoolError("WORKER_EXIT_UNOBSERVED", { cause: unobserved.map(view => ({ workerId: view.member.workerId, pid: view.pid })) });
  if (views.some(view => view.exit?.settlement === "failed")) throw new WorkerPoolError("WORKER_EXIT_SETTLEMENT_FAILED");
}
