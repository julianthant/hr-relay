import { admitOcrExtraction } from "../../../src/models/ocr/extraction.js";
import { OcrReviewRecordSchema } from "../../../src/models/ocr/review-record.js";
import { OcrApprovalReferenceSchema } from "../../../src/models/workflows/ocr/result.js";
import { OathTargetSchema } from "../../../src/models/systems/ucpath/oath-signature.js";
import { CrmOathWitnessSchema } from "../../../src/models/systems/crm/read-oath-witness.js";
import { oathProfileExample } from "../../../src/models/systems/ucpath/oath-contract.js";

export const OATH_TARGET = OathTargetSchema.parse({ emplId: "10000001", expectedName: "Example, Alex", signatureDate: "2026-11-01" });
export const OATH_WITNESS = CrmOathWitnessSchema.parse({ state: "signed", emplId: OATH_TARGET.emplId, displayedName: OATH_TARGET.expectedName,
  employmentDate: "2026-10-01", signatureDate: OATH_TARGET.signatureDate, signatureTime: "1:27 PM", recordId: "fixture-oath-record" });
export const OATH_APPROVAL = OcrApprovalReferenceSchema.parse({ sourceRunId: "00000000-0000-4000-8000-000000000001",
  snapshotId: "00000000-0000-4000-8000-000000000002", revision: 1, digest: "a".repeat(64) });
export const OATH_PROFILE = oathProfileExample;

type SubmittedDate = Readonly<{ state: "read"; raw: string; confidence: number }> | Readonly<{ state: "absent"; reason: "blank" | "illegible" }>;

export function approvedOathRecord(signatureDate: SubmittedDate = { state: "read", raw: "11/01/2026", confidence: 1 }) {
  const sourceSha256 = "b".repeat(64);
  const admitted = admitOcrExtraction({ formType: "oath", source: { kind: "operator", actorId: "local-operator" },
    readAt: "2026-11-01T12:00:00.000Z", sourceSha256, sourcePage: 1, pageKind: "oath", record: { answers: {
      printedName: { state: "read", raw: "Example, Alex", confidence: 1 }, employeeId: { state: "read", raw: "10000001", confidence: 1 },
      signatureDate, employeeSigned: { state: "read", raw: "yes", confidence: 1 },
      officerSigned: { state: "read", raw: "yes", confidence: 1 },
    } } });
  if (!admitted.admitted || admitted.extraction.record === null) throw new Error("Oath fixture must be admitted");
  return OcrReviewRecordSchema.parse({ recordId: `${sourceSha256}#oath#1`, fields: admitted.extraction.record, assertedEid: "10000001", discarded: false });
}
