import type { CommandKernel } from "./command-kernel.js";
import { type CapacityRequest, type CommandRequest, type CommandResult, type RunWorkerStartupFailure } from "../../../rules/commands/commands.js";
import { IsoInstantSchema, LOCAL_OPERATOR_ACTOR_ID, SourceSurfaceIdSchema } from "../../../rules/identity/ids.js";
import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import type { RunRecord } from "../../../models/run/record.js";
import { lifecycleCommandId } from "../../../rules/commands/lifecycle-command-id.js";
import { WorkerSetupRefusedError } from "../../runtime/workers/worker-pool.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { authenticateDescendantHome } from "../../storage/sqlite/delegation-authority.js";

export interface RunWorkerCapacity {
  workflowOf(request: CapacityRequest): string | undefined;
  ensure(request: CapacityRequest, result: CommandResult): Promise<void>;
  queuedWorkflows(result: CommandResult, includeCancelledParents?: boolean): readonly string[];
  ensureContinuation(workflowId: string, request: CommandRequest, planIndex: number): Promise<void>;
  /** Runs capacity work its command did not wait for: the worker pool owns it until it settles, and its failure is reported as a fault. */
  detach(work: Promise<void>): void;
  /** True while a capacity step for the workflow is unsettled; its members that are not live are starting, not failed. */
  readonly startupPending: (workflowId: string) => boolean;
}

export class RunWorkerStartupError extends Error {
  constructor(readonly failure: RunWorkerStartupFailure, options?: ErrorOptions) { super(failure.message, options); this.name = "RunWorkerStartupError"; }
}

export function runCapacityCommandId(parentId: string, type: "plan-worker-count", index: number) {
  return lifecycleCommandId(`run-start-${type}`, [parentId, index]);
}

function fail(detail: string, state: RunWorkerStartupFailure["state"], cause?: unknown): never {
  throw new RunWorkerStartupError({ state, code: "RUN_QUEUED_WORKER_UNAVAILABLE", message: ERROR_CATALOG.RUN_QUEUED_WORKER_UNAVAILABLE.text, detail },
    cause === undefined ? undefined : { cause });
}

type CapacitySource = Pick<CommandRequest, "commandId" | "requestedAt" | "requestedBy" | "source">;

function continuationRun(authority: AuthorityRepositories, runId: string, includeCancelledParents: boolean): RunRecord | undefined {
  const run = authority.runs.get(runId);
  if (includeCancelledParents && run?.lifecycle.state === "terminal" && run.lifecycle.outcome === "cancelled"
    && run.envelope.parent !== undefined) return authority.runs.get(run.envelope.parent.runId);
  return run;
}

/** Plans durable slots for queued work before asking the runtime to fill them. */
export function createRunWorkerCapacity(deps: {
  kernel: CommandKernel;
  authority: AuthorityRepositories;
  nextRosterSize(workflowId: string): number;
  ensureRunning(workflowId: string): Promise<void>;
  /** The worker pool's owner of startup work no caller waits for. */
  own: (work: Promise<void>) => void;
  reportDetachedFailure: (error: Error) => void;
  /** The served worker cards read `startupPending`; this republishes them when it changes. */
  startupPendingChanged: () => void;
}) {
  const homeWorkflow = (run: RunRecord): string => {
    const { runs, dependencies } = deps.authority;
    const visited = new Set<string>();
    for (let child = run; ; ) {
      const { runId, parent, workflow } = child.envelope;
      if (visited.size >= 16 || visited.has(runId)) throw new Error("delegation-ancestry-cycle-or-depth");
      if (parent === undefined) return workflow;
      visited.add(runId);
      // Retry and its replay still address the retained source attempt.
      dependencies.lifecycleEdgeForChild(parent.runId, runId);
      const owner = runs.get(parent.runId);
      if (owner === undefined) throw new Error("delegation-parent-unavailable");
      child = owner;
    }
  };
  const workflowOf = (request: CapacityRequest): string | undefined => {
    if (request.family === "start") return request.target.workflowId;
    const run = deps.authority.runs.get(request.target.runId);
    return run === undefined ? undefined : homeWorkflow(run);
  };
  const pending = new Map<string, number>();
  const countPending = (workflowId: string, delta: 1 | -1): void => {
    const count = (pending.get(workflowId) ?? 0) + delta;
    if (count === 0) pending.delete(workflowId); else pending.set(workflowId, count);
    deps.startupPendingChanged();
  };
  const queuedWorkflows = (result: CommandResult, includeCancelledParents = false): readonly string[] => {
    if (result.state !== "applied" && result.state !== "already-applied") return [];
    const { dependencies } = deps.authority;
    const workflows = new Set<string>();
    for (const target of result.affectedTargets) {
      if (target.family !== "run") continue;
      const run = continuationRun(deps.authority, target.runId, includeCancelledParents);
      if (run?.lifecycle.state !== "queued" || run.pause !== undefined) continue;
      const home = homeWorkflow(run);
      if (authenticateDescendantHome(deps.authority, run, home)
        && dependencies.readiness(run.envelope.runId, run.cancelRequested === true ? "cancel" : "join").state === "ready") workflows.add(home);
    }
    return [...workflows].sort();
  };
  const start = async (workflowId: string, request: CapacitySource, planIndex: number, replay: boolean): Promise<void> => {
    const activeCount = deps.authority.workerSlots.active(workflowId).length;
    const desiredWorkers = replay && activeCount > 0 ? activeCount : deps.nextRosterSize(workflowId);
    const planned = desiredWorkers > activeCount;
    if (planned) {
      const outcome = await deps.kernel.executeWorkerPool({ commandId: runCapacityCommandId(request.commandId, "plan-worker-count", planIndex),
        requestedAt: request.requestedAt, requestedBy: request.requestedBy, source: request.source.startsWith("assistant") ? "worker-capacity" : request.source,
        family: "worker-browser", type: "plan-worker-count",
        target: { workflowId, expectedVersion: deps.authority.workerPools.get(workflowId)?.version ?? 0 }, payload: { desiredWorkers } }, true);
      if (outcome.state !== "applied" && outcome.state !== "already-applied") fail(`worker plan did not apply: ${JSON.stringify(outcome)}`, "refused");
    }
    try { await deps.ensureRunning(workflowId); }
    catch (error) {
      const detail = planned && !(error instanceof WorkerSetupRefusedError) ? "the planned worker did not start"
        : error instanceof Error ? error.message : String(error);
      fail(detail, "refused", error);
    }
  };
  const ensureContinuation = async (workflowId: string, request: CapacitySource, planIndex: number, replay = false): Promise<void> => {
    countPending(workflowId, 1);
    try { await start(workflowId, request, planIndex, replay); }
    finally { countPending(workflowId, -1); }
  };
  const detach = (work: Promise<void>): void => {
    deps.own(work.catch((error: unknown) => {
      deps.reportDetachedFailure(error instanceof Error ? error : new Error("worker capacity failed", { cause: error }));
    }));
  };
  return Object.freeze({
    workflowOf,
    queuedWorkflows,
    ensureContinuation,
    startupPending: (workflowId: string) => pending.has(workflowId),
    detach,
    restore(workflows: readonly string[], runtimeId: string, now: Date): void {
      const requestedAt = IsoInstantSchema.parse(now.toISOString()), source = SourceSurfaceIdSchema.parse("dashboard");
      for (const workflowId of workflows) {
        const commandId = lifecycleCommandId("startup-worker-capacity", [runtimeId, workflowId]);
        detach(ensureContinuation(workflowId, { commandId, requestedAt, requestedBy: LOCAL_OPERATOR_ACTOR_ID, source }, 1));
      }
    },
    async ensure(request: CapacityRequest, result: CommandResult): Promise<void> {
      if (result.state !== "applied" && result.state !== "already-applied") return;
      const workflowId = workflowOf(request);
      if (workflowId === undefined) fail("run is missing", "unknown");
      if (request.family === "start") {
        const startPlan = deps.authority.startPlans.get(request.target.startPlanId);
        if (startPlan === undefined || startPlan.workflowId !== workflowId) fail("start plan is missing or mismatched", "unknown");
        if (startPlan.shape === "preview" || startPlan.planned.length === 0) return;
      }
      if (result.state === "already-applied" && !queuedWorkflows(result).includes(workflowId)) return;
      await ensureContinuation(workflowId, request, 1, result.state === "already-applied");
    },
  });
}
