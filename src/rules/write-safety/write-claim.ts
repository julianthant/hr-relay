import type { RunRecordRefusal } from "../../models/config/authority.js";
import { runClaim, type RunRecord } from "../../models/run/record.js";
import { WorkerControlRefusal } from "../../models/run/worker-control.js";
import type { RunClaimToken } from "../../models/run/worker.js";
import type { WorkerSlotRecord } from "../../models/run/worker-slot.js";
import type { WriteIntentRecord } from "./write-safety.js";

interface WriteClaimReads {
  readRun(runId: string): RunRecord | undefined;
  workerSlot(workerId: string): Pick<WorkerSlotRecord, "retiredAt" | "workflow"> | undefined;
  authenticDescendantHome(run: RunRecord, homeWorkflow: string): boolean;
  assertCurrentExecution(runId: string, claim: RunClaimToken): void;
}

export function isWorkerExecutionLost(error: unknown): boolean {
  const lost = (value: unknown) => value instanceof WorkerControlRefusal && value.message === "worker-execution-lost";
  return lost(error) || error instanceof Error && !(error instanceof AggregateError) && lost(error.cause);
}

function claimLost(reads: WriteClaimReads, run: RunRecord | undefined, claim: RunClaimToken): boolean {
  const held = run === undefined ? undefined : runClaim(run);
  if (held === undefined || held.workerId !== claim.workerId || held.claimGeneration !== claim.claimGeneration) {
    return true;
  }
  const slot = reads.workerSlot(claim.workerId);
  return run?.envelope.parent !== undefined && (slot === undefined || slot.retiredAt !== null
    || !reads.authenticDescendantHome(run, slot.workflow));
}

export function fenceRefusal(
  reads: WriteClaimReads,
  intent: Extract<WriteIntentRecord, { status: "attempting" }>,
  claim: RunClaimToken,
): RunRecordRefusal | undefined {
  const run = reads.readRun(intent.runId);
  if (claimLost(reads, run, claim)) return { reason: "lost" };
  if (run?.lifecycle.state !== "running" || run.cancelRequested === true || run.pause?.state === "requested"
    || run.envelope.attempt !== intent.runAttempt) {
    return { reason: "invalid-state" };
  }
  try { reads.assertCurrentExecution(intent.runId, claim); }
  catch (error) {
    if (isWorkerExecutionLost(error)) return { reason: "lost" };
    throw error;
  }
  return undefined;
}
