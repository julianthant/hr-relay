import { fileURLToPath } from "node:url";
import { DEVELOPMENT_DEBUG_MIRROR_ENV, workerBootstrapEnvironment } from "../../../../models/config/secrets.js";
import { backendEntry, workerExecArgv } from "../../host/backend-entry.js";
import { currentBuildId, PARENT_BUILD_ID_ENV } from "../../../runtime/build-id.js";
import { type ChildProcess } from "node:child_process";
import { WORKER_REQUEST_DEADLINE_MS, WorkerControlRefusal, type WorkerSetupRefusalCode } from "../../../../models/run/worker-control.js";
import type { PreflightAdmission, PreflightAdmissionScope } from "../../../../rules/preflight/preflight-admission.js";
import type { Clock } from "../../../../rules/time/clock.js";
import { BrowserSessionIdSchema } from "../../../../rules/identity/ids.js";
import { JsonValueSchema } from "../../../../rules/validation/canonical-json.js";
import type { IdFactory } from "../../../../rules/identity/identifiers.js";
import type { WorkerMemberState, WorkerPoolRuntimeSeam } from "../../../runs/commands/worker-pool-commands.js";
import type { MonotonicDeadlineScheduler } from "../../../runtime/scheduling/deadline-scheduler.js";
import { createWorkerPool, WorkerPoolError, type WorkerMemberView, type WorkerPool, type WorkerPoolMember } from "../../../runtime/workers/worker-pool.js";
import { RuntimeAdmission } from "../../../storage/admission/admission.js";
import { AuthorityDatabase } from "../../../storage/sqlite/authority-database.js";
import { claimFailure, coldCapacityLifecycle, createWorkerDemand, openWorkerSlots } from "./worker-process-capacity.js";
import { prepareWorkerLaunch, trackWorkerStarts } from "./worker-process-start.js";
import { profileCleanup, type WorkerCliLaunchSpec, type WorkerProcessSpawner } from "./worker-spawner.js";
export interface WorkerPoolCompositionInput {
  readonly admission: RuntimeAdmission;
  readonly sessionGeneration: number;
  readonly profileRoot: string;
  readonly database: AuthorityDatabase;
  readonly clock: Clock;
  readonly lifecycle: Parameters<typeof coldCapacityLifecycle>[0];
  readonly scheduler: MonotonicDeadlineScheduler;
  readonly maxWorkers: number;
  readonly ids: IdFactory;
  readonly launch: WorkerCliLaunchSpec;
  readonly spawn: WorkerProcessSpawner;
  readonly settleExit: (member: WorkerPoolMember) => void | Promise<void>;
  readonly onChange?: (view: WorkerMemberView) => void;
  readonly onFault: (error: Error, origin?: Readonly<{ workerId: string; pid?: number }>) => void;
  readonly onStopChannelClosed?: (error: Error) => void;
  readonly preflight?: Readonly<{ admission: Pick<PreflightAdmission, "assertReady"> & { prepare(scope: PreflightAdmissionScope, signal: AbortSignal): Promise<unknown> };
    currentScope(): PreflightAdmissionScope }>;
  readonly assertAssistantEffect?: (commandId: string) => void;
  readonly browserControl?: <Result>(workerId: string, work: () => Promise<Result>) => Promise<Result>;
  readonly platform?: NodeJS.Platform;
}
function workerFault(error: unknown): Error {
  return error instanceof Error ? error : new Error("worker pool fault", { cause: error });
}

export function productionWorkerLaunch(repoRoot: string, environment?: NodeJS.ProcessEnv, development = false): WorkerCliLaunchSpec {
  return Object.freeze({
    command: process.execPath,
    environment: Object.freeze({ ...workerBootstrapEnvironment(environment), [PARENT_BUILD_ID_ENV]: currentBuildId(),
      ...(development ? { [DEVELOPMENT_DEBUG_MIRROR_ENV]: "1" } : {}) }),
    prefixArgs: Object.freeze([...workerExecArgv(development ? ["--conditions=development"] : []),
      fileURLToPath(backendEntry(new URL("../../../../../scripts/dev/secure-env-bootstrap.js", import.meta.url))), "cli"]),
    cwd: repoRoot,
  });
}

export { realWorkerProcessSpawner, type WorkerCliLaunchSpec, type WorkerSpawnRequest, type WorkerProcessSpawner } from "./worker-spawner.js";

function poolState(input: WorkerPoolCompositionInput) {
  const { profileId } = input.admission.profileBinding;
  const children = new Map<string, ChildProcess>(), respawned = new Set<string>(), waiting = new Set<string>(), claimedAtExit = new Set<string>();
  const control: NonNullable<WorkerPoolCompositionInput["browserControl"]> = input.browserControl ?? ((_workerId, work) => work());
  const lifecycle = { respawnOpen: true };
  const starts = new AbortController();
  const owned = new Set<Promise<void>>(), ownedFailures: unknown[] = [];
  const assertStartsOpen = (): void => { if (starts.signal.aborted) throw new WorkerControlRefusal("worker-starts-closed"); };
  const own = (work: Promise<void>): void => {
    owned.add(work);
    void work.then(() => { owned.delete(work); }, (error: unknown) => { owned.delete(work); ownedFailures.push(error); });
  };
  return { profileId, children, respawned, waiting, claimedAtExit, control, starts, owned, ownedFailures, assertStartsOpen, own, lifecycle };
}
type PoolState = ReturnType<typeof poolState>;
type Demand = ReturnType<typeof createWorkerDemand>;

function openPool(input: WorkerPoolCompositionInput, state: PoolState, work: {
  demand(): Demand; serviceWaiting: () => void; settleProfiles: ReturnType<typeof profileCleanup>["settleProfiles"];
}) {
  const { profileId, children, claimedAtExit, waiting, respawned, own, assertStartsOpen, lifecycle } = state;
  const { serviceWaiting, settleProfiles } = work;
  const queuedWork = (workflowId: string): boolean => work.demand().queuedWorkflows([workflowId]).length !== 0;
  const respawn = ({ member, member: { workerId, workflowId } }: WorkerMemberView): void => {
    if ((!claimedAtExit.delete(workerId) && respawned.has(workerId)) || !queuedWork(workflowId)) return;
    respawned.add(workerId); own(pool.start(member).then(() => undefined, (error: unknown) => { input.onFault(workerFault(error), { workerId }); }));
  };
  const onMemberChange = (view: WorkerMemberView): void => {
    input.onChange?.(view);
    if (!lifecycle.respawnOpen || view.state !== "exited" || view.exit?.settlement !== "settled") return;
    const reason = view.exit.outcome === "stopped" ? view.exit.reason : view.exit.outcome;
    const { workflowId } = view.member;
    try { work.demand().settleRechecks(workflowId); }
    catch (error) { input.onFault(workerFault(error), { workerId: view.member.workerId }); }
    if (reason === "idle" && (view.directive === "run" ? queuedWork(workflowId) : work.demand().hasQueuedCheck(workflowId))) waiting.add(workflowId);
    if (["operator", "remove", "setup-refused", "crashed"].includes(reason ?? "")) waiting.delete(workflowId);
    if (reason === "crashed") try { work.demand().settleCrash(view, respawn); } catch (error) { input.onFault(workerFault(error), { workerId: view.member.workerId }); }
    if (reason !== "reset") serviceWaiting();
  };
  const pool: ReturnType<typeof trackWorkerStarts> = trackWorkerStarts(createWorkerPool({
    profileId, sessionGeneration: input.sessionGeneration, clock: input.clock, scheduler: input.scheduler, ids: input.ids,
    platform: input.platform ?? process.platform,
    hasQueuedWork: queuedWork,
    spawn: member => {
      assertStartsOpen();
      if (openWorkerSlots(input.maxWorkers, pool.snapshot()) <= 0) throw new WorkerControlRefusal("worker-concurrency-limit-reached");
      input.admission.assertProfileRuntime();
      const port = input.spawn({ command: input.launch.command, cwd: input.launch.cwd, environment: input.launch.environment,
        args: [...input.launch.prefixArgs, "worker", member.workflowId, "--pool-index", String(member.poolIndex), "--worker-id", member.workerId,
          "--ordinal", String(member.ordinal), "--launch-command-id", input.ids.uuid(), "--profile-id", profileId,
          "--session-generation", String(input.sessionGeneration)] });
      if (port.nativeProcess === undefined) children.delete(member.workerId);
      else children.set(member.workerId, port.nativeProcess);
      return port;
    },
    settleExit: async member => { if (input.database.authority.runs.listByWorker(member.workerId).length > 0) claimedAtExit.add(member.workerId); await settleProfiles(member, "recover"); await input.settleExit(member); },
    onChange: onMemberChange,
    onFault: (member, error, pid) => { input.onFault(workerFault(error), { workerId: member.workerId, ...(pid === undefined ? {} : { pid }) }); },
    onStopChannelClosed: (_member, error) => { input.onStopChannelClosed?.(workerFault(error)); },
  }));
  return { pool, queuedWork };
}
function memberTargets(pool: WorkerPool) {
  const viewOf = (workerId: string): WorkerMemberView | undefined => pool.snapshot().find(view => view.member.workerId === workerId);
  const targetOf = (view: WorkerMemberView) => ({ workerId: view.member.workerId, lifetimeId: view.lifetimeId, expectedVersion: view.version });
  return { viewOf, targetOf };
}

function admissionCommand(input: WorkerPoolCompositionInput, starts: AbortController): WorkerPoolRuntimeSeam["admit"] {
  return async (commandId, options) => {
    let preflightFailure: { readonly error: unknown } | undefined;
    if (options.preflight) {
      try { await prepareWorkerLaunch(input.preflight, starts.signal, options.retryLaunchTimeout === true); }
      catch (error) { preflightFailure = { error }; }
    }
    input.assertAssistantEffect?.(commandId);
    if (preflightFailure !== undefined) throw preflightFailure.error;
  };
}

function memberCommands(input: WorkerPoolCompositionInput, state: PoolState, pool: WorkerPool, work: {
  demand(): Demand; serviceWaiting: () => void; removeProfiles: ReturnType<typeof profileCleanup>["removeProfiles"];
}) {
  const { starts, assertStartsOpen, respawned } = state;
  const { serviceWaiting, removeProfiles } = work;
  const { viewOf, targetOf } = memberTargets(pool);
  const ensure = async (member: WorkerPoolMember): Promise<void> => {
    const view = viewOf(member.workerId);
    if (view !== undefined && view.state !== "exited") return;
    const failure = claimFailure(view, at => work.demand().admittedSince(member.workflowId, at));
    if (failure !== undefined) throw new WorkerPoolError(failure);
    assertStartsOpen();
    respawned.delete(member.workerId);
    await pool.start(member);
  };
  const stop = async (workerId: string, reason: "operator" | "reset" | "remove"): Promise<void> => {
    const view = viewOf(workerId);
    if (view === undefined) return;
    await pool.stop(targetOf(view), reason);
  };
  return {
    admit: admissionCommand(input, starts),
    assertMember(target): WorkerMemberState {
      const view = viewOf(target.workerId);
      if (view === undefined ? target.lifetimeId !== null : view.lifetimeId !== target.lifetimeId || view.version !== target.expectedVersion) {
        throw new WorkerPoolError("WORKER_TARGET_STALE");
      }
      return view?.state ?? "absent";
    },
    async start(member) {
      assertStartsOpen(); respawned.delete(member.workerId);
      try { await pool.start(member); }
      finally { serviceWaiting(); }
    },
    ensure: member => ensure(member).catch((error: unknown) => { input.onFault(workerFault(error), { workerId: member.workerId }); throw error; }),
    stop,
    async remove(member) {
      const view = viewOf(member.workerId);
      if (view?.state === "running") await pool.request(targetOf(view), { type: "close-for-removal" }, WORKER_REQUEST_DEADLINE_MS);
      await stop(member.workerId, "remove");
      await removeProfiles(member);
    },
  } satisfies Omit<WorkerPoolRuntimeSeam, "direct" | "browser" | "checkParkedWrite">;
}

function workerControls(input: WorkerPoolCompositionInput, { control }: PoolState, { pool, queuedWork }: ReturnType<typeof openPool>, demand: () => Demand) {
  const { viewOf, targetOf } = memberTargets(pool);
  return {
    async direct(workerId, directive) {
      const view = viewOf(workerId);
      try {
        if (view?.state === "running") {
          await (directive === "pause" ? pool.pause(targetOf(view)) : pool.resume(targetOf(view)));
        } else if (directive === "run") {
          const slot = input.database.authority.workerSlots.get(workerId);
          if (slot !== undefined && queuedWork(slot.workflow)) await demand().ensureRunning(slot.workflow);
        }
      } catch (error) { input.onFault(workerFault(error), { workerId }); }
    },
    async browser(target, type) {
      await control(target.workerId, () => pool.request(target, { type, browserSessionId: BrowserSessionIdSchema.parse(target.browserSessionId) }, WORKER_REQUEST_DEADLINE_MS));
    },
    async checkParkedWrite(target, command) {
      return await control(target.workerId, () => pool.request({ workerId: target.workerId, lifetimeId: target.lifetimeId, expectedVersion: target.expectedVersion },
        { type: "check-parked-write", command: JsonValueSchema.parse(command) }, WORKER_REQUEST_DEADLINE_MS));
    },
  } satisfies Pick<WorkerPoolRuntimeSeam, "direct" | "browser" | "checkParkedWrite">;
}

export function composeWorkerPool(input: WorkerPoolCompositionInput): Readonly<{
  pool: WorkerPool;
  seam: WorkerPoolRuntimeSeam;
  running(workflowId: string): boolean;
  setupRefusal(workflowId: string): WorkerSetupRefusalCode | undefined;
  queuedWorkflows(workflowIds: readonly string[]): readonly string[];
  nextRosterSize(workflowId: string): number;
  ensureRunning(workflowId: string): Promise<void>;
  own(work: Promise<void>): void;
}> {
  const state = poolState(input), { starts, owned, ownedFailures, waiting, own, lifecycle } = state;
  const cleanup = profileCleanup(input, state);
  const work = { ...cleanup, demand: (): Demand => demand, serviceWaiting };
  const opened = openPool(input, state, work), { pool } = opened;
  const seam: WorkerPoolRuntimeSeam = {
    ...memberCommands(input, state, pool, work),
    ...workerControls(input, state, opened, work.demand),
  };
  const demand = createWorkerDemand({ database: input.database, lifecycle: coldCapacityLifecycle(input.lifecycle), clock: input.clock,
    maxWorkers: input.maxWorkers, pool, waiting, signal: starts.signal,
    preflight: () => prepareWorkerLaunch(input.preflight, starts.signal, true), ensure: member => seam.ensure(member) });
  function serviceWaiting(): void {
    if (!lifecycle.respawnOpen || openWorkerSlots(input.maxWorkers, pool.snapshot()) <= 0) return;
    for (const workflowId of [...waiting]) {
      waiting.delete(workflowId);
      own(demand.ensureRunning(workflowId).catch((error: unknown) => { input.onFault(workerFault(error)); }));
    }
  }
  return Object.freeze({
    pool: Object.freeze({
      ...pool,
      stopAll: async (reason: Parameters<WorkerPool["stopAll"]>[0]) => {
        lifecycle.respawnOpen = false;
        starts.abort(new WorkerControlRefusal("worker-starts-closed"));
        const views = await pool.stopAll(reason);
        while (owned.size > 0) await Promise.allSettled([...owned]);
        if (ownedFailures.length > 0) throw new AggregateError(ownedFailures, "worker-startup-work-failed");
        return views;
      },
    }),
    seam: Object.freeze(seam), ...demand, own,
  });
}
