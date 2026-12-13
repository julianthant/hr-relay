import { sourceColumnId } from "../../../src/models/intake/mapping.js";
import { deriveIdempotencyKeyDigest } from "../../../src/rules/write-safety/write-safety.js";

export const UUID_1 = "11111111-1111-4111-8111-111111111111";
export const UUID_2 = "22222222-2222-4222-8222-222222222222";
export const UUID_3 = "33333333-3333-4333-8333-333333333333";
export const UUID_4 = "44444444-4444-4444-8444-444444444444";
export const UUID_5 = "55555555-5555-4555-8555-555555555555";
export const UUID_6 = "66666666-6666-4666-8666-666666666666";
export const UUID_7 = "77777777-7777-4777-8777-777777777777";
export const UUID_8 = "88888888-8888-4888-8888-888888888888";
export const HASH_A = "a".repeat(64);
export const HASH_B = "b".repeat(64);
export const HASH_C = "c".repeat(64);
export const NOW = "2026-07-31T17:00:00.000Z";
export const LATER = "2026-07-31T17:01:00.000Z";
export const LATEST = "2026-07-31T17:02:00.000Z";
export const IDEMPOTENCY_KEY = "10101010|termination|2026-08-01";
export const IDEMPOTENCY_KEY_DIGEST = deriveIdempotencyKeyDigest("ucpath", IDEMPOTENCY_KEY);

const BASE_COMMAND = {
  commandId: UUID_1,
  requestedAt: NOW,
  requestedBy: "local-operator",
  source: "dashboard",
};

const RUN_TARGET = { runId: UUID_2, expectedVersion: 1 };
const INTAKE_TARGET = { intakeSessionId: UUID_3, expectedVersion: 1 };

const SOURCE_COLUMN_ID = sourceColumnId("Employee ID#", 1);
const WORKER_MEMBER = { workerId: "worker-1", lifetimeId: UUID_3, expectedVersion: 1 };
const WORKER_TARGET = { ...WORKER_MEMBER, workflowId: "onboarding" };
export const COMMAND_FIXTURES: readonly unknown[] = [
  { ...BASE_COMMAND, family: "start", type: "start-run", target: { workflowId: "onboarding", startPlanId: UUID_3, expectedVersion: 1 }, payload: { descriptorFingerprint: HASH_A, configFingerprint: HASH_B, ingressSchemaHash: HASH_C, canonicalInputSchemaHash: HASH_A, inputFingerprint: HASH_C } },
  { ...BASE_COMMAND, family: "intake", type: "inspect-intake", target: INTAKE_TARGET, payload: { sheet: "Cohort A", headerRowIndex: 2 } },
  { ...BASE_COMMAND, family: "intake", type: "confirm-intake-mapping", target: INTAKE_TARGET, payload: { targetFieldId: "emplId", sourceColumnId: SOURCE_COLUMN_ID, headerFingerprint: HASH_A } },
  { ...BASE_COMMAND, family: "intake", type: "correct-intake-row", target: INTAKE_TARGET, payload: { sourceRow: 17, field: "emplId", correctedValue: "10456712" } },
  { ...BASE_COMMAND, family: "intake", type: "exclude-intake-row", target: INTAKE_TARGET, payload: { sourceRow: 31, reason: "Source row is not in scope" } },
  { ...BASE_COMMAND, family: "intake", type: "validate-intake", target: INTAKE_TARGET },
  { ...BASE_COMMAND, family: "intake", type: "enqueue-intake-manifest", target: INTAKE_TARGET, payload: { dryRun: false } },
  { ...BASE_COMMAND, family: "worker-browser", type: "plan-worker-count", target: { workflowId: "onboarding", expectedVersion: 1 }, payload: { desiredWorkers: 2 } },
  { ...BASE_COMMAND, family: "worker-browser", type: "spawn-worker", target: { workflowId: "onboarding", expectedVersion: 1 }, payload: { workerId: "worker-1" } },
  { ...BASE_COMMAND, family: "worker-browser", type: "stop-worker", target: WORKER_TARGET },
  { ...BASE_COMMAND, family: "worker-browser", type: "pause-worker", target: WORKER_TARGET },
  { ...BASE_COMMAND, family: "worker-browser", type: "resume-worker", target: WORKER_TARGET },
  { ...BASE_COMMAND, family: "worker-browser", type: "refresh-browser", target: { ...WORKER_MEMBER, browserSessionId: UUID_4 } },
  { ...BASE_COMMAND, family: "worker-browser", type: "reopen-browser", target: { ...WORKER_MEMBER, browserSessionId: UUID_4 } },
  { ...BASE_COMMAND, family: "settings", type: "apply-settings", target: { expectedRevision: 1 }, payload: { settingsSchemaHash: HASH_A, patchFingerprint: HASH_B, patch: { "browser.headless": { set: false } } } },
  ...["retry", "recover-run", "cancel", "bump", "delete"].map((type) => ({ ...BASE_COMMAND, family: "run", type, target: RUN_TARGET })),
  { ...BASE_COMMAND, family: "run", type: "rename", target: RUN_TARGET, payload: { displayName: "Summer onboarding" } },
  { ...BASE_COMMAND, family: "run", type: "recheck-write", target: { ...RUN_TARGET, writeIntentId: UUID_4, intentGeneration: 1, writeAttemptId: UUID_5, bindingProofDigest: HASH_A }, payload: { occurrenceKeyDigest: IDEMPOTENCY_KEY_DIGEST } },
  { ...BASE_COMMAND, family: "run", type: "resolve-write-absent", target: { ...RUN_TARGET, writeIntentId: UUID_4, intentGeneration: 1, writeAttemptId: UUID_5, bindingProofDigest: HASH_A }, payload: { occurrenceKeyDigest: IDEMPOTENCY_KEY_DIGEST } },
  { ...BASE_COMMAND, family: "gate", type: "resolve-gate", target: { runId: UUID_2, gateId: "identity-approval", expectedVersion: 1 }, payload: { result: { schemaHash: HASH_A, value: "approved" } } },
  { ...BASE_COMMAND, family: "notification", type: "notification-read", target: { notificationId: UUID_3, actorId: "local-operator", expectedVersion: 1 } },
  { ...BASE_COMMAND, family: "notification", type: "notification-unread", target: { notificationId: UUID_3, actorId: "local-operator", expectedVersion: 1 } },
  { ...BASE_COMMAND, family: "notification", type: "notification-snooze", target: { notificationId: UUID_3, actorId: "local-operator", expectedVersion: 1 } },
  { ...BASE_COMMAND, family: "notification", type: "notification-unsnooze", target: { notificationId: UUID_3, actorId: "local-operator", expectedVersion: 1 } },
  { ...BASE_COMMAND, family: "notification", type: "notification-read-all", target: { actorId: "local-operator", members: [{ notificationId: UUID_3, expectedVersion: 1 }], matchingCount: 1 } },
  { ...BASE_COMMAND, family: "notification", type: "notification-unread-all", target: { actorId: "local-operator", members: [{ notificationId: UUID_3, expectedVersion: 1 }], matchingCount: 1 } },
  { ...BASE_COMMAND, family: "notification", type: "notification-snooze-all", target: { actorId: "local-operator", members: [{ notificationId: UUID_3, expectedVersion: 1 }], matchingCount: 1 } },
  { ...BASE_COMMAND, family: "notification", type: "notification-unsnooze-all", target: { actorId: "local-operator", members: [{ notificationId: UUID_3, expectedVersion: 1 }], matchingCount: 1 } },
  { ...BASE_COMMAND, family: "notification", type: "notification-clear", target: { actorId: "local-operator", members: [{ notificationId: UUID_3, expectedVersion: 1 }], matchingCount: 1 } },
  ...["pause", "resume"].map(type => ({ ...BASE_COMMAND, family: "run", type, target: RUN_TARGET })),
  { ...BASE_COMMAND, family: "application", type: "pause-all", target: { runtimeGeneration: 1 }, payload: { targets: [RUN_TARGET] } },
  { ...BASE_COMMAND, family: "application", type: "pause-all-and-quit", target: { runtimeGeneration: 1 }, payload: { confirmed: true, targets: [RUN_TARGET] } },
  { ...BASE_COMMAND, family: "run", type: "resolve-workbook-reference-row", target: { runId: UUID_1, expectedVersion: 1,
    libraryId: UUID_2, typeId: "onboarding-roster", referenceDigest: HASH_A, key: "hire@example.test",
    workbookVersion: 2, gateId: "roster-choice" }, payload: { sheetId: "sheet-1", rowId: "row-1" } },
  { ...BASE_COMMAND, family: "ocr-review", type: "correct-ocr-record", target: { runId: UUID_2, expectedRevision: 1 },
    payload: { recordId: `${HASH_A}#emergency-contact#1`, assertedEid: null,
      fields: { answers: [{ path: "employee.name", state: "absent", reason: "blank" }], blockingPaths: ["employee.name"], answersFingerprint: HASH_A } } },
  ...["discard-ocr-record", "restore-ocr-record"].map(type => ({ ...BASE_COMMAND, family: "ocr-review", type,
    target: { runId: UUID_2, expectedRevision: 1 }, payload: { recordId: `${HASH_A}#emergency-contact#1` } })),
  { ...BASE_COMMAND, family: "ocr-review", type: "add-ocr-record", target: { runId: UUID_2, expectedRevision: 1 },
    payload: { pages: [{ pageKind: "emergency-contact", sourcePage: 1 }] } },
  { ...BASE_COMMAND, family: "run", type: "fail-read-back", target: { ...RUN_TARGET, writeIntentId: UUID_4, intentGeneration: 1, writeAttemptId: UUID_5, bindingProofDigest: HASH_A }, payload: { occurrenceKeyDigest: IDEMPOTENCY_KEY_DIGEST } },
];
