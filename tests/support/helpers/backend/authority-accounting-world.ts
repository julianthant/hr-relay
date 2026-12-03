import { unusedWorkerPool } from "./unused-worker-pool.js";
import { donePage, READING_ID, sourceFixture } from "../../fixtures/ocr/source-pages.js";
import { OcrReviewRevisionSchema, OcrApprovedSnapshotSchema, ocrReviewDigest } from "../../../../src/models/ocr/review.js";
import { buildOcrReviewSeed } from "../../../../src/models/workflows/ocr/review-seed.js";
import { accountOcrPages } from "../../../../src/models/workflows/ocr/page-accounting.js";
import { timelineCheckpointReference } from "../../../../src/models/events/timeline.js";
import type { DuoCeremonyLeaseToken } from "../../../../src/workflow-kit/duo-ceremony-lease.js";
import type { ExclusiveSessionLease } from "../../../../src/models/sessions/exclusive-session-lease.js";
import { createCommandKernel } from "../../../../src/backend/runs/commands/command-kernel.js";
import { createSettingsApplicationExecutor } from "../../../../src/backend/runs/commands/settings-service.js";
import { resolveConfigWithProvenance } from "../../../../src/backend/app/config/resolve.js";
import { ASSISTANT_DEFAULT_MODEL, ASSISTANT_DEFAULT_EFFORT, AssistantProposalSnapshotSchema, assistantProposalDigest, type AssistantAcceptedTurn } from "../../../../src/models/dashboard/assistant.js";
import { NO_INTAKE_PROJECTIONS, UNWIRED_INTAKE_PARSER } from "../../fixtures/intake-kernel-seams.js";
import { boundProfileAdmission, boundProfileCredentials } from "../admission-fixture.js";
import { PERSON_LOOKUP_ACTIVE, personLookupTerminalIdentityEvidence } from "../run-integration-world.js";
import { fenceWriteFixture } from "../write-fence-fixture.js";
import { deriveRunEvidenceReceipt } from "../../../../src/backend/runs/provenance/evidence-receipt.js";
import { createTimelineEmitter } from "../../../../src/backend/storage/events/timeline-emitter.js";
import { type AuthorityTableName } from "../../../../src/models/config/authority.js";
import { projectNotificationTrigger } from "../../../../src/rules/notifications/notification-triggers.js";
import { GATE_RESULT, NOTIFICATION, WRITE_ATTEMPT, WRITE_INTENT_ATTEMPTING } from "../../fixtures/phase1c-contract-fixtures.js";
import { RUN_SESSION, START_PLAN } from "../../fixtures/phase1f-run-fixtures.js";
import { admitFixtureSlot, testRunService } from "../../fixtures/run-lifecycle-fixtures.js";
import { atomicWriteCheckpoint, releaseSeededWriteOwners, seedAtomicWriteOwner } from "../timeline-write-fixture.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";

import { buildRunResult } from "../../../../src/backend/runs/lifecycle/run-result.js";
import { OPERATOR_XLSX_MEDIA_TYPE } from "../../../../src/models/dashboard/xlsx-export.js";
import { deriveSchemaHash } from "../../../../src/models/validation/schema-bound-value.js";
import { RunCheckpointRecordSchema } from "../../../../src/models/workflow/checkpoint.js";
import { ReadActiveStatus } from "../../../../src/models/workflows/person-lookup/read-active-status.js";
import { deriveBulkRunCommandFingerprint } from "../../../../src/rules/commands/commands.js";
import { LOCAL_OPERATOR_ACTOR_ID, RunIdSchema } from "../../../../src/rules/identity/ids.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { deriveIdempotencyKeyDigest } from "../../../../src/rules/write-safety/write-safety.js";
import { PersonLookupCanonicalInput } from "../../../../src/workflows/person-lookup/workflow.js";
import { COMMAND_FIXTURES, CONFIG_SNAPSHOT, DELEGATION_MANIFEST, DEPENDENCY_RECORD, HASH_A, HASH_B, HASH_C, ATOMIC_WRITE_COMMIT as HISTORICAL_ATOMIC_WRITE_COMMIT, LATER, NOW, UUID_1, UUID_2, UUID_3, UUID_5, UUID_6, UUID_7, UUID_8 } from "../../fixtures/phase1c-contract-fixtures.js";
import { QUEUED_RUN, RUN_ID, WORKFLOW_ID } from "../../fixtures/phase1f-run-fixtures.js";
import { personLookupDescriptor } from "../registered-workflows.js";
import { createBoundProfileFixture } from "../admission-fixture.js";
import { AuthorityDatabase } from "../synthetic-storage-admission.js";
import { currentAtomicWriteFixture } from "../timeline-write-fixture.js";





export function createAuthorityAccountingTestWorld() {
  const ATOMIC_WRITE_COMMIT = currentAtomicWriteFixture(HISTORICAL_ATOMIC_WRITE_COMMIT);

  const roots: string[] = [];

  const openDatabases: AuthorityDatabase[] = [];

  const databasePaths = new WeakMap<AuthorityDatabase, string>();

  const CLOCK = manualClock(new Date(NOW));

  const SCHEMA_BOUND_VALUE = { schemaHash: HASH_A, value: { verified: true } };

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

  const OPERATOR_XLSX_EXPORT = {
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

  const ACTIVE_STATUS = PERSON_LOOKUP_ACTIVE;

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

  async function databasePath(_name = "authority.sqlite"): Promise<string> {
    const profile = await createBoundProfileFixture();
    roots.push(profile.workspace);
    return profile.path;
  }

  async function openDatabase(path: string | undefined = undefined, busyTimeoutMs = 250): Promise<AuthorityDatabase> {
    path ??= await databasePath();
  const database = AuthorityDatabase.open({ path, busyTimeoutMs, migrationOwner: "unit-test" }, CLOCK);
    openDatabases.push(database);
    databasePaths.set(database, path);
    return database;
  }

  function claimedWorkerId(run: ReturnType<typeof prepareRunning>): string {
    if (run.lifecycle.state !== "claimed" && run.lifecycle.state !== "validating" && run.lifecycle.state !== "running") {
      throw new Error("fixture-run-not-held");
    }
    return run.lifecycle.workerId;
  }

  function prepareWorkerSlot(database: AuthorityDatabase) {
    if (database.authority.runtimeConfig.get() === undefined) database.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
    const path = databasePaths.get(database);
    if (path === undefined) throw new Error("fixture-authority-path-missing");
    const slot = database.withAuthorityTransaction(repositories => admitFixtureSlot(repositories, WORKFLOW_ID, 1, NOW));
    return slot;
  }

  function prepareRunning(database: AuthorityDatabase) {
    const slot = prepareWorkerSlot(database);
    database.authority.runs.enqueue({
      ...QUEUED_RUN,
      envelope: {
        ...QUEUED_RUN.envelope,
        contractFingerprint: personLookupDescriptor.contractFingerprint,
        descriptorVersion: personLookupDescriptor.version,
      },
      input: {
        ...QUEUED_RUN.input,
        parsed: {
          schemaHash: deriveSchemaHash(PersonLookupCanonicalInput, "output"),
          value: { mode: "search", crmCheck: true, emplId: "10873698", keepNonHdh: false, includeCrmDates: false },
          protectedBindings: [],
        },
      },
    });
    const claimed = database.authority.runs.claimNext({ workflow: WORKFLOW_ID, workerId: slot.workerId, now: NOW });
    if (claimed.state !== "claimed") throw new Error("generation fixture did not claim a run");
    const validating = database.authority.runs.transition({
      runId: RUN_ID,
      expectedVersion: claimed.run.version,
      claim: { workerId: slot.workerId, claimGeneration: 1 },
      lifecycle: { state: "validating", workerId: slot.workerId, claimedAt: NOW, heartbeatAt: NOW },
      now: NOW,
    });
    if (validating.state !== "applied") throw new Error("generation fixture did not validate");
    const running = database.authority.runs.transition({
      runId: RUN_ID,
      expectedVersion: validating.run.version,
      claim: { workerId: slot.workerId, claimGeneration: 1 },
      lifecycle: { state: "running", workerId: slot.workerId, claimedAt: NOW, heartbeatAt: NOW },
      now: NOW,
    });
    if (running.state !== "applied") throw new Error("generation fixture did not run");
    return running.run;
  }

  function prepareDelegationOwners(database: AuthorityDatabase): void {
    database.authority.runs.enqueue({ ...QUEUED_RUN, envelope: { ...QUEUED_RUN.envelope,
      runId: DELEGATION_MANIFEST.parentRunId, itemId: UUID_6, traceId: "pl-120000-0003", shape: "operation" } });
    database.authority.runs.enqueue({ ...QUEUED_RUN, envelope: { ...QUEUED_RUN.envelope,
      runId: DEPENDENCY_RECORD.childRunId, itemId: DEPENDENCY_RECORD.childItemId, traceId: "pl-120000-0004",
      parent: { runId: DELEGATION_MANIFEST.parentRunId, edgeId: DELEGATION_MANIFEST.edgeId, tracePrefix: "pl-120000-0003" } } });
  }

  function terminalizeForTrust(database: AuthorityDatabase): void {
    const run = prepareRunning(database);
    database.terminalizeFailure(personLookupDescriptor, terminalFailureRequest(run));
  }

  function terminalFailureRequest(run: ReturnType<typeof prepareRunning>) {
    return {
      failure: FAILURE_RECORD,
      authorization: {
        kind: "failed" as const,
        runId: run.envelope.runId,
        workflowId: run.envelope.workflow,
        attempt: run.envelope.attempt,
        descriptorVersion: run.envelope.descriptorVersion,
        contractFingerprint: run.envelope.contractFingerprint,
        expectedVersion: run.version,
        claim: { workerId: claimedWorkerId(run), claimGeneration: 1 },
        authorizedAt: LATER,
        failureId: FAILURE_RECORD.failureId,
      },
    };
  }

  function terminalSuccessRequest(database: AuthorityDatabase, run: ReturnType<typeof prepareRunning>) {
    const checkpoint = RunCheckpointRecordSchema.parse({
      workflowId: run.envelope.workflow,
      itemId: run.envelope.itemId,
      nodeId: "active-status",
      attempt: run.envelope.attempt,
      claimGeneration: run.claimGeneration,
      runId: run.envelope.runId,
      output: {
        schemaHash: deriveSchemaHash(ReadActiveStatus.output, "output"),
        value: ACTIVE_STATUS,
      },
      descriptorVersion: run.envelope.descriptorVersion,
      contractFingerprint: run.envelope.contractFingerprint,
      implFingerprint: HASH_B,
      provenance: [{ path: "state", source: "derived", observedAt: NOW, originalObservedAt: NOW }],
      writtenAt: NOW,
    });
    if (database.authority.runCheckpoints.get(
      checkpoint.workflowId,
      checkpoint.itemId,
      checkpoint.nodeId,
      checkpoint.attempt,
      checkpoint.claimGeneration,
    ) === undefined) {
      database.authority.runCheckpoints.insert(checkpoint);
    }
    const identityEvidence = personLookupTerminalIdentityEvidence(run);
    for (const entry of identityEvidence) {
      if (entry.state === "resolved") database.authority.runCheckpoints.insert(entry.checkpoint);
    }
    const built = buildRunResult(personLookupDescriptor, run, [
      ...identityEvidence,
      { state: "resolved", nodeId: "active-status", checkpoint },
      { state: "not-run", nodeId: "crm-dates", reason: "condition-false" },
    ], CLOCK);
    return {
      request: {
        result: built.record,
        authorization: {
          kind: "done" as const,
          runId: built.record.runId,
          workflowId: built.record.workflowId,
          attempt: built.record.attempt,
          descriptorVersion: built.record.descriptorVersion,
          contractFingerprint: built.record.contractFingerprint,
          expectedVersion: run.version,
          claim: { workerId: claimedWorkerId(run), claimGeneration: 1 },
          authorizedAt: LATER,
          resultDigest: built.record.resultDigest,
        },
      },
      factoryAuthorization: built.authorization,
    };
  }

  const INTAKE_MANIFEST = {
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

  const OCR_EXTRACTION = donePage(sourceFixture(1).inputs[0]).output;

  const DRY_RUN_SCENARIO_RESULT = {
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
  function cleanup(): void {
    for (const database of openDatabases.splice(0)) {
      try {
        releaseSeededWriteOwners(database, CLOCK.now().toISOString());
        database.close();
      } catch (error) {
        if (!(error instanceof Error) || !error.message.includes("database is not open")) throw error;
      }
    }
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  }
  return { ATOMIC_WRITE_COMMIT, roots, openDatabases, cleanup, databasePaths, CLOCK, BULK_COMMAND_ACCEPTANCE, OPERATOR_XLSX_EXPORT, FAILURE_RECORD, DIAGNOSTIC_BUNDLE, RUN_CHECKPOINT, COMMAND_AUDIT, OBSERVED_PRESENT_WRITE_INTENT, databasePath, openDatabase, claimedWorkerId, prepareWorkerSlot, prepareRunning, prepareDelegationOwners, terminalizeForTrust, terminalFailureRequest, terminalSuccessRequest, INTAKE_MANIFEST, OCR_EXTRACTION, DRY_RUN_SCENARIO_RESULT };
}

const ASSISTANT_CHAT_ID = "6f9c3b1e-2a4d-4c8e-9b7a-1d2e3f4a5b6c";

export type MutationCase = Readonly<{
    table: Exclude<AuthorityTableName, "database_states" | "database_upgrades">;
    prepare?: (database: AuthorityDatabase) => void;
    mutate: (database: AuthorityDatabase) => void | Promise<void>;
    cleanup?: (database: AuthorityDatabase) => void;
  }>;

export function authorityMutationCases({ prepareRunning, terminalFailureRequest, terminalSuccessRequest, terminalizeForTrust, DIAGNOSTIC_BUNDLE, FAILURE_RECORD, DRY_RUN_SCENARIO_RESULT, OPERATOR_XLSX_EXPORT, CLOCK, ATOMIC_WRITE_COMMIT, databasePaths, INTAKE_MANIFEST, OCR_EXTRACTION, claimedWorkerId, prepareDelegationOwners, COMMAND_AUDIT, RUN_CHECKPOINT, OBSERVED_PRESENT_WRITE_INTENT }: Pick<ReturnType<typeof createAuthorityAccountingTestWorld>, "prepareRunning" | "terminalFailureRequest" | "terminalSuccessRequest" | "terminalizeForTrust" | "DIAGNOSTIC_BUNDLE" | "FAILURE_RECORD" | "DRY_RUN_SCENARIO_RESULT" | "OPERATOR_XLSX_EXPORT" | "CLOCK" | "ATOMIC_WRITE_COMMIT" | "databasePaths" | "INTAKE_MANIFEST" | "OCR_EXTRACTION" | "prepareWorkerSlot" | "claimedWorkerId" | "prepareDelegationOwners" | "COMMAND_AUDIT" | "RUN_CHECKPOINT" | "OBSERVED_PRESENT_WRITE_INTENT">): readonly MutationCase[] {
  function assistant(db: AuthorityDatabase) {
    const path = databasePaths.get(db); assert.ok(path);
    const admission = boundProfileAdmission(path), profileId = admission.profileBinding.profileId;
    const settings = createSettingsApplicationExecutor(value => resolveConfigWithProvenance(value, { primaryDisplay: null }, CLOCK,
      { stateRoot: admission.stateRoot, artifactRoot: admission.artifactRoot }), boundProfileCredentials(admission));
    const unavailable = (): never => { throw new Error("unrequested accounting fixture effect"); };
    const runtime = db.authority.runtimeConfig.get(); assert.ok(runtime);
    const dependencies = { authority: db, clock: CLOCK, ids: { uuid: randomUUID }, settings, authorityProfileId: profileId };
    const kernel = createCommandKernel({ ...dependencies, lifecycle: testRunService(db, CLOCK), appVersion: "0.1.0",
      configIdentity: { configSnapshotId: runtime.configSnapshotId, configFingerprint: runtime.configFingerprint },
      descriptors: { resolve: () => undefined }, intakeParser: UNWIRED_INTAKE_PARSER, intakeProjections: NO_INTAKE_PROJECTIONS,
      writeResolution: { recheck: unavailable, resolveAbsent: unavailable },
      workerRuntime: { pool: unusedWorkerPool(unavailable) },
      prepareAssistantModelPreference: async () => () => true });
    return { profileId, kernel };
  }
  /** One phase-one chat: an accepted turn, its settled reply and the proposal that reply rendered. */
  function phaseOne(db: AuthorityDatabase) {
    db.bindAssistantEpoch(() => 1);
    const history = db.authority.assistantHistory, proposals = db.authority.assistantProposals, conversationId = randomUUID();
    assert.equal(history.apply({ operation: "create", conversationId, title: "Proposal accounting" }, NOW).state, "saved");
    const accept = (text: string, proposalAnswer: AssistantAcceptedTurn["proposalAnswer"] = null) => {
      const chat = history.conversation(conversationId, NOW); assert.ok(chat);
      const turn = history.accept({ conversationId, expectedRevision: chat.revision, messageId: randomUUID(), text, modelText: text,
        subjectRef: null, attachments: [], proposalAnswer, now: NOW });
      if (turn.state !== "accepted") assert.fail("accounting turn was not accepted");
      return turn;
    };
    const source = accept("Start Person Lookup"), renderedMessageId = randomUUID(), rowId = randomUUID();
    assert.ok(history.settle(source, { delivery: "answered", usage: { state: "measured", callCount: 1, inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      reply: { id: renderedMessageId, kind: "answer", parts: [{ kind: "text", runs: [{ kind: "plain", text: "Ready to start" }] }], modelText: "Ready to start" } }, NOW));
    const draft = { id: randomUUID(), profileId: source.acceptedTurn.profileId, conversationId, renderedMessageId, revision: 1,
      sourceMessageId: source.acceptedTurn.messageId, label: "Start Person Lookup", dryRun: true, createdAt: NOW,
      options: { browserMode: "headless", captureBrowserScreenshots: true, priority: "interactive" } as const,
      rows: [{ id: rowId, ordinal: 1, title: "Synthetic row", display: { kind: "request" } as const,
        operation: { kind: "workflow-start", workflowId: "person-lookup", submission: {}, reviewed: HASH_A } as const }] };
    const shown = AssistantProposalSnapshotSchema.parse({ ...draft, renderedDigest: assistantProposalDigest(draft) });
    const binding = { proposalId: shown.id, proposalRevision: shown.revision, renderedMessageId, renderedDigest: shown.renderedDigest };
    return { proposals, shown, rowId, accept, answer: () => {
      proposals.issue(shown);
      const yes = accept("yes", binding);
      assert.equal(proposals.claimAnswer({ ...binding, attempt: yes, now: NOW }), true);
      return yes;
    } };
  }
  const phaseOnes = new WeakMap<AuthorityDatabase, ReturnType<typeof phaseOne>>();
  const sessionTurns = new WeakMap<AuthorityDatabase, ReturnType<ReturnType<typeof phaseOne>["accept"]>>();
  const preparedPhaseOne = (db: AuthorityDatabase) => { const prepared = phaseOnes.get(db); assert.ok(prepared); return prepared; };
  const duoTokens = new WeakMap<AuthorityDatabase, DuoCeremonyLeaseToken>();
  const exclusiveTokens = new WeakMap<AuthorityDatabase, ExclusiveSessionLease>();
  const source = sourceFixture(1), page = source.inputs[0]; assert.ok(page);
  const seed = { review: buildOcrReviewSeed({ sourceRunId: RunIdSchema.parse(RUN_ID),
    accounting: accountOcrPages(source.manifest, READING_ID, [donePage(page)]), roster: null }), identities: [] };
  const review = OcrReviewRevisionSchema.parse({ id: `${RUN_ID}#1`, sourceRunId: RUN_ID, revision: 1, seed,
    records: seed.review.records.map(record => ({ recordId: record.recordId, fields: record.fields, assertedEid: "10800000", discarded: false })),
    origin: { kind: "checkpoint", key: "native-accounting-checkpoint", digest: HASH_A,
      checkpoint: timelineCheckpointReference(RunCheckpointRecordSchema.parse({ ...RUN_CHECKPOINT, runId: RUN_ID })) },
    actorId: "local-operator", createdAt: NOW });
  const approval = OcrApprovedSnapshotSchema.parse({ snapshotId: UUID_1, sourceRunId: RUN_ID, revision: 1,
    reviewDigest: ocrReviewDigest(review), selectedRecordIds: review.records.map(record => record.recordId),
    records: review.records, approvedBy: "local-operator", approvedAt: NOW });
  return [
    { table: "ocr_source_uploads", mutate: db => { db.authority.ocrReviews.upload({ artifact: source.manifest.document,
      fileName: "source.pdf", uploadedAt: NOW, uploadedBy: "local-operator" }); } },
    { table: "ocr_review_revisions", prepare: db => { db.authority.runs.enqueue(QUEUED_RUN); },
      mutate: db => { db.authority.ocrReviews.append(review, 0); } },
    { table: "ocr_approved_snapshots", prepare: db => {
      db.authority.runs.enqueue(QUEUED_RUN);
      db.authority.commands.insert(COMMAND_FIXTURES[0]);
      db.authority.ocrReviews.append(review, 0);
    }, mutate: db => { db.authority.ocrReviews.approve(approval); } },
    { table: "assistant_proposals", prepare: db => { phaseOnes.set(db, phaseOne(db)); }, mutate: db => {
      const { proposals, shown } = preparedPhaseOne(db);
      assert.deepEqual(proposals.issue(shown).lifecycle, { state: "open" });
    } },
    { table: "assistant_proposal_rows", prepare: db => { const prepared = phaseOne(db); prepared.answer(); phaseOnes.set(db, prepared); }, mutate: db => {
      const { proposals, shown, rowId } = preparedPhaseOne(db);
      assert.equal(proposals.claimRow(shown.id, rowId, randomUUID()), true);
    } },
    { table: "assistant_session_claims", prepare: db => { const prepared = phaseOne(db); sessionTurns.set(db, prepared.accept("Look up 10800000")); phaseOnes.set(db, prepared); }, mutate: db => {
      const { proposals } = preparedPhaseOne(db), turn = sessionTurns.get(db); assert.ok(turn);
      assert.equal(proposals.sessions.claim({ actionId: randomUUID(), approvalMode: "ask", dryRun: false, contractFingerprint: HASH_A,
        requestDigest: HASH_A, claimedAt: NOW, acceptedTurn: turn.acceptedTurn,
        command: { commandId: randomUUID(), requestedAt: NOW, requestedBy: "local-operator", source: "assistant", family: "start", type: "start-run",
          target: { workflowId: "person-lookup", startPlanId: randomUUID(), expectedVersion: 1 },
          payload: { descriptorFingerprint: HASH_A, configFingerprint: HASH_A, ingressSchemaHash: HASH_A, canonicalInputSchemaHash: HASH_A, inputFingerprint: HASH_A } } }), true);
    } },
    { table: "assistant_model_preference", mutate: async db => {
      const { kernel, profileId } = assistant(db);
      assert.equal((await kernel.executeAssistantModelPreference({ family: "assistant-model-preference", type: "set-assistant-model-preference",
        commandId: randomUUID(), requestedAt: NOW, requestedBy: "local-operator", source: "dashboard", target: { profileId, epoch: 0, expectedRevision: 0 },
        payload: { slug: ASSISTANT_DEFAULT_MODEL, effort: ASSISTANT_DEFAULT_EFFORT } })).state, "applied");
    } },
    { table: "assistant_conversations", mutate: db => {
      assert.equal(db.authority.assistantHistory.apply({ operation: "create", conversationId: ASSISTANT_CHAT_ID, title: "Chat" }, NOW).state, "saved");
    } },
    { table: "assistant_messages", prepare: db => { db.authority.assistantHistory.apply({ operation: "create", conversationId: ASSISTANT_CHAT_ID, title: "Chat" }, NOW); }, mutate: db => {
      assert.equal(db.authority.assistantHistory.apply({ operation: "local", conversationId: ASSISTANT_CHAT_ID, expectedRevision: 1, messageId: randomUUID(), text: "Assistant verification completed." }, NOW).state, "saved");
    } },
    { table: "assistant_run_watches", prepare: db => {
      assert.equal(db.authority.assistantHistory.apply({ operation: "create", conversationId: ASSISTANT_CHAT_ID, title: "Chat" }, NOW).state, "saved");
      assert.equal(db.authority.runs.enqueue(QUEUED_RUN).state, "inserted");
    }, mutate: db => {
      db.authority.assistantRunWatches.change({ conversationId: ASSISTANT_CHAT_ID, scope: { kind: "run", id: RUN_ID },
        at: NOW, action: "add", members: [{ runId: RUN_ID, version: QUEUED_RUN.version, park: null }] });
    } },
    { table: "assistant_attachments", prepare: db => {
      assert.equal(db.authority.assistantHistory.apply({ operation: "create", conversationId: ASSISTANT_CHAT_ID, title: "Attachment accounting" }, NOW).state, "saved");
    }, mutate: db => {
      db.authority.assistantHistory.stage({ id: randomUUID(), conversationId: ASSISTANT_CHAT_ID, mediaType: "text/plain", name: "accounting.txt",
        bytes: new TextEncoder().encode("Synthetic attachment accounting"), now: NOW });
    } },
    { table: "runs", mutate: (db) => { db.authority.runs.enqueue(QUEUED_RUN); } },
    {
      table: "run_failures",
      prepare: (db) => { prepareRunning(db); },
      mutate: (db) => {
        const run = db.authority.runs.get(RUN_ID);
        if (run === undefined) throw new Error("failure generation fixture lost its run");
        db.terminalizeFailure(personLookupDescriptor, terminalFailureRequest(run));
      },
    },
    {
      table: "run_results",
      prepare: (db) => {
        const run = prepareRunning(db);
        terminalSuccessRequest(db, run);
      },
      mutate: (db) => {
        const run = db.authority.runs.get(RUN_ID);
        if (run === undefined) throw new Error("result generation fixture lost its run");
        const terminal = terminalSuccessRequest(db, run);
        const report = db.terminalizeSuccess(terminal.request, terminal.factoryAuthorization);
        assert.equal(db.authority.runResults.get(run.envelope.runId)?.createdAt,terminal.request.result.createdAt);
        assert.equal(db.authority.runResults.getSettlement(run.envelope.runId,report.authorization.expectedVersion + 1)?.run.updatedAt,
          terminal.request.authorization.authorizedAt);
      },
    },
    {
      table: "diagnostic_snapshots",
      prepare: (db) => { terminalizeForTrust(db); },
      mutate: (db) => { db.authority.diagnosticBundles.insert(DIAGNOSTIC_BUNDLE); },
    },
    {
      table: "diagnostic_files",
      prepare: (db) => { terminalizeForTrust(db); },
      mutate: (db) => { db.authority.diagnosticBundles.insert(DIAGNOSTIC_BUNDLE); },
    },
    {
      table: "run_receipts",
      prepare: (db) => { terminalizeForTrust(db); },
      mutate: db => {
        const run = db.authority.runs.get(RUN_ID); assert.ok(run);
        const result = db.authority.runResults.get(RUN_ID); assert.ok(result);
        const failure = db.authority.failures.get(FAILURE_RECORD.failureId); assert.ok(failure);
        db.authority.evidenceReceipts.insert(deriveRunEvidenceReceipt({ descriptor: personLookupDescriptor,
          run, result, failure, checkpoints: [], writes: [], gateResults: [] }).receipt);
      },
    },
    {
      table: "dryrun_results",
      mutate: (db) => { db.authority.dryRunScenarioResults.insert(DRY_RUN_SCENARIO_RESULT); },
    },
    {
      table: "artifacts",
      mutate: (db) => { db.authority.operatorXlsxExports.insert(OPERATOR_XLSX_EXPORT); },
    },
    { table: "run_search", mutate: db=>{db.authority.runs.enqueue(QUEUED_RUN);} },
    { table: "run_state_facts", prepare: db => { db.authority.runs.enqueue(QUEUED_RUN); }, mutate: db => {
      db.authority.runStateFacts.admit(QUEUED_RUN.envelope.runId, { kind: "admitted", actorId: LOCAL_OPERATOR_ACTOR_ID, title: "Fixture", subtitle: null }); } },
    { table: "timeline_events", prepare:db=>{db.authority.runs.enqueue(QUEUED_RUN);},mutate:db=>{
      const e=QUEUED_RUN.envelope;
      createTimelineEmitter({repository:db.authority.timelineEvents,clock:CLOCK,pid:4242}).emit({
        t:"run.queued",kind:"run",ts:NOW,workflow:e.workflow,runId:e.runId,attempt:e.attempt,traceId:e.traceId,
        spanPath:e.traceId,itemId:e.itemId,shape:e.shape,priority:e.priority,dryRun:e.dryRun,actorId:"fixture-actor",title:"Fixture",
        descriptorVersion:e.descriptorVersion,contractFingerprint:e.contractFingerprint,resolvedInstance:e.resolvedInstance,
        configFingerprint:e.configFingerprint,configSnapshotId:e.configSnapshotId,
      });
    } },
    { table: "write_intents",prepare:db=>{
      seedAtomicWriteOwner(db,ATOMIC_WRITE_COMMIT,databasePaths.get(db) ?? (() => { throw new Error("missing fixture path"); })());
      assert.equal(fenceWriteFixture(db, {intent:WRITE_INTENT_ATTEMPTING,attempt:WRITE_ATTEMPT}).state,"fenced");
    },mutate:db=>{db.commitWriteAttempt(ATOMIC_WRITE_COMMIT,atomicWriteCheckpoint(ATOMIC_WRITE_COMMIT));} },
    { table: "artifacts", mutate: (db) => { db.authority.intakeManifests.insert(INTAKE_MANIFEST); } },
    { table: "artifacts", mutate: (db) => { db.authority.ocrExtractions.insert(OCR_EXTRACTION); } },
    { table: "exclusive_session_leases", prepare: db => { prepareRunning(db); }, mutate: db => {
      const slot = db.authority.workerSlots.list(WORKFLOW_ID)[0]; assert.ok(slot);
      const acquired = db.authority.exclusiveSessionLeases.acquire({ identityKey: HASH_A, workerId: slot.workerId, sessionId: UUID_8, now: NOW });
      assert.equal(acquired.state, "acquired"); exclusiveTokens.set(db, acquired.lease);
    }, cleanup: db => {
      const lease = exclusiveTokens.get(db); assert.ok(lease);
      assert.notEqual(db.authority.exclusiveSessionLeases.release(lease, NOW).releasedAt, null);
    } },
    { table: "exclusive_session_leases", prepare: db => {
      prepareRunning(db);
      const slot = db.authority.workerSlots.list(WORKFLOW_ID)[0]; assert.ok(slot);
      const acquired = db.authority.exclusiveSessionLeases.acquire({ identityKey: HASH_A, workerId: slot.workerId, sessionId: UUID_8, now: NOW });
      assert.equal(acquired.state, "acquired"); exclusiveTokens.set(db, acquired.lease);
    }, mutate: db => {
      const lease = exclusiveTokens.get(db); assert.ok(lease);
      assert.notEqual(db.authority.exclusiveSessionLeases.release(lease, NOW).releasedAt, null);
    } },
    {
      table: "auth_leases",
      prepare: db => { prepareRunning(db); },
      mutate: (db) => {
        const acquired = db.authority.duoCeremonyLeases.acquire({
          credentialKey: "ab".repeat(32), workerId: db.authority.workerSlots.list(WORKFLOW_ID)[0]?.workerId, system: "ucpath",
          now: "2026-08-21T10:00:00.000Z", ttlMs: 80_000,
        });
        assert.equal(acquired.state, "acquired");
        if (acquired.state !== "acquired") throw new Error("fixture-duo-lease-not-acquired");
        duoTokens.set(db, acquired.token);
      },
      cleanup: db => { const token = duoTokens.get(db); assert.ok(token);
        assert.equal(db.authority.duoCeremonyLeases.release({ token, now: "2026-08-21T10:00:01.000Z" }).state, "released"); },
    },
    {
      table: "worker_pools",
      mutate: (db) => {
        db.authority.workerPools.plan({
          workflow: WORKFLOW_ID, expectedVersion: 0, desiredWorkers: 1, requestedBy: "local-operator", now: NOW,
        });
      },
    },
    { table: "run_batches", mutate: (db) => { db.authority.runSessions.insert(RUN_SESSION); } },
    {

      table: "deleted_runs",
      prepare: db => {
        const run = prepareRunning(db);
        const service = testRunService(db, CLOCK);
        const requested = service.transition({ commandId: UUID_8, runId: RUN_ID, expectedVersion: run.version,
          lifecycle: { state: "terminal", outcome: "cancelled", endedAt: NOW } });
        assert.equal(requested.state, "applied");
        if (requested.state !== "applied") throw new Error("fixture-cancellation-not-requested");
        assert.equal(service.terminalize({ kind: "cancelled", commandId: UUID_5, runId: RUN_ID,
          expectedVersion: requested.run.version, claim: { workerId: claimedWorkerId(run), claimGeneration: run.claimGeneration },
          endedAt: NOW }, personLookupDescriptor).state, "applied");
      },
      mutate: db => {
        const run = db.authority.runs.get(RUN_ID); assert.ok(run);
        assert.equal(testRunService(db, CLOCK).delete({ commandId: UUID_7, runId: RUN_ID, expectedVersion: run.version }).state, "deleted");
      },
    },
    { table: "run_delegations", prepare: prepareDelegationOwners, mutate: (db) => { db.authority.delegationManifests.insert(DELEGATION_MANIFEST); } },
    { table: "delegation_dependencies", prepare: (db) => { prepareDelegationOwners(db); db.authority.delegationManifests.insert(DELEGATION_MANIFEST); }, mutate: (db) => { db.authority.dependencies.insert(DEPENDENCY_RECORD); } },
    { table: "commands", mutate: (db) => { db.authority.commands.insert(COMMAND_FIXTURES[0]); } },
    { table: "command_audits", prepare: (db) => { db.authority.commands.insert(COMMAND_FIXTURES[0]); }, mutate: (db) => { db.authority.commandAudits.insert(COMMAND_AUDIT); } },
    { table: "notifications", mutate: (db) => { db.authority.notifications.create(NOTIFICATION); } },
    { table: "notifications", prepare: db => { db.authority.notifications.create({ ...NOTIFICATION,
      ...projectNotificationTrigger({ kind: "storage-degraded", concern: "disk-space", state: "degraded", diagnosticFingerprint: HASH_A }) }); }, mutate: db => {
      db.withAuthorityTransaction(repos => repos.notificationPublications.create({ sourceId: HASH_A, actorId: NOTIFICATION.actorId,
        notificationId: NOTIFICATION.notificationId, event: { kind: "storage-degraded", concern: "disk-space", state: "degraded", diagnosticFingerprint: HASH_A },
        occurredAt: NOW, createdAt: NOW, adopted: false }));
    } },
    { table: "notification_states", mutate: db => { db.withAuthorityTransaction(repos => repos.notificationHealth.put({
      concern: "disk-space", active: false, occurrence: 0, samples: [], observedAt: NOW, createdAt: NOW,
    })); } },
    { table: "settings_snapshots", mutate: (db) => { db.authority.configSnapshots.insert(CONFIG_SNAPSHOT); } },
    { table: "settings", mutate: db => { db.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT); } },
    { table: "worker_slots", mutate: db => {
      const path = databasePaths.get(db);
      if (path === undefined) throw new Error("fixture-authority-path-missing");
      db.withAuthorityTransaction(repositories => admitFixtureSlot(repositories, WORKFLOW_ID, 1, NOW));
    } },
    { table: "gate_results", prepare: db => {
      db.authority.runs.enqueue({ ...QUEUED_RUN, envelope: { ...QUEUED_RUN.envelope, runId: GATE_RESULT.runId } });
      db.authority.commands.insert(COMMAND_FIXTURES[0]);
    }, mutate: (db) => { db.authority.gateResults.insert(GATE_RESULT); } },
    { table: "run_checkpoints", prepare: (db) => {
      db.authority.runs.enqueue({ ...QUEUED_RUN, envelope: { ...QUEUED_RUN.envelope,
        runId: RUN_CHECKPOINT.runId, itemId: RUN_CHECKPOINT.itemId, workflow: RUN_CHECKPOINT.workflowId } });
    }, mutate: (db) => { db.authority.runCheckpoints.insert(RUN_CHECKPOINT); } },
    { table: "timeline_events", mutate: (db) => {
      db.authority.timelineEvents.append({ schemaVersion: 1, eventId: UUID_8, workflow: "person-lookup",
        scope: { kind: "worker", workerId: "timeline-worker" }, occurredAt: NOW, recordedAt: NOW,
        retentionDate: NOW.slice(0, 10), source: { kind: "native" }, payload: { kind: "span", event: {
          t: "span.started", kind: "worker", workflow: "person-lookup", ts: NOW, pid: 4242,
          workerId: "timeline-worker", spanPath: "worker/timeline-worker", name: "Worker" } } });
    } },
    { table: "run_requests", mutate: (db) => { db.authority.startPlans.create(START_PLAN); } },
    { table: "write_intents", mutate: (db) => { db.authority.writeIntents.recordObservedPresent(OBSERVED_PRESENT_WRITE_INTENT); } },
    { table: "write_attempts", prepare: (db) => { seedAtomicWriteOwner(db, ATOMIC_WRITE_COMMIT, databasePaths.get(db) ?? (() => { throw new Error("missing fixture path"); })()); }, mutate: (db) => { fenceWriteFixture(db, { intent: WRITE_INTENT_ATTEMPTING, attempt: WRITE_ATTEMPT }); } },
  ];
}
