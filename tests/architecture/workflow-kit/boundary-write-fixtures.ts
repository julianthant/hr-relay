import { deriveWriteAuthorityReason } from "../../../src/rules/write-safety/write-authority-reason.js";
import { currentAtomicWriteFixture } from "../../support/helpers/timeline-write-fixture.js";
import { CommandAuditRecordSchema, CommandRequestSchema, CommandResultSchema, CommandTargetReferenceSchema, GateCommandRequestSchema, IntakeCommandRequestSchema, NotificationCommandRequestSchema, RunCommandRequestSchema, SettingsCommandRequestSchema, WorkerBrowserCommandRequestSchema } from "../../../src/rules/commands/commands.js";
import { GateResultRecordSchema } from "../../../src/models/workflow/gates.js";
import { LedgerEntryPayloadSchema, LedgerEntrySchema, WriteCommittedSpanOutboxPayloadSchema } from "../../../src/rules/runs/ledger.js";
import { NotificationRecordSchema } from "../../../src/models/notifications/notifications.js";
import { NegativeSettlementDecisionSchema, NegativeSettlementEvaluationInputSchema, RecoveryProbeVerdictSchema } from "../../../src/rules/write-safety/negative-settlement.js";
import { NegativeSettlementPolicySchema, SubjectEvidenceSchema, SubjectProofSchema, TransactionOutcomeSchema, WriteAttemptRecordSchema, WriteBindingProofSchema, WriteIntentRecordSchema } from "../../../src/rules/write-safety/write-safety.js";
import { AtomicWriteCommitInputSchema, AtomicWriteCommitReportSchema, PermanentWriteResolutionSchema, WriteFenceInputSchema } from "../../../src/backend/storage/sqlite/index.js";
import {
  ABSENCE_1, ABSENCE_2, ATOMIC_WRITE_COMMIT, COMMITTED_OUTCOME, GATE_RESULT, IDEMPOTENCY_KEY,
  IDEMPOTENCY_KEY_DIGEST, LEDGER_OUTBOX_RECORD, LEDGER_PAYLOAD, NOTIFICATION, SPAN_OUTBOX_PAYLOAD,
  SPAN_OUTBOX_RECORD, SUBJECT_EVIDENCE, SUBJECT_PROOF, UNSCOPED_PROOF, WRITE_ATTEMPT, WRITE_INTENT_ATTEMPTING,
} from "../../support/fixtures/phase1c-contract-fixtures.js";
import { COMMAND_FIXTURES } from "../../support/fixtures/phase1c-command-fixtures.js";
import { UUID_1, UUID_2, UUID_3, HASH_A, HASH_B, NOW } from "./boundary-run-fixtures.js";
import type { BoundarySchemaFixture } from "./boundary-schema-fixtures.js";

const commandFixtures = (family: string): readonly unknown[] => COMMAND_FIXTURES.filter(
  (fixture) => (fixture as { readonly family: string }).family === family,
);
const COMMAND_RESULT = {
  state: "applied",
  commandId: UUID_1,
  affectedTargets: [{ family: "start", workflowId: "onboarding", startPlanId: UUID_3, expectedVersion: 1 }],
};
const COMMAND_AUDIT = {
  auditId: UUID_2,
  request: COMMAND_FIXTURES[0],
  result: COMMAND_RESULT,
  completedAt: NOW,
  versionChanges: [],
  affectedDependencyIds: [],
};
const PRESENT_PROOF_REFERENCE = {
  proofSchemaHash: HASH_A,
  proofFingerprint: HASH_B,
  evidenceRef: `observation:${UUID_3}`,
};
const STABILIZED_POLICY = {
  kind: "stabilized",
  minSinceFenceMs: 60_000,
  consistentReads: 2,
  minBetweenReadsMs: 60_000,
  requireSameSourceState: true,
};
const NEGATIVE_EVALUATION = {
  writeIntentId: UUID_1,
  generation: 1,
  idempotencyKeyDigest: IDEMPOTENCY_KEY_DIGEST,
  authoritativeSource: ABSENCE_1.source,
  authoritativeSourceState: ABSENCE_1.sourceState,
  queryDigest: ABSENCE_1.queryDigest,
  fencedAt: NOW,
  policy: STABILIZED_POLICY,
  verdicts: [{ state: "absent", evidence: ABSENCE_1 }, { state: "absent", evidence: ABSENCE_2 }],
};
const SAFE_SETTLEMENT = {
  state: "safe-to-retry",
  writeIntentId: UUID_1,
  generation: 1,
  decidedAt: "2026-07-31T17:03:00.000Z",
  evidence: [ABSENCE_1, ABSENCE_2],
};
const WRITE_INTENT_FIXTURES = [
  {
    writeIntentId: UUID_1,
    workflowId: "separation",
    itemId: UUID_3,
    taskId: "ucpath/terminate-person",
    system: "ucpath",
    idempotencyKey: IDEMPOTENCY_KEY,
    idempotencyKeyDigest: IDEMPOTENCY_KEY_DIGEST,
    generation: 1,
    status: "observed-present",
    observedProof: { schemaHash: HASH_A, value: "T123" },
    observedAt: NOW,
    version: 1,
    createdAt: NOW,
    updatedAt: NOW,
  },
  WRITE_INTENT_ATTEMPTING,
  { ...WRITE_INTENT_ATTEMPTING, status: "committed", completionProof: { schemaHash: HASH_A, value: "T123" }, confirmedAt: ABSENCE_1.observedAt },
  { ...WRITE_INTENT_ATTEMPTING, status: "retryable", settlement: SAFE_SETTLEMENT, resolvedAt: ABSENCE_2.observedAt },
  { ...WRITE_INTENT_ATTEMPTING, status: "parked", parkedCode: "operator-required", message: "Manual confirmation required", authorityReason: deriveWriteAuthorityReason("manual-confirmation-required", "proof", "Synthetic verifier requires manual confirmation") },
];
const WRITE_ATTEMPT_FIXTURES = [
  WRITE_ATTEMPT,
  { ...WRITE_ATTEMPT, outcome: { state: "committed", completionProof: { schemaHash: HASH_A, value: "T123" }, confirmedAt: ABSENCE_1.observedAt } },
  { ...WRITE_ATTEMPT, outcome: { state: "safe-to-retry", settlement: SAFE_SETTLEMENT } },
  { ...WRITE_ATTEMPT, outcome: { state: "parked", code: "operator-required", message: "Manual confirmation required", authorityReason: deriveWriteAuthorityReason("manual-confirmation-required", "proof", "Synthetic verifier requires manual confirmation") } },
];
const LEDGER_ENTRY = { outboxId: UUID_1, seq: 0, payload: LEDGER_PAYLOAD };

export const COMMAND_AND_WRITE_SCHEMAS: readonly BoundarySchemaFixture[] = [
  { name: "IntakeCommandRequest", schema: IntakeCommandRequestSchema, fixtures: commandFixtures("intake") },
  { name: "WorkerBrowserCommandRequest", schema: WorkerBrowserCommandRequestSchema, fixtures: commandFixtures("worker-browser") },
  { name: "SettingsCommandRequest", schema: SettingsCommandRequestSchema, fixtures: commandFixtures("settings") },
  { name: "RunCommandRequest", schema: RunCommandRequestSchema, fixtures: commandFixtures("run") },
  { name: "GateCommandRequest", schema: GateCommandRequestSchema, fixtures: commandFixtures("gate") },
  { name: "NotificationCommandRequest", schema: NotificationCommandRequestSchema, fixtures: commandFixtures("notification") },
  { name: "CommandRequest", schema: CommandRequestSchema, fixtures: COMMAND_FIXTURES },
  { name: "CommandTargetReference", schema: CommandTargetReferenceSchema, fixtures: [
    { family: "start", workflowId: "onboarding", startPlanId: UUID_1, expectedVersion: 1 },
    { family: "intake", intakeSessionId: UUID_1 },
    { family: "worker-browser", workerId: "worker-1" },
    { family: "settings", revision: 1 },
    { family: "run", runId: UUID_1 },
    { family: "gate", runId: UUID_1, gateId: "identity-approval" },
    { family: "notification", notificationId: UUID_1 },
  ] },
  { name: "CommandResult", schema: CommandResultSchema, fixtures: [
    COMMAND_RESULT,
    { state: "conflict", commandId: UUID_1, currentVersion: 2, message: "Target changed" },
    { state: "rejected", commandId: UUID_1, code: "policy-refused", message: "Policy refused the command" },
  ] },
  { name: "CommandAuditRecord", schema: CommandAuditRecordSchema, fixtures: [COMMAND_AUDIT] },
  { name: "GateResultRecord", schema: GateResultRecordSchema, fixtures: [GATE_RESULT] },
  { name: "NotificationRecord", schema: NotificationRecordSchema, fixtures: [
    NOTIFICATION,
    { ...NOTIFICATION, notificationId: UUID_1, trigger: "verified-done", channel: "inbox", status: "read", snooze: { state: "snoozed", until: "2026-07-31T18:00:00.000Z" }, links: [{ kind: "failure", failureId: UUID_2, runId: UUID_3 }] },
    { ...NOTIFICATION, notificationId: UUID_2, links: [{ kind: "storage", diagnosticFingerprint: HASH_B }] },
  ] },
  { name: "SubjectEvidence", schema: SubjectEvidenceSchema, fixtures: [
    SUBJECT_EVIDENCE,
    { kind: "artifact", artifactId: UUID_1, bindingDigest: HASH_A },
    { kind: "catalog", catalogKey: "annual-dates", bindingDigest: HASH_A },
  ] },
  { name: "SubjectProof", schema: SubjectProofSchema, fixtures: [SUBJECT_PROOF] },
  { name: "WriteBindingProof", schema: WriteBindingProofSchema, fixtures: [SUBJECT_PROOF, UNSCOPED_PROOF] },
  { name: "RecoveryProbeVerdict", schema: RecoveryProbeVerdictSchema, fixtures: [
    { state: "present", proof: PRESENT_PROOF_REFERENCE },
    { state: "absent", evidence: ABSENCE_1 },
    { state: "ambiguous", matches: 2, observedAt: ABSENCE_1.observedAt, queryDigest: HASH_A, evidence: [`observation:${UUID_1}`, `observation:${UUID_2}`] },
    { state: "unknown", reason: "probe timed out", observedAt: ABSENCE_1.observedAt },
  ] },
  { name: "NegativeSettlementPolicy", schema: NegativeSettlementPolicySchema, fixtures: [STABILIZED_POLICY, { kind: "operator-only", reason: "no trustworthy negative read" }] },
  { name: "NegativeSettlementEvaluationInput", schema: NegativeSettlementEvaluationInputSchema, fixtures: [NEGATIVE_EVALUATION] },
  { name: "NegativeSettlementDecision", schema: NegativeSettlementDecisionSchema, fixtures: [
    SAFE_SETTLEMENT,
    { state: "wait", writeIntentId: UUID_1, generation: 1, decidedAt: NOW, notBefore: ABSENCE_1.observedAt, observationsNeeded: 1 },
    { state: "parked", writeIntentId: UUID_1, generation: 1, decidedAt: NOW, code: "unknown", reason: "probe timed out" },
  ] },
  { name: "WriteIntentRecord", schema: WriteIntentRecordSchema, fixtures: WRITE_INTENT_FIXTURES },
  { name: "WriteAttemptRecord", schema: WriteAttemptRecordSchema, fixtures: WRITE_ATTEMPT_FIXTURES },
  { name: "TransactionOutcome", schema: TransactionOutcomeSchema, fixtures: [
    COMMITTED_OUTCOME,
    { disposition: "already-present", proofSource: "live-probe", proof: COMMITTED_OUTCOME.proof, output: COMMITTED_OUTCOME.output, observedAt: ABSENCE_1.observedAt },
  ], openFixturePaths: ["output.value"] },
  { name: "LedgerEntryPayload", schema: LedgerEntryPayloadSchema, fixtures: [
    LEDGER_PAYLOAD,
    { ...LEDGER_PAYLOAD, subject: { state: "absent" }, externalOccurredAt: { state: "present", value: ABSENCE_1.observedAt } },
  ] },
  { name: "LedgerEntry", schema: LedgerEntrySchema, fixtures: [LEDGER_ENTRY] },
  { name: "WriteCommittedSpanOutboxPayload", schema: WriteCommittedSpanOutboxPayloadSchema, fixtures: [SPAN_OUTBOX_PAYLOAD], openFixturePaths: ["outcome.output.value"] },
  { name: "WriteFenceInput", schema: WriteFenceInputSchema, fixtures: [{ intent: WRITE_INTENT_ATTEMPTING, attempt: WRITE_ATTEMPT, claim: { workerId: "fixture-worker", claimGeneration: 1 } }] },
  { name: "PermanentWriteResolution", schema: PermanentWriteResolutionSchema, fixtures: [
    { state: "refused", refusal: { reason: "lost" } },
    { state: "refused", refusal: { reason: "invalid-state" } },
    { state: "fenced", intent: WRITE_INTENT_ATTEMPTING, attempt: WRITE_ATTEMPT },
    { state: "recorded-observed-present", intent: WRITE_INTENT_FIXTURES[0] },
    { state: "existing", intent: WRITE_INTENT_FIXTURES[2] },
  ] },
  { name: "AtomicWriteCommitInput", schema: AtomicWriteCommitInputSchema, fixtures: [currentAtomicWriteFixture(ATOMIC_WRITE_COMMIT)], openFixturePaths: ["outcome.output.value", "committedSpan.outcome.output.value"] },
  { name: "AtomicWriteCommitReport", schema: AtomicWriteCommitReportSchema, fixtures: [{
    state: "committed",
    intent: {
      ...WRITE_INTENT_ATTEMPTING,
      status: "committed",
      completionProof: LEDGER_PAYLOAD.proof,
      confirmedAt: LEDGER_OUTBOX_RECORD.createdAt,
    },
    attempt: {
      ...WRITE_ATTEMPT,
      outcome: {
        state: "committed",
        completionProof: LEDGER_PAYLOAD.proof,
        confirmedAt: LEDGER_OUTBOX_RECORD.createdAt,
      },
      recordedAt: LEDGER_OUTBOX_RECORD.createdAt,
    },
    transaction: LEDGER_OUTBOX_RECORD.payload.entry,
    committedSpan: SPAN_OUTBOX_RECORD.payload,
  }], openFixturePaths: ["committedSpan.outcome.output.value"] },
];
