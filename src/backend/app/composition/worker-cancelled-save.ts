import { nextCancelledAnswer, readCancelledAnswer } from "../../runtime/writes/cancelled-save-read.js";
import type { WorkerSessionManager } from "../../runtime/workers/worker-sessions.js";
import type { WorkerRuntime } from "./worker-services.js";

export async function readClaimedCancelledAnswer(runtime: WorkerRuntime, sessions: WorkerSessionManager,
  request: Readonly<{ workflow: string; now: string }>, stopRequested: boolean) {
  const { assertCurrent, database, workerId, ids, clock, scheduler, ownedResources, resolved, log, execution, gateSources, stopController } = runtime;
  const answer = nextCancelledAnswer(database, request.workflow, request.now);
  if (answer === undefined || stopRequested) return;
  const descriptor = execution.resolveDescriptor(answer.run.envelope.workflow);
  if (descriptor === undefined) throw new Error("worker-execution-descriptor-unavailable");
  const stores = await execution.prepareStores(answer.run.envelope.workflow);
  const configureRun = () => {
    assertCurrent();
    sessions.configureExecution(answer.run.envelope.workflow, stores);
    const resources = ownedResources.forRun(answer.run);
    sessions.configureRunResources(resources);
    return resources;
  };
  await readCancelledAnswer({
    database, descriptor, workerId, ids, assertCurrent, sessions, configureRun, gateSources,
    signal: stopController.signal,
    probe: { stores, clock, scheduler, taskDeadlineMs: resolved.config.timeouts.taskMs, log, sessions },
  }, answer);
}
