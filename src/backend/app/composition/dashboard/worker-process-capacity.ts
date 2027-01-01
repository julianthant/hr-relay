import type { ErrorCatalogCode } from "../../../../models/failures/error-catalog.js";
import type { RunRecord } from "../../../../models/run/record.js";
import { WorkerControlRefusal, type WorkerSetupRefusalCode } from "../../../../models/run/worker-control.js";
import { workerPoolMember } from "../../../../models/run/worker-slot.js";
import { PlannedWorkerCountSchema } from "../../../../rules/commands/commands.js";
import { PreflightAdmissionRefusal } from "../../../../rules/preflight/preflight-admission.js";
import type { SubmittedStart } from "../../../runs/commands/run-worker-capacity.js";
import type { WorkerPoolRuntimeSeam } from "../../../runs/commands/worker-pool-commands.js";
import { recordWorkerLaunchTimeout } from "../../../runtime/workers/worker-admission-refusal.js";
import { WorkerPoolError, WorkerSetupRefusedError, type WorkerMemberView } from "../../../runtime/workers/worker-pool.js";
import { isSignInHoldCode } from "../../../runtime/workers/worker-sign-in-hold.js";
import { cancelSignInHeldRuns, type SignInHoldCancellationInput } from "../../../runs/lifecycle/sign-in-hold-cancellation.js";
import type { AuthorityDatabase } from "../../../storage/sqlite/authority-database.js";
import { authenticateDescendantHome } from "../../../storage/sqlite/delegation-authority.js";
import { cancelledAnswerWorkflows } from "../../../runs/commands/cancelled-save-demand.js";
import { coldPreflightRecheckPort, RunRecordService } from "../../../runs/lifecycle/run-record-service.js";
import { parkedStartupError, settledWorkerCause, WorkerLaunchTimeoutRefusal, type trackWorkerStarts } from "./worker-process-start.js";

type ColdCapacityLifecycle = SignInHoldCancellationInput["lifecycle"] & ReturnType<typeof coldPreflightRecheckPort> & { failedLaunch: ReturnType<typeof RunRecordService.failedLaunchPort> };

export function coldCapacityLifecycle(service: RunRecordService): ColdCapacityLifecycle {
  return Object.freeze({ transition: service.transition.bind(service), ...coldPreflightRecheckPort(service), failedLaunch: RunRecordService.failedLaunchPort(service) });
}

interface DemandInput extends SignInHoldCancellationInput {
  readonly pendingRechecks: Map<string, { candidates: readonly RunRecord[]; cause: unknown }>;
  readonly maxWorkers: number;
  readonly pool: ReturnType<typeof trackWorkerStarts>;
  readonly waiting: Set<string>;
  readonly preflight: () => Promise<void>;
  readonly signal: AbortSignal;
  readonly lifecycle: ColdCapacityLifecycle;
  readonly ensure: WorkerPoolRuntimeSeam["ensure"];
}

export function openWorkerSlots(maxWorkers: number, views: readonly WorkerMemberView[]): number {
  return maxWorkers - views.filter(view => view.state !== "exited" || view.exit === undefined).length;
}

export function claimFailure(view: WorkerMemberView | undefined, admittedSince?: (at: string) => boolean): ErrorCatalogCode | undefined {
  const exit = view?.exit;
  if (exit?.outcome !== "crashed") return undefined;
  const code = exit.failureCode;
  if (code === "RUN_READ_UNAVAILABLE" || code === "OCR_PUBLICATION_REFUSED") return code;
  return isSignInHoldCode(code) && admittedSince?.(exit.at) !== true ? code : undefined;
}

function runnableRuns(input: DemandInput, workflowId: string): readonly RunRecord[] {
  const authority = input.database.authority;
  return input.database.withAuthorityReadSnapshot(() => authority.runs.listNonTerminal().filter(run => isRunnable(authority, run, workflowId)));
}

function cancelledAnswerDemand(input: DemandInput, workflowId: string): boolean {
  return input.database.withAuthorityReadSnapshot(() => cancelledAnswerWorkflows(input.database.authority, input.clock.now().toISOString()).includes(workflowId));
}

function demandCount(input: DemandInput, workflowId: string): number {
  return runnableRuns(input, workflowId).length + (cancelledAnswerDemand(input, workflowId) ? 1 : 0);
}

function admittedAfter(runs: readonly RunRecord[], at: string): boolean {
  return runs.some(run => Date.parse(run.envelope.enqueuedAt) > Date.parse(at));
}

function isRunnable(authority: AuthorityDatabase["authority"], run: RunRecord, workflowId: string): boolean {
  return run.lifecycle.state === "queued" && run.pause === undefined
    && authenticateDescendantHome(authority, run, workflowId)
    && authority.dependencies.readiness(run.envelope.runId, run.cancelRequested === true ? "cancel" : "join").state === "ready";
}

function available(input: DemandInput, workflowId: string) {
  const authority = input.database.authority;
  const slots = authority.workerSlots.active(workflowId);
  const snapshot = input.pool.snapshot();
  const views = new Map(snapshot.map(view => [view.member.workerId, view]));
  const candidates = slots.filter(slot => !slot.paused);
  const free = candidates.filter(slot => {
    const view = views.get(slot.workerId);
    return view?.state === "starting" || view?.state === "running" && view.directive === "run"
      && view.activity?.state === "idle" && authority.runs.listByWorker(slot.workerId).length === 0;
  }).length;
  const exited = candidates.filter(slot => {
    const view = views.get(slot.workerId);
    return view === undefined || view.state === "exited" && view.exit !== undefined
      && !(view.exit.outcome === "stopped" && view.exit.reason === "remove");
  });
  const runnable = runnableRuns(input, workflowId);
  const admittedSince = (at: string): boolean => admittedAfter(runnable, at);
  const stopped = exited.filter(slot => claimFailure(views.get(slot.workerId), admittedSince) === undefined);
  const held = exited.flatMap(slot => claimFailure(views.get(slot.workerId), admittedSince) ?? []);
  const closing = candidates.filter(slot => {
    const view = views.get(slot.workerId);
    return view?.state === "exited" && view.exit === undefined
      || view?.state === "stopping" && input.pool.waitForIdleStop(slot.workerId) !== undefined;
  }).length;
  return { runnable, size: slots.length, shortfall: Math.max(0, demandCount(input, workflowId) - free), stopped, held, closing, open: openWorkerSlots(input.maxWorkers, snapshot) };
}

function running(input: DemandInput, workflowId: string): boolean {
  return input.pool.snapshot().some(view => view.member.workflowId === workflowId && (view.state === "starting" || view.state === "running"));
}

function setupRefusal(input: DemandInput, workflowId: string): WorkerSetupRefusalCode | undefined {
  const views = input.pool.snapshot();
  for (const slot of input.database.authority.workerSlots.active(workflowId)) {
    const exit = views.find(view => view.member.workerId === slot.workerId)?.exit;
    if (exit?.outcome === "setup-refused" && exit.settlement === "settled") return exit.failureCode;
  }
  return undefined;
}

function pollingPossible(input: DemandInput, workflowId: string, includeUnsettled = true): boolean {
  const active = input.database.authority.workerSlots.active(workflowId);
  return input.pool.snapshot().some(view => {
    if (view.member.workflowId !== workflowId) return false;
    if (view.state === "stopping" || view.state === "exited") return includeUnsettled && view.exit?.settlement !== "settled";
    return view.directive === "run" && active.some(slot => slot.workerId === view.member.workerId && !slot.paused);
  });
}

function restoreRechecks(input: DemandInput, candidates: readonly RunRecord[], workflowId: string, cause: unknown): { restored: boolean; errors: readonly unknown[] } {
  if (candidates.length === 0 || input.signal.aborted) return { restored: false, errors: [] };
  try {
    if (pollingPossible(input, workflowId)) {
      const pending = candidates.filter(run => run.envelope.startAt !== undefined && !run.envelope.dryRun);
      if (pending.length > 0) input.pendingRechecks.set(workflowId, { candidates: pending, cause });
      return { restored: false, errors: [] };
    }
    input.pendingRechecks.delete(workflowId);
    return { restored: input.lifecycle.restoreColdPreflightRechecks(candidates, workflowId), errors: [] };
  } catch (restorationError) { return { restored: false, errors: [restorationError] }; }
}

function publishLaunchTimeout(input: DemandInput, error: unknown, workflowId: string): readonly unknown[] {
  if (!(error instanceof WorkerLaunchTimeoutRefusal) || input.signal.aborted) return [];
  try { if (!pollingPossible(input, workflowId)) recordWorkerLaunchTimeout(input, runnableRuns(input, workflowId), error); }
  catch (publicationError) { return [publicationError]; }
  return [];
}

function rethrowLaunch(error: unknown, failures: readonly unknown[]): never {
  if (failures.length > 0) throw new AggregateError([error, ...failures], error instanceof Error ? error.message : String(error), { cause: error });
  throw error;
}

async function prepareColdCapacity(input: DemandInput, workflowId: string, capacity: ReturnType<typeof available>, submitted?: SubmittedStart): Promise<void> {
  const { runnable, stopped, open, shortfall } = capacity;
  try { await input.preflight(); }
  catch (error) {
    const failures = publishLaunchTimeout(input, error, workflowId);
    if (!(error instanceof WorkerLaunchTimeoutRefusal || error instanceof WorkerControlRefusal && error.cause instanceof PreflightAdmissionRefusal)) throw error;
    const { restored, errors } = restoreRechecks(input, runnable, workflowId, error);
    if (submitted && !restored && !errors.length && error.cause instanceof PreflightAdmissionRefusal && error.cause.reason === "blocked"
      && input.pool.custodySettled(workflowId, input.signal, open < Math.min(shortfall, stopped.length))) {
      input.lifecycle.failedLaunch({ submitted, candidates: runnable, roster: stopped, reason: "preflight-refused" });
    }
    if (restored) throw parkedStartupError(failures.length ? new AggregateError([error, ...failures], error.message, { cause: error }) : error);
    rethrowLaunch(error, [...failures, ...errors]);
  }
}

function hasQueuedCheck(input: DemandInput, runs: readonly RunRecord[]): boolean {
  return runs.some(run => run.envelope.startAt !== undefined
    && input.database.authority.writeIntents.listByRun(run.envelope.runId).some(intent => intent.status === "parked" && intent.recheck !== undefined));
}

function retainChecks(input: DemandInput, workflowId: string, runs: readonly RunRecord[], error: unknown) {
  const candidates = runs.filter(run => !run.envelope.dryRun && run.envelope.startAt !== undefined && hasQueuedCheck(input, [run]));
  if (candidates.length === 0 || input.signal.aborted) return false;
  if (pollingPossible(input, workflowId)) input.pendingRechecks.set(workflowId, { candidates, cause: error ?? input.pendingRechecks.get(workflowId)?.cause });
  return true;
}

async function ensureRunning(input: DemandInput, workflowId: string, submitted?: SubmittedStart): Promise<void> {
  input.pool.wakeForWork(workflowId);
  let capacity = available(input, workflowId);
  if (Math.min(capacity.shortfall, capacity.stopped.length, capacity.open) > 0) {
    await prepareColdCapacity(input, workflowId, capacity, submitted);
    capacity = available(input, workflowId);
  }
  const members = capacity.stopped.slice(0, Math.min(capacity.shortfall, Math.max(0, capacity.open)));
  const deferred = members.length < capacity.shortfall && members.length < capacity.stopped.length + capacity.closing;
  if (deferred) input.waiting.add(workflowId); else input.waiting.delete(workflowId);
  const { failed, reason } = await input.pool.startMembers(workflowId, submitted !== undefined || hasQueuedCheck(input, capacity.runnable), input.signal,
    () => members.map(slot => input.ensure(workerPoolMember(slot))));
  const check = retainChecks(input, workflowId, capacity.runnable, failed?.reason);
  if (pollingPossible(input, workflowId, false)) return;
  if (submitted && reason && members.length > 0 && !check && input.pool.custodySettled(workflowId, input.signal, deferred)) {
    input.lifecycle.failedLaunch({ submitted, candidates: capacity.runnable, roster: capacity.stopped, reason });
  }
  assertCapacity(input, workflowId, capacity, { deferred, attempted: members.length, check, failed });
}
function assertCapacity(input: DemandInput, workflowId: string, capacity: ReturnType<typeof available>,
  { deferred, attempted, check, failed }: { deferred: boolean; attempted: number; check: boolean; failed: PromiseRejectedResult | undefined }): void {
  if (deferred && (!check || failed === undefined && attempted === 0)) return;
  if (capacity.shortfall === 0 && failed === undefined && !check) return;
  if (failed !== undefined) refuseStart(input, workflowId, capacity.runnable, failed.reason);
  try {
    if (capacity.held[0] !== undefined) throw new WorkerPoolError(capacity.held[0]);
    const refusal = setupRefusal(input, workflowId);
    if (refusal !== undefined) throw new WorkerSetupRefusedError(refusal);
    throw new WorkerControlRefusal("worker-start-failed");
  } catch (error) { refuseStart(input, workflowId, capacity.runnable, error); }
}
function refuseStart(input: DemandInput, workflowId: string, candidates: readonly RunRecord[], error: unknown): never {
  const { restored, errors } = restoreRechecks(input, candidates, workflowId, error);
  if (!restored) rethrowLaunch(error, errors);
  throw parkedStartupError(error);
}

function releaseSignInHold(input: DemandInput, view: WorkerMemberView): readonly string[] {
  const exit = view.exit, { workerId, workflowId } = view.member;
  if (exit?.outcome !== "crashed" || !isSignInHoldCode(exit.failureCode) || running(input, workflowId)) return [];
  return cancelSignInHeldRuns(input, runnableRuns(input, workflowId), { workerId, code: exit.failureCode, at: exit.at });
}

export function createWorkerDemand(options: Omit<DemandInput, "pendingRechecks">) {
  const input: DemandInput = { ...options, pendingRechecks: new Map() };
  return {
    hasQueuedCheck: (workflowId: string) => hasQueuedCheck(input, runnableRuns(input, workflowId)),
    settleRechecks: (workflowId: string, exit: WorkerMemberView["exit"]) => {
      input.pool.recordExit(workflowId, exit);
      const pending = input.pendingRechecks.get(workflowId);
      if (pending === undefined) return;
      const cause = settledWorkerCause(exit, pending.cause);
      const { restored, errors } = restoreRechecks(input, pending.candidates, workflowId, cause);
      if (restored) throw parkedStartupError(cause ?? new WorkerPoolError("WORKER_EXITED"));
      if (errors.length > 0) throw errors[0];
    },
    running: (workflowId: string) => pollingPossible(input, workflowId, false),
    setupRefusal: (workflowId: string) => setupRefusal(input, workflowId),
    settleCrash: (view: WorkerMemberView, respawn: (view: WorkerMemberView) => void) => {
      if (claimFailure(view) === undefined) respawn(view); else releaseSignInHold(input, view);
    },
    admittedSince: (workflowId: string, at: string) => admittedAfter(runnableRuns(input, workflowId), at),
    ensureRunning: (workflowId: string, submitted?: SubmittedStart) => ensureRunning(input, workflowId, submitted),
    queuedWorkflows: (workflowIds: readonly string[]) => input.database.withAuthorityReadSnapshot(() => {
      const authority = input.database.authority;
      const runs = authority.runs.listNonTerminal();
      const answered = cancelledAnswerWorkflows(authority, input.clock.now().toISOString());
      return workflowIds.filter(workflowId => answered.includes(workflowId) || runs.some(run => isRunnable(authority, run, workflowId)));
    }),
    nextRosterSize: (workflowId: string) => {
      const { size, shortfall, stopped, held, closing } = available(input, workflowId);
      const limit = Math.min(input.maxWorkers, PlannedWorkerCountSchema.maxValue ?? input.maxWorkers);
      return Math.max(size, Math.min(limit, size + shortfall - stopped.length - held.length - closing));
    },
  };
}
