import type { RunDetailQueryDeps, RunDetailTrustDeps } from "../run-detail-types.js";
import type { RunRecord } from "../../../../models/run/record.js";
import { runResultCurrent } from "../../../storage/sqlite/delegation-refresh.js";
import type { RunCaptureAvailabilityWire } from "../../../../models/dashboard/run-detail.js";
import { readStoredRunWorkflow } from "../stored-run-read.js";

// Only the identity gate holds an identity review; other gates serve their decision on the run's gate.
const IDENTITY_GATE_ID = "identity-approval";

export function runWorkflowAvailable(deps: Pick<RunDetailQueryDeps, "canonical" | "descriptors">, run: RunRecord): boolean {
  return readStoredRunWorkflow(deps, run).state === "registered";
}

export function availableSections(
  workflowAvailable: boolean,
  authority: RunRecord,
  trust?: RunDetailTrustDeps,
  captures?: RunCaptureAvailabilityWire,
  review = false,
): readonly ("logs" | "receipt" | "context-data" | "context-attempts" | "failure" | "captures" | "parked-write" | "identity-gate" | "review" | "workbook-writes")[] {
  const { lifecycle } = authority;
  const terminal = lifecycle.state === "terminal";
  const settled = runResultCurrent(authority) && authority.lifecycle.outcome !== "interrupted";
  return [
    "logs",
    ...(workflowAvailable && review ? ["review"] as const : []),
    ...(workflowAvailable && authority.input.workbookReferences !== undefined ? ["workbook-writes"] as const : []),
    ...(workflowAvailable && settled && trust !== undefined && trust.receiptAvailable?.(authority.envelope.runId) !== false ? (["receipt"] as const) : []),
    "context-data",
    "context-attempts",
    ...(terminal && lifecycle.outcome === "failed" && trust !== undefined
      ? (["failure"] as const)
      : []),
    ...(captures?.state === "available" ? (["captures"] as const) : []),
    ...(lifecycle.state === "parked-write" ? (["parked-write"] as const) : []),
    ...(lifecycle.state === "parked-gate" && String(lifecycle.gateId) === IDENTITY_GATE_ID ? (["identity-gate"] as const) : []),
  ];
}
