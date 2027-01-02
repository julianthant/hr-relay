import { z } from "zod";
import type { RunRecord } from "../../../models/run/record.js";
import type { RunResultRecord } from "../../../models/run/result.js";
import type { RunEvidenceReceipt } from "../../../models/trust/evidence.js";
import { InquiryProofSchema, staffCheckCardLine } from "../../../models/systems/servicenow/inquiry.js";
import { VerifiedWriteDispositionSchema } from "../../../models/write-safety/write-resolution.js";
import { hasProtectedTransactionInput } from "../../../models/write-safety/protected-input.js";

const checkedResult = z.strictObject({ disposition: VerifiedWriteDispositionSchema, proof: InquiryProofSchema });

function matchesReceipt(receipt: RunEvidenceReceipt, envelope: RunRecord["envelope"]) {
  return receipt.workflowId === envelope.workflow && receipt.runId === envelope.runId && receipt.attempt === envelope.attempt
    && receipt.traceId === envelope.traceId && receipt.descriptorFingerprint === envelope.contractFingerprint;
}

export function inquiryCheck(run: RunRecord, receipt: RunEvidenceReceipt | undefined, read: () => RunResultRecord | undefined) {
  const { envelope, completion } = run;
  if (envelope.dryRun || completion?.kind !== "done" || hasProtectedTransactionInput(run)
    || !receipt?.actions.some(action => action.taskId === "servicenow/submit-inquiry" && action.proved?.proofSource === "operator-attestation")) return;
  const result = read();
  if (result === undefined) return;
  if (result.runId !== envelope.runId || result.workflowId !== envelope.workflow || result.attempt !== envelope.attempt
    || result.contractFingerprint !== envelope.contractFingerprint || result.resultDigest !== completion.resultDigest
    || !matchesReceipt(receipt, envelope)) throw new Error("OATH_INQUIRY_UNPROVED");
  const { proof } = checkedResult.parse(result.result.value);
  return { label: `Checked by staff · ${proof.ticketNumber} · ${proof.checkedBy} · ${proof.checkedAt}`, cardLine: staffCheckCardLine(proof), at: proof.checkedAt };
}
