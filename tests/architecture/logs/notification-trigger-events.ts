import { MAXIMAL_FAILURE } from "../../support/fixtures/advisory-prompt-fixtures.js";
import { UUID_1 } from "../../support/fixtures/phase1c-contract-fixtures.js";

export const TRIGGER_EVENTS: readonly Record<string, unknown>[] = [
  {
    kind: "run-failed",
    runId: MAXIMAL_FAILURE.runId,
    workflowId: "person-lookup",
    failureId: MAXIMAL_FAILURE.failureId,
    failureFingerprint: MAXIMAL_FAILURE.fingerprint,
    code: "SUBJECT_MISMATCH",
  },
  {
    kind: "subject-mismatch",
    runId: MAXIMAL_FAILURE.runId,
    workflowId: "person-lookup",
    failureId: MAXIMAL_FAILURE.failureId,
    failureFingerprint: MAXIMAL_FAILURE.fingerprint,
  },
  { kind: "gate-opened", runId: MAXIMAL_FAILURE.runId, workflowId: "person-lookup", gateId: "confirm-person" },
  { kind: "write-parked", runId: MAXIMAL_FAILURE.runId, workflowId: "person-lookup", writeIntentId: UUID_1 },
  {
    kind: "repeating-failure",
    runId: MAXIMAL_FAILURE.runId,
    workflowId: "person-lookup",
    failureId: MAXIMAL_FAILURE.failureId,
    failureFingerprint: MAXIMAL_FAILURE.fingerprint,
    occurrences: 5,
    threshold: 3,
  },
  { kind: "storage-degraded", concern: "backup", state: "degraded", diagnosticFingerprint: "ab".repeat(32) },
  { kind: "verified-done", runId: MAXIMAL_FAILURE.runId, workflowId: "person-lookup" },
];
