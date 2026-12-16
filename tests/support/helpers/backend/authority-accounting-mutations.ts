import { donePage, READING_ID, sourceFixture } from "../../fixtures/ocr/source-pages.js";
import { OcrReviewRevisionSchema, OcrApprovedSnapshotSchema, ocrReviewDigest } from "../../../../src/models/ocr/review.js";
import { buildOcrReviewSeed } from "../../../../src/models/workflows/ocr/review-seed.js";
import { accountOcrPages } from "../../../../src/models/workflows/ocr/page-accounting.js";
import { timelineCheckpointReference } from "../../../../src/models/events/timeline.js";
import type { DuoCeremonyLeaseToken } from "../../../../src/workflow-kit/duo-ceremony-lease.js";
import type { ExclusiveSessionLease } from "../../../../src/models/sessions/exclusive-session-lease.js";
import { fenceWriteFixture } from "../write-fence-fixture.js";
import { deriveRunEvidenceReceipt } from "../../../../src/backend/runs/provenance/evidence-receipt.js";
import { createTimelineEmitter } from "../../../../src/backend/storage/events/timeline-emitter.js";
import { projectNotificationTrigger } from "../../../../src/rules/notifications/notification-triggers.js";
import { GATE_RESULT, NOTIFICATION, WRITE_ATTEMPT, WRITE_INTENT_ATTEMPTING } from "../../fixtures/phase1c-contract-fixtures.js";
import { RUN_SESSION, START_PLAN } from "../../fixtures/phase1f-run-fixtures.js";
import { admitFixtureSlot, testRunService } from "../../fixtures/run-lifecycle-fixtures.js";
import { atomicWriteCheckpoint, seedAtomicWriteOwner } from "../timeline-write-fixture.js";
import assert from "node:assert/strict";
import { RunCheckpointRecordSchema } from "../../../../src/models/workflow/checkpoint.js";
import { LOCAL_OPERATOR_ACTOR_ID, RunIdSchema } from "../../../../src/rules/identity/ids.js";
import { COMMAND_FIXTURES } from "../../fixtures/phase1c-command-fixtures.js";
import { CONFIG_SNAPSHOT, DELEGATION_MANIFEST, DEPENDENCY_RECORD, HASH_A, NOW, UUID_1, UUID_5, UUID_7, UUID_8 } from "../../fixtures/phase1c-contract-fixtures.js";
import { QUEUED_RUN, RUN_ID, WORKFLOW_ID } from "../../fixtures/phase1f-run-fixtures.js";
import { personLookupDescriptor } from "../registered-workflows.js";
import type { AuthorityDatabase } from "../synthetic-storage-admission.js";

import type { createAuthorityAccountingTestWorld, MutationCase } from "./authority-accounting-world.js";
import { assistantCases } from "./authority-accounting-assistant.js";
export type AccountingWorld = Pick<ReturnType<typeof createAuthorityAccountingTestWorld>,
  "prepareRunning" | "terminalFailureRequest" | "terminalSuccessRequest"
  | "terminalizeForTrust" | "DIAGNOSTIC_BUNDLE" | "FAILURE_RECORD" | "DRY_RUN_SCENARIO_RESULT"
  | "OPERATOR_XLSX_EXPORT" | "CLOCK" | "ATOMIC_WRITE_COMMIT" | "databasePaths" | "INTAKE_MANIFEST" | "OCR_EXTRACTION" | "prepareWorkerSlot"
  | "claimedWorkerId" | "prepareDelegationOwners" | "COMMAND_AUDIT" | "RUN_CHECKPOINT" | "OBSERVED_PRESENT_WRITE_INTENT">;

function ocrCases({ RUN_CHECKPOINT }: AccountingWorld): MutationCase[] {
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
  ];
}

function runCases({ prepareRunning, terminalFailureRequest, terminalSuccessRequest }: AccountingWorld): MutationCase[] {
  return [
    { table: "runs", mutate: (db) => { db.authority.runs.enqueue(QUEUED_RUN); } },
    {
      table: "run_failures",
      prepare: (db) => { prepareRunning(db); },
      mutate: (db) => {
        const run = db.authority.runs.get(RUN_ID);
        if (run === undefined) throw new Error("failure generation fixture lost its run");
        db.runLifecycle.terminalizeFailure(personLookupDescriptor, terminalFailureRequest(run));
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
        const report = db.runLifecycle.terminalizeSuccess(terminal.request, terminal.factoryAuthorization);
        assert.equal(db.authority.runResults.get(run.envelope.runId)?.createdAt,terminal.request.result.createdAt);
        assert.equal(db.authority.runResults.getSettlement(run.envelope.runId,report.authorization.expectedVersion + 1)?.run.updatedAt,
          terminal.request.authorization.authorizedAt);
      },
    },
  ];
}

function diagnosticCases({ terminalizeForTrust, DIAGNOSTIC_BUNDLE, FAILURE_RECORD }: AccountingWorld): MutationCase[] {
  return [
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
  ];
}

function evidenceCases({ DRY_RUN_SCENARIO_RESULT, OPERATOR_XLSX_EXPORT, CLOCK, ATOMIC_WRITE_COMMIT, databasePaths, INTAKE_MANIFEST, OCR_EXTRACTION }: AccountingWorld): MutationCase[] {
  return [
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
    { table: "run_evidence", prepare:db=>{db.authority.runs.enqueue(QUEUED_RUN);},mutate:db=>{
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
    },mutate:db=>{db.writes.commitWriteAttempt(ATOMIC_WRITE_COMMIT,atomicWriteCheckpoint(ATOMIC_WRITE_COMMIT));} },
    { table: "artifacts", mutate: (db) => { db.authority.intakeManifests.insert(INTAKE_MANIFEST); } },
    { table: "artifacts", mutate: (db) => { db.authority.ocrExtractions.insert(OCR_EXTRACTION); } },
  ];
}

function leaseCases({ prepareRunning }: AccountingWorld): MutationCase[] {
  const duoTokens = new WeakMap<AuthorityDatabase, DuoCeremonyLeaseToken>();
  const exclusiveTokens = new WeakMap<AuthorityDatabase, ExclusiveSessionLease>();
  return [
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
  ];
}

function commandCases({ prepareRunning, CLOCK, claimedWorkerId, prepareDelegationOwners, COMMAND_AUDIT }: AccountingWorld): MutationCase[] {
  return [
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
  ];
}

function settingsCases({ ATOMIC_WRITE_COMMIT, databasePaths, RUN_CHECKPOINT, OBSERVED_PRESENT_WRITE_INTENT }: AccountingWorld): MutationCase[] {
  return [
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
    { table: "run_requests", mutate: (db) => { db.authority.startPlans.create(START_PLAN); } },
    { table: "write_intents", mutate: (db) => { db.authority.writeIntents.recordObservedPresent(OBSERVED_PRESENT_WRITE_INTENT); } },
    { table: "write_attempts", prepare: (db) => { seedAtomicWriteOwner(db, ATOMIC_WRITE_COMMIT, databasePaths.get(db) ?? (() => { throw new Error("missing fixture path"); })()); }, mutate: (db) => { fenceWriteFixture(db, { intent: WRITE_INTENT_ATTEMPTING, attempt: WRITE_ATTEMPT }); } },
  ];
}

export function authorityMutationCases(world: AccountingWorld): readonly MutationCase[] {
  return [...ocrCases(world), ...assistantCases(world), ...runCases(world), ...diagnosticCases(world), ...evidenceCases(world),
    ...leaseCases(world), ...commandCases(world), ...settingsCases(world)];
}
