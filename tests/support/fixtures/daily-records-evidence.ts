import { RunEvidenceReceiptSchema } from "../../../src/models/trust/evidence.js";
import { FingerprintSchema } from "../../../src/rules/identity/ids.js";
import { cleanReceiptOf, runRecordOf, uuidOf } from "../helpers/backend/dashboard-harness.js";

const day = "2026-08-03";
const endedAt = `${day}T16:00:00Z`;
const keyOf = () => FingerprintSchema.parse("f".repeat(64));

export function dailyRecordsEvidenceFixture(dryRun: boolean) {
  const run = runRecordOf({ seed: 81, dryRun, enqueuedAt: `${day}T15:00:00Z`, lifecycle: { state: "terminal", outcome: "done", endedAt } });
  const { workflow, traceId, contractFingerprint, configFingerprint } = run.envelope;
  const receipt = RunEvidenceReceiptSchema.parse({ ...cleanReceiptOf({ seed: 81, workflow }),
    traceId, descriptorFingerprint: contractFingerprint, configFingerprint, actions: [
      { id: uuidOf(8201), taskId: "onbase/upload-import", kind: "commit", writeState: "verified", proofRef: uuidOf(8202),
        occurredAt: endedAt, proved: { system: "onbase", idempotencyKeyDigest: "b".repeat(64), completion: "upload-verify",
          proofSource: "normal-output", recordedAt: endedAt,
          values: [{ key: "documentId", state: "allowed", classification: "direct-identifier", transform: "allow", value: "80001" }] } },
      { id: uuidOf(8203), taskId: "onbase/upload-import", kind: "commit", writeState: "committed",
        occurredAt: endedAt, proved: { system: "onbase", idempotencyKeyDigest: "c".repeat(64), completion: "upload-verify",
          proofSource: "live-probe", recordedAt: endedAt,
          values: [{ key: "documentId", state: "allowed", classification: "direct-identifier", transform: "allow", value: "80002" }] } },
      { id: uuidOf(8204), taskId: "onbase/upload-import", kind: "commit", writeState: "unknown", occurredAt: endedAt },
    ] });
  return { run, evidence: { workflow, day, keyOf, receipt, result: undefined, failure: undefined, checkpoints: { latest: () => undefined } } };
}
