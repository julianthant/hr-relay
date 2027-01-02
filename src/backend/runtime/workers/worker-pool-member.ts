import { ERROR_CATALOG, type ErrorCatalogCode } from "../../../models/failures/error-catalog.js";
import type { WorkerDirective, WorkerSetupRefusalCode } from "../../../models/run/worker-control.js";
import type { JsonValue } from "../../../rules/validation/canonical-json.js";
import type { Clock } from "../../../rules/time/clock.js";
import type { BrowserSystemId } from "../../../rules/identity/ids.js";
import type { MonotonicDeadlineHandle, MonotonicDeadlineScheduler } from "../scheduling/deadline-scheduler.js";
import { WorkerChildMessageSchema, type WorkerActivity, type WorkerChildBrowserObservation, type WorkerParentMessage, type WorkerStopReason } from "./worker-messages.js";
import { WorkerIpcProtocolError } from "./worker-ipc-router.js";
import type { IdleWorker } from "./worker-pool-idle.js";
import { settleWorkerExit, type ExitSettlement } from "./worker-pool-settlement.js";

export interface WorkerPoolMember {
  readonly workflowId: string;
  readonly workerId: string;
  readonly ordinal: number;
  readonly poolIndex: number;
}

export interface WorkerProcessPort {
  readonly pid: number | undefined;
  send(message: WorkerParentMessage, callback: (error: Error | null) => void): void;

  kill(signal: "SIGTERM" | "SIGKILL" | undefined): boolean;
  wasForced?(): boolean;
  killFailure?(): unknown;
  disconnect(): void;
  onDisconnect(listener: () => void): void;
  onExit(listener: (code: number | null, signal: string | null) => void): void;
  reconcileExit?(fact: WorkerExitFact): Promise<void>;
  onError(listener: (error: Error) => void): void;
  onWorkerMessage(listener: (message: unknown) => void): void;
}
export type WorkerExitFact = Readonly<{
  readonly forced?: true | undefined;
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
  readonly browserSystems?: readonly BrowserSystemId[];
  readonly exit: (WorkerExitFact & { readonly settlement: "settled" | "failed" }) | undefined;
  readonly held: "exit-unobserved" | "kill-undelivered" | undefined;
}
export interface WorkerTarget {
  readonly workerId: string;
  readonly lifetimeId: string;
  readonly expectedVersion: number;
}
export class WorkerPoolError extends Error {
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
  readonly settleExit: (member: WorkerPoolMember, exit: WorkerExitFact) => void | Promise<void>;
  readonly clock: Clock;
  readonly scheduler: MonotonicDeadlineScheduler;
  readonly hasQueuedWork?: (workflowId: string) => boolean;
  readonly platform: NodeJS.Platform;
  readonly ids: Readonly<{ uuid(): string }>;
  readonly timeouts?: Partial<Readonly<{ readyMs: number; gracefulMs: number; sigtermMs: number; exitObservationMs: number; settlementMs: number }>>;
  readonly onChange?: (view: WorkerMemberView) => void;
  readonly onFault?: (member: WorkerPoolMember, error: unknown, pid?: number) => void;
  readonly onStopChannelClosed?: (member: WorkerPoolMember, error: unknown) => void;
}

interface PendingReply {
  resolve(result: JsonValue): void;
  reject(error: Error): void;
  timer: MonotonicDeadlineHandle;
}

export interface MemberRecord extends IdleWorker {
  readonly lifetimeId: string;
  readonly port: WorkerProcessPort;
  readonly startedAt: string;
  version: number;
  settling: boolean;
  readonly browsers: Map<string, WorkerChildBrowserObservation>;
  browserSystems: readonly BrowserSystemId[] | undefined;
  stopReason: WorkerStopReason | undefined;
  channelLost: boolean;
  failureCode: ErrorCatalogCode | undefined;
  setupRefusal: WorkerSetupRefusalCode | undefined;
  held: WorkerMemberView["held"];
  exit: ExitSettlement | undefined;
  readonly stopFailures: unknown[];
  readonly pending: Map<string, PendingReply>;
  requestSequence: number;
  timers: MonotonicDeadlineHandle[];
  stopping: Promise<void> | undefined;
  readonly exited: Promise<void>;
  resolveExited(): void;
  readonly settled: Promise<void>;
  resolveSettled(): void;
  ready: ((error: Error | undefined) => void) | undefined;
}

export function view(record: MemberRecord): WorkerMemberView {
  const exit = record.exit;
  return Object.freeze({
    member: record.member, lifetimeId: record.lifetimeId, version: record.version, state: record.state, directive: record.directive, pid: record.port.pid,
    startedAt: record.startedAt, activity: record.activity, browsers: Object.freeze([...record.browsers.values()]), held: record.held,
    exit: exit === undefined || exit.state === "pending" ? undefined : { ...exit.fact, settlement: exit.state },
    ...(record.browserSystems === undefined ? {} : { browserSystems: record.browserSystems }),
  });
}

export function exitFact(record: MemberRecord): WorkerExitFact & { settlement: "settled" } {
  if (record.exit === undefined || record.exit.state === "pending" || record.held !== undefined) throw new WorkerPoolError("WORKER_EXIT_UNOBSERVED");
  if (record.exit.state === "failed") throw new WorkerPoolError("WORKER_EXIT_SETTLEMENT_FAILED", { cause: record.exit.cause });
  return { ...record.exit.fact, settlement: "settled" };
}

export function settle(deps: WorkerPoolDependencies, record: MemberRecord, fact: WorkerExitFact): Promise<ExitSettlement> {
  return settleWorkerExit(fact, record.port, () => deps.settleExit(record.member, fact));
}

export const cancelTimers = (record: MemberRecord): void => { for (const timer of record.timers) timer.cancel(); record.timers = []; };
const directiveOf = (result: JsonValue): WorkerDirective | undefined => {
  if (typeof result !== "object" || result === null || Array.isArray(result) || !("directive" in result)) return undefined;
  return result.directive === "run" || result.directive === "pause" ? result.directive : undefined;
};
export const rejectPending = (record: MemberRecord, error: Error): void => {
  for (const pending of record.pending.values()) { pending.timer.cancel(); pending.reject(error); }
  record.pending.clear();
};

export function observeMember(deps: WorkerPoolDependencies, record: MemberRecord): void {
  record.version += 1;
  try { deps.onChange?.(view(record)); }
  catch (error) {
    try { deps.onFault?.(record.member, error, record.port.pid); }
    catch (failure) {
      if (record.stopping === undefined) throw failure;
      record.stopFailures.push(new AggregateError([error, failure], "worker stop observation failed", { cause: error }));
    }
  }
}

function receiveReady(pool: MessagePorts, record: MemberRecord, message: Extract<ReturnType<typeof WorkerChildMessageSchema.parse>, { kind: "worker-ready" }>) {
  const { deps, fault, changed, refreshIdle } = pool;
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
  refreshIdle(record.member.workflowId);
  record.ready?.(undefined); record.ready = undefined;
}

interface MessagePorts {
  deps: WorkerPoolDependencies;
  fault: (record: MemberRecord, error: unknown, immediate?: boolean) => void;
  changed: (record: MemberRecord) => void;
  refreshIdle: (workflowId: string) => void;
}

export function receive(pool: MessagePorts, record: MemberRecord, raw: unknown): void {
  const { fault, changed, refreshIdle } = pool;
  if (record.state === "exited") return;
  const parsed = WorkerChildMessageSchema.safeParse(raw);
  if (!parsed.success) {
    record.port.disconnect();
    fault(record, new WorkerIpcProtocolError(typeof raw === "object" && raw !== null && "kind" in raw ? String(raw.kind) : "invalid"), true);
    return;
  }
  const message = parsed.data;
  if (message.kind === "worker-ready") {
    receiveReady(pool, record, message);
  } else if (message.kind === "worker-activity") {
    record.activity = message.activity; changed(record);
    refreshIdle(record.member.workflowId);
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
    receiveReply(pool, record, message);
  }
}

function receiveReply({ deps, changed, refreshIdle }: MessagePorts, record: MemberRecord,
  message: Extract<ReturnType<typeof WorkerChildMessageSchema.parse>, { requestId: string }>) {
  const pending = record.pending.get(message.requestId);
  if (pending === undefined) { deps.onFault?.(record.member, new WorkerPoolError("WORKER_REQUEST_TIMED_OUT"), record.port.pid); return; }
  record.pending.delete(message.requestId); pending.timer.cancel();
  if (message.outcome.state === "done") {
    const directive = directiveOf(message.outcome.result);
    if (directive !== undefined) { record.directive = directive; changed(record); }
    pending.resolve(message.outcome.result);
  } else pending.reject(new WorkerPoolError(message.outcome.code));
  refreshIdle(record.member.workflowId);
}
