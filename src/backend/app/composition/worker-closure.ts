import { hasUncertainBrowserLaunch } from "../../runtime/browser/native-browser.js";
import { WorkerLogChannelError } from "../../storage/events/log-mutations.js";
import { closeArtifactWrites } from "../../storage/artifacts/content-addressed-artifact-writer.js";
import { WorkerSessionClosureUnprovedError } from "../../runtime/workers/worker-sessions.js";
import { WorkerPoolError } from "../../runtime/workers/worker-pool.js";
import { WorkerSignInHoldError } from "../../runtime/workers/worker-sign-in-hold.js";
import { type WorkerChildMessage } from "../../runtime/workers/worker-messages.js";
import { z } from "zod";
import { WorkerIdSchema, WorkflowIdSchema } from "../../../rules/identity/ids.js";
import { RuntimeCustodyUncertainError } from "../../storage/maintenance/startup-person-stores.js";
import { OcrPublicationRefusedError } from "../../runs/lifecycle/ocr-checkpoint-publication.js";
import { type WorkerLoopReport } from "../../runtime/workers/worker-loop.js";
import { emitFaultWithCauses } from "../../logs/debug-events.js";

import type { WorkerContext } from "./worker-startup.js";
import type { WorkerCustody } from "./worker-services.js";

export const WorkerLaunchUncertainReportSchema = z.strictObject({
  state: z.literal("launch-uncertain"), custody: z.literal("held"), workerId: WorkerIdSchema, workflowId: WorkflowIdSchema,
});
export class WorkerLaunchUncertainError extends RuntimeCustodyUncertainError {
  readonly report: z.infer<typeof WorkerLaunchUncertainReportSchema>;
  constructor(workerId: string, workflowId: string, causes: readonly unknown[]) {
    super(causes); this.name = "WorkerLaunchUncertainError";
    this.report = Object.freeze(WorkerLaunchUncertainReportSchema.parse({ state: "launch-uncertain", custody: "held", workerId, workflowId }));
  }
}

type WorkerOutcome = { runtimeError: unknown; runtimeReport: WorkerLoopReport | undefined; accountClosureProven: boolean };

export async function finishWorker(context: WorkerContext, custody: WorkerCustody, cleanupErrors: unknown[], outcome: WorkerOutcome) {
  const { debugEvents, workerId, logChannel, removeLogPublisher, browserHost } = context;
  const { announcedWorkerReady, receivedProcessSignal, router } = custody;
  await closeArtifactWrites(context.admission);
  if (cleanupErrors.length > 0) {
    try { emitFaultWithCauses(debugEvents, undefined, new AggregateError(cleanupErrors, "worker cleanup failed"), { category: "worker", area: "worker-cleanup",
      code: "WORKER_CLEANUP_FAILED", reason: "resource-closure-unproved", scope: { kind: "worker", workerId } }); }
    catch (loggingError) { cleanupErrors.push(loggingError); }
  }
  if (announcedWorkerReady && !receivedProcessSignal) {
    try { await logChannel?.drain(); } catch (error) {
      if (error instanceof WorkerLogChannelError) outcome.runtimeError ??= error;
      else cleanupErrors.push(error);
    }
  }
  removeLogPublisher?.();
  browserHost?.disconnect(new Error("Worker browser IPC closed"));
  router?.close();
  releaseWorker(context, custody, cleanupErrors, outcome);
  const { runtimeError, runtimeReport } = outcome;
  if (runtimeError !== undefined) return reportFailure(context, runtimeError, custody.setupRefusal);
  if (runtimeReport === undefined) throw new Error(`worker ${workerId} produced no report`);
  return runtimeReport;
}

function closeAuthority({ database, closeDatabase }: WorkerContext, accountClosureProven: boolean, cleanupErrors: unknown[]) {
  let closed = false;
  try {
    if (!accountClosureProven) throw new RuntimeCustodyUncertainError(cleanupErrors);
    closeDatabase(database);
    closed = true;
  } catch (error) {
    cleanupErrors.push(error);
  }
  return closed;
}

function releaseWorker(context: WorkerContext, custody: WorkerCustody, cleanupErrors: unknown[],
  { runtimeError, runtimeReport, accountClosureProven }: WorkerOutcome) {
  const { admission, workerId, workflowId } = context;
  const { closureFailure } = custody;
  const databaseClosureProven = closeAuthority(context, accountClosureProven, cleanupErrors);
  const launchUncertain = [runtimeError, ...cleanupErrors].some(hasUncertainBrowserLaunch);
  const browserClosureUnproved = launchUncertain || closureFailure !== undefined || runtimeReport?.closure === "unproved" || runtimeError instanceof WorkerSessionClosureUnprovedError;
  const canRelease = databaseClosureProven && !browserClosureUnproved && cleanupErrors.length === 0;
  if (canRelease) {
    try {
      admission.release();
    } catch (error) {
      cleanupErrors.push(error);
    }
  }
  if (canRelease && cleanupErrors.length === 0) return;
  const errors = [...(runtimeError === undefined ? [] : [runtimeError]), ...(closureFailure === undefined ? [] : [closureFailure]), ...cleanupErrors];
  if (launchUncertain) throw new WorkerLaunchUncertainError(workerId, workflowId, errors);
  throw new RuntimeCustodyUncertainError(errors);
}

async function reportFailure({ workerId, launch }: WorkerContext, runtimeError: unknown, setupRefusal: WorkerCustody["setupRefusal"]): Promise<never> {
  if (setupRefusal !== undefined && launch !== undefined) await sendWorkerExitMessage({ kind: "worker-setup-refused", code: setupRefusal.code });
  else if ((runtimeError instanceof WorkerLogChannelError || runtimeError instanceof OcrPublicationRefusedError
    || runtimeError instanceof WorkerPoolError && (runtimeError.code === "RUN_READ_UNAVAILABLE" || runtimeError instanceof WorkerSignInHoldError)) && process.connected)
    await sendWorkerExitMessage({ kind: "worker-failed", code: runtimeError.code }, runtimeError);
  if (runtimeError instanceof Error) throw runtimeError;
  throw new Error(`worker ${workerId} failed with a non-Error value`, { cause: runtimeError });
}

async function sendWorkerExitMessage(message: WorkerChildMessage, failure?: Error): Promise<void> {
  const send = process.send?.bind(process);
  try {
    if (send === undefined || !process.connected) throw new Error("runtime-parent-channel-required");
    await new Promise<void>((resolve, reject) => {
      send(message, undefined, undefined, error => { if (error === null) resolve(); else reject(error); });
    });
  } catch (error) {
    if (failure === undefined) throw error;
    throw new WorkerLogChannelError(new AggregateError([failure, error], "worker-failure-report-undelivered"));
  }
}
