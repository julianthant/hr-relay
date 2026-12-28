import { WorkerControlRefusal } from "../../../../models/run/worker-control.js";
import { preflightRunnerTimeout, type PreflightRunnerTimeoutError } from "../../../../models/preflight/preflight.js";
import { PreflightAdmissionRefusal } from "../../../../rules/preflight/preflight-admission.js";
import type { WorkerPool, WorkerPoolMember } from "../../../runtime/workers/worker-pool.js";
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

export function trackWorkerStarts(pool: WorkerPool) {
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
  return { ...pool, start, startsFor };
}
