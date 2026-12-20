import type { z } from "zod";
import { FingerprintSchema } from "../identity/ids.js";
import { canonicalJsonStringify } from "../validation/canonical-json.js";
import { sha256Hex } from "../validation/sha256.js";
import { SctSelection, type SctPayrollSnapshot, type SctTarget, type SctProof } from "../../models/ui/ucpath-salary-cost-transfer.js";
import type { SalaryCostTransferRequest } from "../../models/workflows/salary-cost-transfer/input.js";
import type { UcpathJobSummarySchema } from "../../models/ui/ucpath-job-summary.js";
import { sctUsDate, selectSctPayroll, sctComment, validateSctGroups } from "./selection.js";

export function planSctSelection(request: z.output<typeof SalaryCostTransferRequest>, job: z.output<typeof UcpathJobSummarySchema>, payroll: z.output<typeof SctPayrollSnapshot>) {
  if (job.emplId !== request.emplId || canonicalJsonStringify(payroll.request) !== canonicalJsonStringify(request)
    || payroll.fromDate !== sctUsDate(request.effectiveDate)) throw new Error("SCT_SELECTION_INVALID: employee or date range differs from the request");
  const jobs = job.jobRows.filter(row => row.positionNumber.state === "present" && row.positionNumber.value === request.positionNumber);
  if (jobs.length !== 1 || jobs[0].emplRecord !== payroll.emplRecord) throw new Error("SCT_SELECTION_INVALID: position does not identify one resolved employment record");
  const selectedRows = selectSctPayroll(payroll.rows, { positionNumber: request.positionNumber, fromDate: payroll.fromDate, thruDate: payroll.thruDate }, true);
  const selectionDigest = FingerprintSchema.parse(sha256Hex(canonicalJsonStringify({
    request, fromDate: payroll.fromDate, thruDate: payroll.thruDate, emplRecord: payroll.emplRecord, rows: payroll.rows })));
  return SctSelection.parse({ request, expectedName: job.displayedName.trim(), payroll, selectedRows, selectionDigest });
}
export function sctSelectionOf(target: z.output<typeof SctTarget>) {
  switch (target.phase) {
    case "draft": return target.selection;
    case "run": return target.draft.selection;
    case "validate": return target.run.draft.selection;
    case "submit": return target.validation.run.draft.selection;
  }
}
function sctDraftIdOf(target: z.output<typeof SctTarget>) {
  switch (target.phase) {
    case "draft": return undefined;
    case "run": return target.draft.draftId;
    case "validate": return target.run.draft.draftId;
    case "submit": return target.validation.run.draft.draftId;
  }
}
export function sctIdempotencyKey(target: z.output<typeof SctTarget>) {
  const { request } = sctSelectionOf(target);
  return target.phase === "draft" ? ["ucpath:sct", request.emplId, request.positionNumber, request.effectiveDate, "draft"].join("|")
    : ["ucpath:sct", sctDraftIdOf(target), target.phase].join("|");
}
function precedingReceipt(proof: z.output<typeof SctProof>) {
  return proof.phase === "draft" ? proof.selection : proof.phase === "run" ? proof.draft : proof.phase === "validate" ? proof.run : proof.validation;
}
export function assertSctProofTarget(target: z.output<typeof SctTarget>, proof: z.output<typeof SctProof>) {
  const expected = target.phase === "draft" ? target.selection : target.phase === "run" ? target.draft : target.phase === "validate" ? target.run : target.validation;
  const actual = precedingReceipt(proof);
  if (target.phase !== proof.phase || canonicalJsonStringify(expected) !== canonicalJsonStringify(actual)) throw new Error("SCT_RECEIPT_MISMATCH: receipt identifies a different protected target");
  if (proof.phase === "run") validateSctGroups(proof.groups, proof.draft.selection.selectedRows);
  if (proof.phase === "validate" && target.phase === "validate") {
    const choices = target.run.groups.map(({ groupId }) => ({ groupId, label: "Apply Work-study" }));
    if (proof.comments !== target.comments || proof.comments !== sctComment(target.run.groups.map(group => group.dates)).comment
      || canonicalJsonStringify(choices) !== canonicalJsonStringify(proof.choices)) throw new Error("SCT_RECEIPT_MISMATCH: redistribution differs");
  }
  if (proof.phase === "draft" && proof.displayedName !== proof.selection.expectedName) throw new Error("SCT_RECEIPT_MISMATCH: saved draft names a different person");
}

export function sctTargetDigest(target: z.output<typeof SctTarget>) {
  return FingerprintSchema.parse(sha256Hex(canonicalJsonStringify(target)));
}
