import { RunRecordSchema } from "../../../src/models/run/record.js";
import { createRunTerminalEvidenceResult, deriveTerminalFailureDigest, RunTerminalEvidenceResultSchema, RunResultRecordSchema, TerminalDependencyRecordSchema, deriveCheckpointOutputDigest, deriveCheckpointProvenanceDigest, deriveRunResultDigest, deriveTerminalDependencyDigest } from "../../../src/models/run/result.js";
import { RunCompletionSchema, completionFromAuthorization } from "../../../src/models/run/completion.js";
import { z } from "zod";
import { TerminalDependencyEvidenceSchema } from "../../../src/backend/runs/lifecycle/run-result.js";
import { manualClock } from "../../../src/rules/time/clock.js";
import { FailureTerminalAuthorizationRecordSchema, TerminalAuthorizationRecordSchema } from "../../../src/models/run/terminal-authorization.js";
import { RunCheckpointRecordSchema } from "../../../src/models/workflow/checkpoint.js";
import { childRunOutcomeSchema } from "../../../src/models/workflow/graph.js";
import { FailureRecordSchema } from "../../../src/models/trust/failure.js";
import { FailureTerminalizationReportSchema, FailureTerminalizationRequestSchema, SuccessTerminalizationReportSchema, SuccessTerminalizationRequestSchema } from "../../../src/backend/storage/sqlite/index.js";
import { GATE_RESULT } from "../../support/fixtures/phase1c-contract-fixtures.js";
import { QUEUED_RUN } from "../../support/fixtures/phase1f-run-fixtures.js";
import type { BoundarySchemaFixture } from "./boundary-schema-fixtures.js";

export const UUID_1 = "11111111-1111-4111-8111-111111111111";
export const UUID_2 = "22222222-2222-4222-8222-222222222222";
export const UUID_3 = "33333333-3333-4333-8333-333333333333";
export const HASH_A = "a".repeat(64);
export const HASH_B = "b".repeat(64);
export const NOW = "2026-07-31T17:00:00.000Z";
export const CLOCK = manualClock(new Date("2026-07-31T10:00:00-07:00"));
export const RUN_CHECKPOINT = {
  workflowId: "person-lookup",
  itemId: "33333333-3333-4333-8333-333333333333",
  nodeId: "searching",
  attempt: 1,
  claimGeneration: 1,
  runId: "22222222-2222-4222-8222-222222222222",
  output: { schemaHash: "a".repeat(64), value: { verified: true } },
  descriptorVersion: 1,
  contractFingerprint: "a".repeat(64),
  implFingerprint: "b".repeat(64),
  provenance: [{
    path: "selection.selected",
    source: "live",
    observedAt: "2026-07-31T17:00:00.000Z",
    originalObservedAt: "2026-07-31T17:00:00.000Z",
  }],
  writtenAt: "2026-07-31T17:00:00.000Z",
};
const RESOLVED_TERMINAL_DEPENDENCY = {
  state: "resolved",
  nodeId: RUN_CHECKPOINT.nodeId,
  checkpoint: {
    workflowId: RUN_CHECKPOINT.workflowId,
    itemId: RUN_CHECKPOINT.itemId,
    attempt: RUN_CHECKPOINT.attempt,
    claimGeneration: RUN_CHECKPOINT.claimGeneration,
    runId: RUN_CHECKPOINT.runId,
  },
  outputSchemaHash: RUN_CHECKPOINT.output.schemaHash,
  descriptorVersion: RUN_CHECKPOINT.descriptorVersion,
  contractFingerprint: RUN_CHECKPOINT.contractFingerprint,
  implFingerprint: RUN_CHECKPOINT.implFingerprint,
  outputDigest: deriveCheckpointOutputDigest(RUN_CHECKPOINT.output),
  provenanceDigest: deriveCheckpointProvenanceDigest(RUN_CHECKPOINT.provenance),
};
const NOT_RUN_TERMINAL_DEPENDENCY = {
  state: "not-run",
  nodeId: "crm-dates",
  reason: "condition-false",
};
const TERMINAL_RESULT_VALUE = { schemaHash: "a".repeat(64), value: { complete: true } };
const TERMINAL_DEPENDENCIES = [RESOLVED_TERMINAL_DEPENDENCY, NOT_RUN_TERMINAL_DEPENDENCY];
const RUN_RESULT = {
  runId: "22222222-2222-4222-8222-222222222222",
  attempt: 1,
  workflowId: "person-lookup",
  descriptorVersion: 1,
  contractFingerprint: "a".repeat(64),
  configFingerprint: "b".repeat(64),
  configSnapshotId: "33333333-3333-4333-8333-333333333333",
  resultSchemaHash: "a".repeat(64),
  result: TERMINAL_RESULT_VALUE,
  resultDigest: deriveRunResultDigest(TERMINAL_RESULT_VALUE),
  dependencies: TERMINAL_DEPENDENCIES,
  dependencyDigest: deriveTerminalDependencyDigest(TERMINAL_DEPENDENCIES),
  createdAt: "2026-07-31T17:00:00.000Z",
};

export const FAILURE = {
  failureId: UUID_1, fingerprint: HASH_B, runId: QUEUED_RUN.envelope.runId, traceId: QUEUED_RUN.envelope.traceId, attempt: QUEUED_RUN.envelope.attempt,
  workflowId: QUEUED_RUN.envelope.workflow, nodeId: "search-person", taskId: "ucpath/search-person",
  code: "UNEXPECTED_PAGE_STATE", summary: "Expected state did not render", transient: false,
  writeState: "not-attempted",
  causeChain: [{ code: "UNEXPECTED_PAGE_STATE", summary: "Page mismatch", role: "primary", transient: false }],
  remediation: [{ kind: "code-change", message: "Repair the state recipe" }], occurredAt: NOW,
};
const FAILURE_TERMINAL_AUTHORIZATION = {
  kind: "failed",
  runId: FAILURE.runId,
  workflowId: FAILURE.workflowId,
  attempt: FAILURE.attempt,
  descriptorVersion: QUEUED_RUN.envelope.descriptorVersion,
  contractFingerprint: QUEUED_RUN.envelope.contractFingerprint,
  expectedVersion: 1,
  claim: { workerId: "worker-1", claimGeneration: 1 },
  authorizedAt: NOW,
  failureId: FAILURE.failureId,
};
const SUCCESS_TERMINAL_AUTHORIZATION = {
  kind: "done",
  runId: RUN_RESULT.runId,
  workflowId: RUN_RESULT.workflowId,
  attempt: RUN_RESULT.attempt,
  descriptorVersion: RUN_RESULT.descriptorVersion,
  contractFingerprint: RUN_RESULT.contractFingerprint,
  expectedVersion: 1,
  claim: { workerId: "worker-1", claimGeneration: 1 },
  authorizedAt: NOW,
  resultDigest: RUN_RESULT.resultDigest,
};

const FAILED_RUN = {
  completion: completionFromAuthorization(TerminalAuthorizationRecordSchema.parse(FAILURE_TERMINAL_AUTHORIZATION)),
  ...QUEUED_RUN,
  lifecycle: {
    state: "terminal",
    outcome: "failed",
    endedAt: NOW,
    failureId: FAILURE.failureId,
    errorSummary: FAILURE.summary,
  },
  claimGeneration: 1,
  version: 2,
};
const DONE_RUN = {
  completion: completionFromAuthorization(TerminalAuthorizationRecordSchema.parse(SUCCESS_TERMINAL_AUTHORIZATION)),
  ...QUEUED_RUN,
  lifecycle: { state: "terminal", outcome: "done", endedAt: NOW },
  claimGeneration: 1,
  version: 2,
};
const FAILED_RESULT = createRunTerminalEvidenceResult(RunRecordSchema.parse(FAILED_RUN), { kind: "failed-evidence", authorization: FailureTerminalAuthorizationRecordSchema.parse(FAILURE_TERMINAL_AUTHORIZATION), failureDigest: deriveTerminalFailureDigest(FailureRecordSchema.parse(FAILURE)) });

export const RUN_SCHEMAS: readonly BoundarySchemaFixture[] = [
  { name: "RunCheckpointRecord", schema: RunCheckpointRecordSchema, fixtures: [RUN_CHECKPOINT], openFixturePaths: ["output.value"] },
  { name: "TerminalDependencyRecord", schema: TerminalDependencyRecordSchema, fixtures: [RESOLVED_TERMINAL_DEPENDENCY, NOT_RUN_TERMINAL_DEPENDENCY,
    { state: "gate-resolved", nodeId: GATE_RESULT.nodeId, gate: { runId: GATE_RESULT.runId, gateId: GATE_RESULT.gateId },
      resultSchemaHash: GATE_RESULT.result.schemaHash, checkpointFingerprint: GATE_RESULT.checkpointFingerprint, recordDigest: HASH_A }] },
  { name: "RunTerminalEvidenceResult", schema: RunTerminalEvidenceResultSchema, fixtures: [FAILED_RESULT.result.value, { kind: "lifecycle-evidence", outcome: "cancelled", commandId: UUID_1, auditId: UUID_1, requestFingerprint: HASH_A, appliedVersion: 2 }] },
  { name: "RunResultRecord", schema: RunResultRecordSchema, fixtures: [RUN_RESULT], openFixturePaths: ["result.value"] },
  { name: "TerminalDependencyEvidence", schema: TerminalDependencyEvidenceSchema, fixtures: [
    { state: "resolved", nodeId: RUN_CHECKPOINT.nodeId, checkpoint: RUN_CHECKPOINT },
    NOT_RUN_TERMINAL_DEPENDENCY,
    { state: "gate-resolved", nodeId: GATE_RESULT.nodeId, gate: GATE_RESULT },
  ], openFixturePaths: ["checkpoint.output.value"] },
  { name: "ChildRunOutcome", schema: childRunOutcomeSchema(z.strictObject({ verified: z.boolean() })), fixtures: [
    { state: "done", runId: UUID_1, itemId: UUID_2, output: { verified: true } },
    { state: "failed", runId: UUID_1, itemId: UUID_2, failureId: UUID_3 },
    { state: "cancelled", runId: UUID_1, itemId: UUID_2, reason: "operator cancelled", cancelledBy: "operator" },
    { state: "blocked", runId: UUID_1, itemId: UUID_2, failureId: UUID_3, reason: "dependency failed" },
  ] },
];

export const TERMINAL_SCHEMAS: readonly BoundarySchemaFixture[] = [
  { name: "RunCompletion", schema: RunCompletionSchema, fixtures: [FAILED_RUN.completion, DONE_RUN.completion] },
  { name: "TerminalAuthorizationRecord", schema: TerminalAuthorizationRecordSchema, fixtures: [FAILURE_TERMINAL_AUTHORIZATION, SUCCESS_TERMINAL_AUTHORIZATION] },
  { name: "FailureTerminalizationRequest", schema: FailureTerminalizationRequestSchema, fixtures: [{
    failure: FAILURE,
    authorization: FAILURE_TERMINAL_AUTHORIZATION,
  }] },
  { name: "FailureTerminalizationReport", schema: FailureTerminalizationReportSchema, fixtures: [
    { state: "applied", authorization: FAILURE_TERMINAL_AUTHORIZATION, failure: FAILURE, run: FAILED_RUN, result: FAILED_RESULT },
    { state: "replayed", authorization: FAILURE_TERMINAL_AUTHORIZATION, failure: FAILURE, run: FAILED_RUN, result: FAILED_RESULT },
  ], openFixturePaths: ["run.input.raw", "run.input.parsed.value"] },
  { name: "SuccessTerminalizationRequest", schema: SuccessTerminalizationRequestSchema, fixtures: [{
    result: RUN_RESULT,
    authorization: SUCCESS_TERMINAL_AUTHORIZATION,
  }], openFixturePaths: ["result.result.value"] },
  { name: "SuccessTerminalizationReport", schema: SuccessTerminalizationReportSchema, fixtures: [
    { state: "applied", authorization: SUCCESS_TERMINAL_AUTHORIZATION, result: RUN_RESULT, run: DONE_RUN },
    { state: "replayed", authorization: SUCCESS_TERMINAL_AUTHORIZATION, result: RUN_RESULT, run: DONE_RUN },
  ], openFixturePaths: ["result.result.value", "run.input.raw", "run.input.parsed.value"] },
];
