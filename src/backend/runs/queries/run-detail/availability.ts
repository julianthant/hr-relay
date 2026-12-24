import { cancelledSave } from "../../../storage/sqlite/cancelled-save.js";
import type { RunDetailQueryDeps, RunDetailTrustDeps } from "../run-detail-types.js";
import type { RunRecord } from "../../../../models/run/record.js";
import { runResultCurrent } from "../../../storage/sqlite/delegation-refresh.js";
import type { RunCaptureAvailabilityWire } from "../../../../models/dashboard/run-detail.js";
import { readStoredRunWorkflow } from "../stored-run-read.js";

const IDENTITY_GATE_ID = "identity-approval";

export function runWorkflowAvailable(deps: Pick<RunDetailQueryDeps, "canonical" | "descriptors">, run: RunRecord): boolean {
  return readStoredRunWorkflow(deps, run).state === "registered";
}

export function cancelledQuestion(deps: RunDetailQueryDeps, run: RunRecord) {
  const repositories = deps.canonical?.database.authority;
  return repositories === undefined ? undefined : cancelledSave(repositories, run)?.intent;
}

export function availableSections(
  workflowAvailable: boolean,
  authority: RunRecord,
  trust?: RunDetailTrustDeps,
  { captures, review = false, cancelled = false }: { cancelled?: boolean; captures?: RunCaptureAvailabilityWire; review?: boolean } = {},
): readonly ("logs" | "receipt" | "context-data" | "context-attempts" | "failure" | "captures" | "parked-write" | "identity-gate" | "review" | "workbook-writes")[] {
  const { lifecycle } = authority;
  const terminal = lifecycle.state === "terminal";
  const settled = runResultCurrent(authority) && authority.lifecycle.outcome !== "interrupted";
  return [
    "logs",
    ...workflowSections(workflowAvailable, authority, { review, settled, trust }),
    "context-data",
    "context-attempts",
    ...(terminal && lifecycle.outcome === "failed" && trust !== undefined
      ? (["failure"] as const)
      : []),
    ...(captures?.state === "available" ? (["captures"] as const) : []),
    ...(lifecycle.state === "parked-write" || cancelled ? (["parked-write"] as const) : []),
    ...(lifecycle.state === "parked-gate" && String(lifecycle.gateId) === IDENTITY_GATE_ID ? (["identity-gate"] as const) : []),
  ];
}

function workflowSections(available: boolean, authority: RunRecord,
  { review, settled, trust }: { review: boolean; settled: boolean; trust?: RunDetailTrustDeps }) {
  if (!available) return [];
  return [
    ...(review ? ["review"] as const : []),
    ...(authority.input.workbookReferences !== undefined ? ["workbook-writes"] as const : []),
    ...(settled && trust !== undefined && trust.receiptAvailable?.(authority.envelope.runId) !== false ? (["receipt"] as const) : []),
  ];
}
