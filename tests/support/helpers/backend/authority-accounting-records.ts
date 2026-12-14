import { donePage, sourceFixture } from "../../fixtures/ocr/source-pages.js";
import { OPERATOR_XLSX_MEDIA_TYPE } from "../../../../src/models/dashboard/xlsx-export.js";
import { deriveBulkRunCommandFingerprint } from "../../../../src/rules/commands/commands.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../src/rules/identity/ids.js";
import { deriveIdempotencyKeyDigest } from "../../../../src/rules/write-safety/write-safety.js";
import { COMMAND_FIXTURES } from "../../fixtures/phase1c-command-fixtures.js";
import { HASH_A, HASH_B, HASH_C, LATER, NOW, UUID_1, UUID_2, UUID_3, UUID_5, UUID_6, UUID_7, UUID_8 } from "../../fixtures/phase1c-contract-fixtures.js";
import { QUEUED_RUN, RUN_ID, WORKFLOW_ID } from "../../fixtures/phase1f-run-fixtures.js";

function operatorExport() {
  return {
    exportId: UUID_7,
    workbookVersion: 3 as const,
    requestedBy: LOCAL_OPERATOR_ACTOR_ID,
    createdAt: NOW,
    selection: {
      kind: "search" as const,
      query: {
        q: "separations",
        scope: "workflow" as const,
        facets: { day: "2026-07-31", dryRun: true as const },
        limit: 20,
      },
      snapshot: {
        generatedAt: NOW,
        sourceIdentity: HASH_C,
        authorityGeneration: 3,
        order: "match-strength/enqueued-desc/run-id-asc:v2" as const,
        totalMatches: 1,
        coverage: { matched: 1, subjectUnavailable: 0, actorUnavailable: 0, candidateLimit: 10000 as const },
      },
    },
    workbook: { sheetNames: ["Read Me", "Runs"] as const, rowCount: 1 },
    artifact: {
      id: UUID_8,
      sha256: HASH_A,
      bytes: 1_024,
      mediaType: OPERATOR_XLSX_MEDIA_TYPE,
    },
    download: {
      filename: "hr-run-search-2026-07-31-g3.xlsx",
      mediaType: OPERATOR_XLSX_MEDIA_TYPE,
      contentDisposition: "attachment; filename=\"hr-run-search-2026-07-31-g3.xlsx\"",
      byteLength: 1_024,
      sha256: HASH_A,
    },
  };
}

function intakeManifest() {
  return {
    version: 1,
    manifestId: "9f8a1c2d-4b5e-4a6f-9c8d-0e1f2a3b4c5d",
    workflow: "work-study",
    source: {
      artifactId: "11111111-2222-4333-8444-555555555555",
      sha256: "3f1c0a2b4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f8",
      originalName: "WorkStudy_July.xlsx",
    },
    mappingFingerprint: "a".repeat(64),
    mappingSnapshotHash: "b".repeat(64),
    intakeProjectionFingerprint: "c".repeat(64),
    workflowContractFingerprint: "d".repeat(64),
    canonicalInputSchemaHash: "e".repeat(64),
    createdAt: "2026-08-07T09:00:00.000Z",
    totals: { sourceRows: 1, valid: 1, rejected: 0, rejectionEvents: 0, excluded: 0, corrected: 0 },
    sourceRowDispositions: [{
      sourceRow: 1,
      disposition: "valid",
      itemId: "22222222-3333-4444-8555-666666666666",
      currentRejectIds: [],
    }],
    validRows: [{
      sourceRow: 1,
      itemId: "22222222-3333-4444-8555-666666666666",
      inputHash: "f".repeat(64),
      parsedInput: { emplId: "10456712" },
    }],
    rejectedRows: [],
    corrections: [],
    exclusions: [],
  };
}

function dryRunResult() {
  return {
    resultId: UUID_8,
    scenarioId: "person-lookup/dry-run",
    workflow: "person-lookup",
    subjectLabel: "ordinary-canary",
    manifestDigest: HASH_A,
    verdict: "blocked",
    assertions: [{
      assertionId: "subject-available",
      verdict: "blocked",
      reason: "subject-unavailable",
    }],
    wallTimeMs: 0,
    recordedAt: NOW,
    execution: { state: "not-started", reason: "subject-unavailable" },
  };
}

function failureEvidence() {
  const FAILURE_RECORD = {
    failureId: UUID_6,
    fingerprint: HASH_C,
    runId: RUN_ID,
    traceId: QUEUED_RUN.envelope.traceId,
    attempt: 1,
    workflowId: WORKFLOW_ID,
    code: "UNEXPECTED_PAGE_STATE",
    summary: "The current page state was not recognized",
    transient: false,
    writeState: "not-attempted",
    causeChain: [{
      code: "UNEXPECTED_PAGE_STATE",
      summary: "The current page state was not recognized",
      role: "primary",
      transient: false,
    }],
    remediation: [{ kind: "code-change", message: "Map the verified page state" }],
    occurredAt: LATER,
  };

  const DIAGNOSTIC_BUNDLE = {
    bundleId: UUID_5,
    runId: RUN_ID,
    origin: { kind: "failure", failureId: FAILURE_RECORD.failureId },
    createdAt: LATER,
    contentDigest: HASH_A,
    configFingerprint: HASH_B,
    descriptorFingerprint: HASH_C,
    redaction: {
      fields: [{ state: "redacted", key: "input.ssn", classification: "sensitive-hr", transform: "drop" }],
      warnings: [],
    },
    attachments: [{
      kind: "accessibility-excerpt",
      artifactId: UUID_7,
      mediaType: "text/yaml",
      byteLength: 128,
      digest: HASH_B,
      sensitivity: "redacted",
    }],
    retention: { kind: "pinned", reason: "write-recovery" },
  };
  return { FAILURE_RECORD, DIAGNOSTIC_BUNDLE };
}

function commandRecords() {
  const BULK_COMMAND_REQUEST = {
    commandId: UUID_8,
    requestedAt: NOW,
    requestedBy: "local-operator",
    source: "dashboard",
    family: "run",
    type: "cancel",
    bulkCommandId: UUID_8,
    targets: [{ runId: RUN_ID, expectedVersion: 1 }],
    mode: "best-effort",
  } as const;

  const BULK_COMMAND_ACCEPTANCE = {
    bulkCommandId: UUID_8,
    requestFingerprint: deriveBulkRunCommandFingerprint(BULK_COMMAND_REQUEST),
    request: BULK_COMMAND_REQUEST,
  };
  const COMMAND_AUDIT = {
    auditId: UUID_2,
    request: COMMAND_FIXTURES[0],
    result: {
      state: "applied",
      commandId: UUID_1,
      affectedTargets: [{ family: "start", workflowId: "onboarding", startPlanId: UUID_3, expectedVersion: 1 }],
    },
    completedAt: NOW,
    versionChanges: [],
    affectedDependencyIds: [],
  };
  return { BULK_COMMAND_ACCEPTANCE, COMMAND_AUDIT };
}

export function accountingRecords() {
  const SCHEMA_BOUND_VALUE = { schemaHash: HASH_A, value: { verified: true } };
  const RUN_CHECKPOINT = {
    workflowId: "person-lookup",
    itemId: UUID_3,
    nodeId: "searching",
    attempt: 1,
    claimGeneration: 1,
    runId: UUID_1,
    output: SCHEMA_BOUND_VALUE,
    descriptorVersion: 1,
    contractFingerprint: HASH_A,
    implFingerprint: HASH_B,
    provenance: [{ path: "verified", source: "live", observedAt: NOW, originalObservedAt: NOW }],
    writtenAt: NOW,
  };
  const OBSERVED_PRESENT_WRITE_INTENT = {
    writeIntentId: UUID_7,
    workflowId: "separation",
    itemId: UUID_5,
    taskId: "ucpath/terminate-person",
    system: "ucpath",
    idempotencyKey: "10101010|termination|2026-08-02",
    idempotencyKeyDigest: deriveIdempotencyKeyDigest("ucpath", "10101010|termination|2026-08-02"),
    generation: 1,
    status: "observed-present",
    observedProof: { schemaHash: HASH_A, value: "receipt-seen-during-recovery" },
    observedAt: NOW,
    version: 1,
    createdAt: NOW,
    updatedAt: NOW,
  };
  return { ...commandRecords(), OPERATOR_XLSX_EXPORT: operatorExport(), ...failureEvidence(), RUN_CHECKPOINT,
    OBSERVED_PRESENT_WRITE_INTENT, INTAKE_MANIFEST: intakeManifest(), OCR_EXTRACTION: donePage(sourceFixture(1).inputs[0]).output,
    DRY_RUN_SCENARIO_RESULT: dryRunResult() };
}
