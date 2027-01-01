import { fileURLToPath } from "node:url";
import type { RunRecord } from "../../../../models/run/record.js";
import type { WorkerCliLaunchSpec } from "./worker-spawner.js";
import { DEVELOPMENT_DEBUG_MIRROR_ENV, workerBootstrapEnvironment } from "../../../../models/config/secrets.js";
import { backendEntry, workerExecArgv } from "../../host/backend-entry.js";
import { currentBuildId, PARENT_BUILD_ID_ENV } from "../../../runtime/build-id.js";
import { RunWorkerStartupError } from "../../../runs/commands/run-worker-capacity.js";
import { WorkerControlRefusal } from "../../../../models/run/worker-control.js";
import { preflightRunnerTimeout, type PreflightRunnerTimeoutError } from "../../../../models/preflight/preflight.js";
import { PreflightAdmissionRefusal } from "../../../../rules/preflight/preflight-admission.js";
import { WorkerPoolError, WorkerSetupRefusedError, type WorkerMemberView, type WorkerPool, type WorkerPoolMember } from "../../../runtime/workers/worker-pool.js";
import type { WorkerPoolCompositionInput } from "./worker-process.js";

export class WorkerLaunchTimeoutRefusal extends WorkerControlRefusal {
  constructor(timeout: PreflightRunnerTimeoutError, cause: unknown) {
    super(`PREFLIGHT_TIMEOUT (${timeout.check}). Check Settings › Preflight.`, { cause });
  }
}

export async function prepareWorkerLaunch(input: WorkerPoolCompositionInput["preflight"], signal: AbortSignal, retryTimeout: boolean): Promise<void> {
  if (input === undefined) return;
  const check = async (): Promise<void> => {
    await input.admission.prepare(input.currentScope(), signal);
    input.admission.assertReady(input.currentScope());
  };
  try {
    await check().catch((error: unknown) => {
      if (!retryTimeout || signal.aborted || preflightRunnerTimeout(error) === undefined) throw error;
      return check();
    });
  } catch (error) {
    const timeout = retryTimeout && !signal.aborted ? preflightRunnerTimeout(error) : undefined;
    if (timeout !== undefined) throw new WorkerLaunchTimeoutRefusal(timeout, error);
    if (error instanceof PreflightAdmissionRefusal) throw new WorkerControlRefusal(error.message, { cause: error });
    throw error;
  }
}

type FailureReason = NonNullable<Extract<RunRecord["lifecycle"], { state: "terminal" }>["launchFailure"]>["reason"];

function failedLaunchReason(result: PromiseSettledResult<unknown>): FailureReason | undefined {
  if (result.status !== "rejected" || !(result.reason instanceof WorkerPoolError)) return undefined;
  if (result.reason instanceof WorkerSetupRefusedError) return "setup-refused";
  switch (result.reason.code) {
    case "WORKER_START_FAILED": return "spawn-failed";
    case "WORKER_START_TIMED_OUT": return "ready-timeout";
    case "WORKER_EXITED": return "exited-before-ready";
    default: return undefined;
  }
}

export function trackWorkerStarts(pool: WorkerPool, active: (workflowId: string) => readonly { workerId: string }[]) {
  const pending = new Map<ReturnType<WorkerPool["start"]>, string>();
  function start(member: WorkerPoolMember) {
    const launch = pool.start(member);
    pending.set(launch, member.workflowId);
    const release = () => { pending.delete(launch); };
    void launch.then(release, release);
    return launch;
  }
  function startsFor(workflowId: string) {
    return [...pending].flatMap(([launch, home]) => home === workflowId ? [launch] : []);
  }
  const observers = new Set<{ workflowId: string; exits: WorkerMemberView["exit"][] }>();
  function recordExit(workflowId: string, exit: WorkerMemberView["exit"]) {
    if (exit?.outcome !== "crashed" || !exit.failureCode) return;
    for (const observer of observers) if (observer.workflowId === workflowId) observer.exits.push(exit);
  }
  async function startMembers(workflowId: string, check: boolean, signal: AbortSignal, launch: () => readonly Promise<unknown>[]) {
    const observer: { workflowId: string; exits: WorkerMemberView["exit"][] } = { workflowId, exits: [] };
    if (check) observers.add(observer);
    try {
      const observed = check ? startsFor(workflowId) : [];
      const outcomes = await Promise.allSettled([...launch(), ...observed]);
      const failed = outcomes.find(result => result.status === "rejected");
      if (!check || signal.aborted) return { failed, reason: undefined };
      const replacements = startsFor(workflowId);
      if (failed && replacements.length > 0) outcomes.push(...await Promise.allSettled(replacements));
      const reasons = outcomes.map(failedLaunchReason);
      const reason = reasons.includes(undefined) ? undefined : reasons[0];
      let cause: unknown = failed?.reason;
      for (const exit of observer.exits) cause = settledWorkerCause(exit, cause);
      return { reason, failed: cause === failed?.reason ? failed : { status: "rejected" as const, reason: new WorkerPoolError("WORKER_EXITED", { cause }) } };
    } finally { observers.delete(observer); }
  }
  function custodySettled(workflowId: string, signal: AbortSignal, deferred: boolean) {
    if (signal.aborted || deferred || startsFor(workflowId).length > 0) return false;
    const roster = new Set(active(workflowId).map(slot => slot.workerId));
    return pool.snapshot().every(view => {
      if (view.member.workflowId !== workflowId) return true;
      if (view.state !== "exited" || view.exit?.settlement !== "settled") return false;
      return !roster.has(view.member.workerId) || view.exit.outcome !== "stopped" || view.exit.reason === "fault";
    });
  }
  return { ...pool, start, recordExit, startMembers, custodySettled };
}

export function settledWorkerCause(exit: WorkerMemberView["exit"], cause: unknown) {
  if (exit?.settlement !== "settled" || exit.outcome !== "crashed" || exit.failureCode === undefined) return cause;
  if (cause instanceof WorkerPoolError && cause.cause instanceof WorkerPoolError && cause.cause.code === exit.failureCode) return cause;
  return new WorkerPoolError(exit.failureCode, { cause });
}

export const PARKED_START_FAILURE = "No worker could check the save. The save remains parked. Check its status before continuing.";

export function parkedStartupError(cause: unknown) {
  return new RunWorkerStartupError({ state: "refused", code: "RUN_QUEUED_WORKER_UNAVAILABLE",
    message: PARKED_START_FAILURE, detail: "Worker unavailable" }, { cause });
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
