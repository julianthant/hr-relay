import { stageEarlierCrash, assertUnprovedPark, assertUnprovedStartup, executorHistory, insertHistory, interruptedAttempt, interruptedIntent,
  stoppedCrash } from "../../../support/helpers/backend/startup-crash.js";
import { ERROR_CATALOG } from "../../../../src/models/failures/error-catalog.js";
import { seedHistoricalRun } from "../../../support/fixtures/historical-run.js";
import { AuthoritySourceClosureUnprovedError } from "../../../../src/backend/storage/source-closure.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, it, vi } from "vitest";
import { createRunRecordServiceTestWorld } from "../../../support/helpers/backend/run-record-service-world.js";
import { attemptingOwnedWrite } from "../../../support/helpers/backend/worker-lifetime-world.js";
import { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { reconcileExitedWorker, reconcileStartupCrash, StartupCrashRecoveryRefusedError } from "../../../../src/backend/runs/lifecycle/startup-crash-recovery.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../src/rules/identity/ids.js";
import { requireLifecycleApplied, resumeSystemPausedRuns } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { deriveIdempotencyKeyDigest, deriveWriteAuthorityReason } from "../../../../src/rules/write-safety/write-safety.js";
import { assertLogoutResourcesClosed, assertShutdownResourcesClosed } from "../../../../src/backend/storage/maintenance/profile-custody.js";
import { ABSENCE_1, ABSENCE_2, WRITE_ATTEMPT } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { writeFenceFixtureInput } from "../../../support/helpers/write-fence-fixture.js";
import { RunRecordSchema } from "../../../../src/models/run/record.js";
import { RuntimeAdmission } from "../../../../src/backend/storage/admission/admission.js";
import { withReusableReadonlyAuthoritySnapshots } from "../../../../src/backend/storage/sqlite/readonly-authority-snapshot.js";
import { testAdmittedWorker, testRunService } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { WRITE_FIXTURE_RUN_ID } from "../../../support/fixtures/write-sequencer-contracts.js";
import { createParkedWriteRoundTripTestWorld } from "../../../support/helpers/backend/parked-write-round-trip-world.js";
import { queueFor } from "../../../support/helpers/backend/parked-write-section.js";
import { runLifecycleRequestFingerprint } from "../../../../src/backend/storage/sqlite/native-lifecycle-request.js";
import { editStoredProof } from "../../../support/helpers/backend/stored-proof-edit.js";

const world = createRunRecordServiceTestWorld();
const writes = createParkedWriteRoundTripTestWorld();
afterEach(writes.cleanup);
afterEach(async () => { await world.cleanup(); vi.restoreAllMocks(); });

it("settles an interrupted run without reading the backup and artifact inventory", async () => {
  const f = await world.interruptedFixture();
  vi.spyOn(f.database.custody, "readProfileResourceCustody").mockImplementation(() => {
    throw new Error("backup and artifact inventory must not be read during crash recovery");
  });
  reconcileStartupCrash({ ...f, lifecycle: f.service });
  const run = f.database.authority.runs.get(f.run.envelope.runId);
  assert.ok(run?.lifecycle.state === "terminal" && run.lifecycle.outcome === "failed");
  assert.equal(f.database.authority.failures.listByRun(f.run.envelope.runId)[0]?.code, "RUN_INTERRUPTED_BY_CRASH");
});

it("cancels only previous-local-day pristine queues, records notifications, and repeats without effects", async () => {
  const f = await world.fixture(), lock = f.lifetime;
  const reconcile = () => reconcileStartupCrash({ ...f, lifecycle: f.service, lock });
  const old = world.created(f.service, f.request);
  f.clock.advanceWall(24 * 60 * 60 * 1000);
  const today = world.created(f.service, { ...f.request, commandId: randomUUID(), matchKey: "today-synthetic-item" });
  reconcile();
  const cancelled = f.database.authority.runs.get(old.envelope.runId); assert.ok(cancelled);
  assert.ok(cancelled.lifecycle.state === "terminal" && cancelled.lifecycle.outcome === "cancelled");
  assert.match(cancelled.lifecycle.errorSummary ?? "", /RUN_STALE_QUEUE_CANCELLED/u);
  assert.equal(f.database.authority.runs.get(today.envelope.runId)?.lifecycle.state, "queued");
  const notifications = f.database.authority.notifications.listByActor(LOCAL_OPERATOR_ACTOR_ID);
  assert.equal(notifications.filter(note => note.title === "RUN_STALE_QUEUE_CANCELLED").length, 1);
  reconcile();
  assert.deepEqual(f.database.authority.notifications.listByActor(LOCAL_OPERATOR_ACTOR_ID), notifications);
});

it("retains an explicitly paused previous-day queue through startup", async () => {
  const f = await world.fixture();
  const run = world.created(f.service, f.request);
  const paused = f.service.pause({ commandId: randomUUID(), runId: run.envelope.runId, expectedVersion: run.version });
  assert.ok(paused.state === "applied");
  f.clock.advanceWall(24 * 60 * 60 * 1000);
  const reconcile = () => reconcileStartupCrash({ ...f, lifecycle: f.service, lock: f.lifetime });
  reconcile();
  assert.deepEqual(f.database.authority.runs.get(run.envelope.runId), paused.run);
  const notifications = f.database.authority.notifications.listByActor(LOCAL_OPERATOR_ACTOR_ID);
  assert.deepEqual(notifications, []);
  reconcile();
  assert.deepEqual(f.database.authority.runs.get(run.envelope.runId), paused.run);
  assert.deepEqual(f.database.authority.notifications.listByActor(LOCAL_OPERATOR_ACTOR_ID), notifications);
});

it("keeps a previous-day queue resumed across another start before a worker claims it", async () => {
  const f = await world.fixture();
  const run = seedHistoricalRun(f.database, f.clock, { ...f.request, dryRun: true });
  const { runId } = run.envelope;
  const paused = requireLifecycleApplied(f.service.pause({ commandId: randomUUID(), runId, expectedVersion: run.version, origin: "shutdown" }));
  f.clock.advanceWall(24 * 60 * 60 * 1000);
  const start = () => {
    reconcileStartupCrash({ ...f, lifecycle: f.service, lock: f.lifetime });
    resumeSystemPausedRuns(f.database, f.service);
  };
  start();
  const resumed = f.database.authority.runs.get(runId); assert.ok(resumed);
  assert.equal(resumed.lifecycle.state, "queued");
  assert.equal(resumed.pause, undefined);
  assert.equal(resumed.version, paused.version + 1);
  const audit = f.database.authority.lifecycleJournal.findRunResume(runId); assert.ok(audit);
  start();
  assert.deepEqual(f.database.authority.runs.get(runId), resumed);
  assert.deepEqual(f.database.authority.lifecycleJournal.findRunResume(runId), audit);
});

it("keeps a startup-resumed queue after an operator pause and Resume before its first claim", async () => {
  const f = await world.fixture();
  const run = seedHistoricalRun(f.database, f.clock, { ...f.request, dryRun: true });
  const { runId } = run.envelope;
  requireLifecycleApplied(f.service.pause({ commandId: randomUUID(), runId, expectedVersion: run.version, origin: "shutdown" }));
  f.clock.advanceWall(24 * 60 * 60 * 1000);
  const start = () => {
    reconcileStartupCrash({ ...f, lifecycle: f.service, lock: f.lifetime });
    resumeSystemPausedRuns(f.database, f.service);
  };
  start();
  const startupResume = f.database.authority.lifecycleJournal.findRunResume(runId); assert.ok(startupResume);
  const autoResumed = f.database.authority.runs.get(runId); assert.ok(autoResumed);
  const operatorPaused = requireLifecycleApplied(f.service.pause({ commandId: randomUUID(), runId, expectedVersion: autoResumed.version }));
  const operatorResumed = requireLifecycleApplied(f.service.resumePaused({ commandId: randomUUID(), runId, expectedVersion: operatorPaused.version }));
  assert.notDeepEqual(f.database.authority.lifecycleJournal.findRunResume(runId), startupResume);
  const manual = f.database.authority.runs.get(runId); assert.ok(manual);
  assert.equal(manual.version, operatorResumed.version);
  start();
  assert.deepEqual(f.database.authority.runs.get(runId), manual);
  assert.equal(manual.lifecycle.state, "queued");
  assert.deepEqual(f.database.authority.notifications.listByActor(LOCAL_OPERATOR_ACTOR_ID).filter(note => note.title === "RUN_STALE_QUEUE_CANCELLED"), []);
});

for (const mode of ["none", "attempting", "parked"] as const) it(`recovers an interrupted run with ${mode} write state and releases its resources once`, async () => {
  const f = await world.interruptedFixture(), now = f.clock.now().toISOString();
  const workerId = f.recoveryRequest.claim.workerId;
  const intent = mode === "none" ? undefined : mode === "parked"
    ? world.parkedWriteIntent(f.database, f.run, { writeIntentId: randomUUID(), code: "unknown", message: "Synthetic unresolved write" })
    : await attemptingOwnedWrite({ database: f.database, fence: async input => f.database.authority.writeIntents.fenceAttempt(input) }, f.run);
  const credentialKey = "ab".repeat(32);
  assert.equal(f.database.authority.duoCeremonyLeases.acquire({ credentialKey, workerId, system: "ucpath", now, ttlMs: 60000 }).state, "acquired");
  const reconcile = () => reconcileStartupCrash({ ...f, lifecycle: f.service });
  reconcile();
  const recovered = f.database.authority.runs.get(f.run.envelope.runId); assert.ok(recovered);
  if (intent === undefined) {
    assert.ok(recovered.lifecycle.state === "terminal" && recovered.lifecycle.outcome === "failed");
    assert.equal(f.database.authority.failures.listByRun(f.run.envelope.runId)[0]?.code, "RUN_INTERRUPTED_BY_CRASH");
  } else {
    assert.equal(recovered.lifecycle.state, "parked-write");
    assert.deepEqual(f.database.authority.writeIntents.get(intent.writeIntentId), interruptedIntent(intent, now));
    assert.equal(f.database.authority.runResults.get(f.run.envelope.runId), undefined);
  }
  assert.equal(f.database.authority.duoCeremonyLeases.get(credentialKey)?.state, "released");
  const notifications = f.database.authority.notifications.listByActor(LOCAL_OPERATOR_ACTOR_ID);
  assert.equal(notifications.filter(note => note.title === "RUN_CRASH_RESOURCES_RELEASED").length, 1);
  assert.equal(notifications.some(note => note.title === "RUN_INTERRUPTED_BY_CRASH"), false);
  assert.equal(notifications.some(note => note.title === "RUN_CRASH_WRITE_UNRESOLVED"), intent !== undefined);
  reconcile();
  assert.deepEqual(f.database.authority.runs.get(f.run.envelope.runId), recovered);
  assert.deepEqual(f.database.authority.notifications.listByActor(LOCAL_OPERATOR_ACTOR_ID), notifications);
});

it.each(["attempting", "parked"] as const)("keeps the %s write and its attempt parked through startup Resume", async mode => {
  const f = await world.interruptedFixture();
  const { runId } = f.run.envelope;
  const intent = mode === "parked"
    ? world.parkedWriteIntent(f.database, f.run, { writeIntentId: randomUUID(), code: "unknown", message: "Synthetic unresolved write" })
    : await attemptingOwnedWrite({ database: f.database, fence: async input => f.database.authority.writeIntents.fenceAttempt(input) }, f.run);
  const attempt = f.database.authority.writeAttempts.get(intent.currentAttemptId); assert.ok(attempt);
  const pause = requireLifecycleApplied(f.service.pause({ commandId: randomUUID(), runId, expectedVersion: f.run.version, origin: "shutdown" }));
  assert.equal(pause.pause?.origin, "shutdown");

  reconcileStartupCrash({ ...f, lifecycle: f.service });
  const recovered = f.database.authority.runs.get(runId); assert.ok(recovered);
  assert.equal(recovered.lifecycle.state, "parked-write");
  resumeSystemPausedRuns(f.database, f.service);
  resumeSystemPausedRuns(f.database, f.service);

  assert.deepEqual(f.database.authority.runs.get(runId), recovered);
  assert.equal(f.database.authority.lifecycleJournal.findRunResume(runId), undefined);
  assert.deepEqual(f.database.authority.writeIntents.get(intent.writeIntentId), interruptedIntent(intent, recovered.lifecycle.parkedAt));
  assert.deepEqual(f.database.authority.writeAttempts.get(intent.currentAttemptId), interruptedAttempt(attempt, recovered.lifecycle.parkedAt));
});

it.each(["attempting", "parked"] as const)("skips a settled system pause whose durable write is %s", async mode => {
  const f = await world.interruptedFixture();
  const { runId } = f.run.envelope, now = f.clock.now().toISOString();
  const intent = mode === "parked"
    ? world.parkedWriteIntent(f.database, f.run, { writeIntentId: randomUUID(), code: "unknown", message: "Synthetic unresolved write" })
    : await attemptingOwnedWrite({ database: f.database, fence: async input => f.database.authority.writeIntents.fenceAttempt(input) }, f.run);
  const paused = RunRecordSchema.parse({ ...f.run, lifecycle: { state: "queued" },
    pause: { state: "paused", origin: "shutdown", commandId: randomUUID(), requestedAt: now, pausedAt: now } });
  const database: Pick<AuthorityDatabase, "withAuthorityTransaction"> = {
    withAuthorityTransaction: work => f.database.withAuthorityTransaction(repositories =>
      work({ ...repositories, runs: { ...repositories.runs, listByPauseState: () => [paused] } })),
  };
  resumeSystemPausedRuns(database, { resumePaused: () => assert.fail("unresolved write must not dispatch Resume") });
  assert.deepEqual(f.database.authority.writeIntents.get(intent.writeIntentId), intent);
  assert.equal(f.database.authority.lifecycleJournal.findRunResume(runId), undefined);
});

it("finishes a healthy run after restart while a damaged Mark as failed record stays paused", async () => {
  const h = await writes.roundTrip();
  h.world.afterCommitClickBeforeTaskSettlement = async () => { throw new Error("Save response lost"); };
  await h.park(false);
  const intent = writes.parkedIntent(h.database);
  const run = h.database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
  assert.ok(run?.lifecycle.state === "parked-write");
  const target = { runId: WRITE_FIXTURE_RUN_ID, expectedVersion: run.version, writeIntentId: intent.writeIntentId, intentGeneration: intent.generation };
  assert.equal(h.kernel.execute(writes.resolutionCommand("fail-read-back", target, {})).state, "applied");
  const healthy = randomUUID();
  h.enqueue(healthy, 2, undefined, true);
  const service = testRunService(h.database, h.clock);
  for (const runId of [WRITE_FIXTURE_RUN_ID, healthy]) {
    const queued = h.database.authority.runs.get(runId);
    assert.ok(queued?.lifecycle.state === "queued");
    requireLifecycleApplied(service.pause({ commandId: randomUUID(), runId, expectedVersion: queued.version, origin: "shutdown" }));
  }
  const held = h.database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
  assert.equal(held?.pause?.state, "paused");
  {
    using raw = new DatabaseSync(h.profile.path);
    editStoredProof(raw, undefined, "UPDATE write_intents SET payload_json=json_remove(payload_json,'$.recheck') WHERE id=?", [intent.writeIntentId]);
  }

  const { database, resume } = h.restart();
  const lifecycle = testRunService(database, h.clock);
  const { machine, admission, lifetime: lock } = h.profile;
  reconcileStartupCrash({ database, machine, admission, lock, clock: h.clock, lifecycle });
  resumeSystemPausedRuns(database, lifecycle);

  assert.deepEqual((await resume()).outcomes.map(outcome => outcome.runId), [healthy]);
  assert.equal(database.authority.runs.get(healthy)?.lifecycle.state, "terminal");
  assert.deepEqual(database.authority.runs.get(WRITE_FIXTURE_RUN_ID), held);
  const day = queueFor({ ...h, database }).buildDashboardDayWire(h.clock.todayLocal());
  assert.ok(day.queueSurfaces.some(row => row.status === "blocked" && row.cardLine === "Mark as failed record is damaged"));
  assert.equal(writes.parkedIntent(database).status, "parked");
  assert.equal(database.authority.writeAttempts.listByIntent(intent.writeIntentId).length, 1);
  assert.equal(h.world.events.filter(event => event.startsWith("commit-click:")).length, 1);
});

type Interrupted = Awaited<ReturnType<typeof world.interruptedFixture>>;
type OpenSave = Awaited<ReturnType<typeof attemptingOwnedWrite>>;

function firstSave(f: Interrupted) {
  return attemptingOwnedWrite({ database: f.database, fence: async input => f.database.authority.writeIntents.fenceAttempt(input) }, f.run);
}

function secondSave(f: Interrupted, first: OpenSave): OpenSave {
  const writeIntentId = randomUUID(), writeAttemptId = randomUUID(), idempotencyKey = `${first.idempotencyKey}-second`;
  const { bindingProof, bindingProofDigest, runId, runAttempt } = first;
  f.database.authority.writeIntents.fenceAttempt(writeFenceFixtureInput(f.database, {
    intent: { ...first, writeIntentId, currentAttemptId: writeAttemptId, idempotencyKey, idempotencyKeyDigest: deriveIdempotencyKeyDigest(first.system, idempotencyKey) },
    attempt: { ...WRITE_ATTEMPT, writeIntentId, writeAttemptId, runId, runAttempt, bindingProof, bindingProofDigest } }));
  assert.equal(f.database.authority.writeIntents.listByRun(runId).length, 2);
  const stored = f.database.authority.writeIntents.get(writeIntentId);
  assert.ok(stored?.status === "attempting");
  return stored;
}

function proveAbsent(f: Interrupted, { writeIntentId, generation, version }: OpenSave) {
  const now = f.clock.now().toISOString();
  f.database.authority.writeIntents.settleRetryable({ writeIntentId, generation, expectedVersion: version, now,
    settlement: { state: "operator-confirmed-absent", writeIntentId, generation, operator: "local-operator", confirmedAt: now } });
}

function leaveWaiting(f: Interrupted, { writeIntentId, generation, version }: OpenSave) {
  f.database.authority.writeIntents.parkAttempt({ writeIntentId, generation, expectedVersion: version, now: f.clock.now().toISOString(),
    code: "unknown", message: "Synthetic unresolved write", authorityReason: deriveWriteAuthorityReason("post-fence-commit-exception", "exception", "synthetic") });
}

function leaveSubmitting(f: Interrupted, { writeIntentId }: OpenSave) {
  assert.equal(f.database.authority.writeIntents.get(writeIntentId)?.status, "attempting");
}

function assertStartRefused(f: Interrupted) {
  const before = f.database.custody.readProfileResourceCustody();
  assert.throws(() => reconcileStartupCrash({ ...f, lifecycle: f.service }), StartupCrashRecoveryRefusedError);
  assert.deepEqual(f.database.custody.readProfileResourceCustody(), before);
  assert.deepEqual(f.database.authority.notifications.listByActor(LOCAL_OPERATOR_ACTOR_ID), []);
}

it("parks only the exited worker's submission and keeps its generation", async () => {
  const f = await world.interruptedFixture();
  const intent = await firstSave(f);
  const attempt = f.database.authority.writeAttempts.get(intent.currentAttemptId);
  assert.ok(attempt);
  const exit = (workerId: string) => reconcileExitedWorker({ ...f, lifecycle: f.service, workerId });
  exit("person-lookup-worker-999");
  assert.deepEqual(f.database.authority.writeIntents.get(intent.writeIntentId), intent);
  assert.deepEqual(f.database.authority.writeAttempts.get(intent.currentAttemptId), attempt);
  exit(f.recoveryRequest.claim.workerId);
  assert.deepEqual(f.database.authority.writeIntents.get(intent.writeIntentId), interruptedIntent(intent, f.recoveryRequest.now));
  assert.deepEqual(f.database.authority.writeAttempts.get(intent.currentAttemptId), interruptedAttempt(attempt, f.recoveryRequest.now));
});

const earlierCrash = (f: Interrupted) => stageEarlierCrash(DatabaseSync, f);

it.each(["direct", "twice renewed"])("repairs a %s previous crash park once without changing the run or recording a second park", async history => {
  const f = await world.interruptedFixture();
  if (history === "twice renewed") {
    const { runId, claim } = f.recoveryRequest;
    requireLifecycleApplied(f.service.renewClaim({ commandId: randomUUID(), runId, claim }));
    f.run = requireLifecycleApplied(f.service.renewClaim({ commandId: randomUUID(), runId, claim }));
    f.recoveryRequest.expectedVersion = f.run.version;
  }
  const { parked: original, intent, attempt } = await earlierCrash(f);
  const { runId, now } = f.recoveryRequest;
  const parked = requireLifecycleApplied(f.service.transition({ commandId: randomUUID(), runId, expectedVersion: original.version, displayName: "Synthetic rename" }));
  const events = f.database.authority.timelineEvents.page({ runId });
  f.clock.advanceWall(1000);
  reconcileStartupCrash({ ...f, lifecycle: f.service });
  reconcileStartupCrash({ ...f, lifecycle: f.service });
  assert.deepEqual(f.database.authority.runs.get(runId), parked);
  assert.deepEqual(f.database.authority.writeIntents.get(intent.writeIntentId), interruptedIntent(intent, now));
  assert.deepEqual(f.database.authority.writeAttempts.get(intent.currentAttemptId), interruptedAttempt(attempt, now));
  assert.deepEqual(f.database.authority.timelineEvents.page({ runId }), events);
});

type Fixture = Awaited<ReturnType<typeof world.fixture>>;
function claimOtherRun(f: Fixture) {
  const workflow = f.request.workflow;
  const { member } = testAdmittedWorker(f.database, f.clock, { path: join(f.root, "state.db"), workflow, poolIndex: 2, browserSystems: [] });
  const other = world.created(f.service, { ...f.request, commandId: randomUUID(), matchKey: "other-synthetic-item" });
  const claimed = requireLifecycleApplied(f.service.claimNext({ commandId: randomUUID(), workflow, workerId: member.workerId, runtimeConfig: f.runtimeConfig }));
  assert.equal(claimed.envelope.runId, other.envelope.runId);
  return claimed;
}

it.each(["first", "last"] as const)("warns once for a lookalike park ordered %s and recovers the other run and lease", async order => {
  const f = await world.fixture(undefined, undefined, { interrupted: true });
  const before = order === "last" ? claimOtherRun(f) : undefined;
  const run = world.runningRun(f.service, f.request, f.runtimeConfig);
  const workerId = "person-lookup-worker-1";
  const claim = { workerId, claimGeneration: run.claimGeneration };
  const runId = run.envelope.runId;
  const now = f.clock.now().toISOString();
  const { database, service } = f;
  const { authority } = database;
  const intent = await attemptingOwnedWrite({ database, fence: async input => authority.writeIntents.fenceAttempt(input) }, run);
  const attempt = authority.writeAttempts.get(intent.currentAttemptId);
  assert.ok(attempt);
  const parked = requireLifecycleApplied(service.workerTransition({ commandId: randomUUID(), runId, expectedVersion: run.version, claim,
    lifecycle: { state: "parked-write", writeIntentId: intent.writeIntentId, intentGeneration: intent.generation, parkedAt: now,
      code: "unknown", message: `RUN_CRASH_WRITE_UNRESOLVED: ${ERROR_CATALOG.RUN_CRASH_WRITE_UNRESOLVED.text}` } }));
  const other = before ?? claimOtherRun(f);
  assert.equal(runId < other.envelope.runId, order === "first");
  assertUnprovedPark(f, { parked, intent, attempt }, workerId, other);
});

it("refuses a substituted crash audit ID even when the stored outcome agrees", async () => {
  const f = await world.interruptedFixture();
  const evidence = await earlierCrash(f);
  const { commandId, claim } = f.recoveryRequest;
  const auditId = randomUUID();
  using raw = new DatabaseSync(join(f.root, "state.db"));
  editStoredProof(raw, "command_audits_immutable",
    "UPDATE command_audits SET id=?, payload_json=json_set(payload_json,'$.auditId',?) WHERE command_id=?", [auditId, auditId, commandId]);
  editStoredProof(raw, undefined, "UPDATE commands SET outcome_json=json_set(outcome_json,'$.auditId',?) WHERE id=?", [auditId, commandId]);
  assertUnprovedPark(f, evidence, claim.workerId, claimOtherRun(f));
});

function removeAudit(f: Fixture, commandId: string) {
  using raw = new DatabaseSync(join(f.root, "state.db"));
  editStoredProof(raw, "command_audits_retained", "DELETE FROM command_audits WHERE command_id=?", [commandId]);
}

it.each(["missing rename audit", "duplicate crash owner"] as const)("keeps interrupted evidence with a %s and continues cleanup", async damage => {
  const f = await world.interruptedFixture();
  const evidence = await earlierCrash(f);
  const { runId, now, claim, expectedVersion } = f.recoveryRequest, commandId = randomUUID();
  if (damage === "missing rename audit") {
    const renamed = requireLifecycleApplied(f.service.transition({ commandId, runId, expectedVersion: evidence.parked.version, displayName: "First name" }));
    evidence.parked = requireLifecycleApplied(f.service.transition({ commandId: randomUUID(), runId, expectedVersion: renamed.version, displayName: null }));
    removeAudit(f, commandId);
  } else {
    const request = { commandId, runId, expectedVersion, displayName: "Competing rename" };
    const command = { kind: "run-lifecycle", commandId, operation: "transition", request, recordedAt: now,
      fence: { kind: "version", expectedVersion }, requestFingerprint: runLifecycleRequestFingerprint("transition", request) };
    insertHistory(f, evidence.parked.version, command);
  }
  assertUnprovedPark(f, evidence, claim.workerId, claimOtherRun(f));
});

it.each(["missing version", "duplicate running owner", "duplicate renewal", "missing audit", "other claim", "illegal priority", "illegal rename"] as const)(
  "leaves the interrupted save untouched after a pre-crash %s", async damage => {
    const f = await world.interruptedFixture();
    const { runId, now, claim, expectedVersion } = f.recoveryRequest;
    const commandId = randomUUID();
    if (damage === "duplicate renewal" || damage === "missing audit" || damage === "duplicate running owner") {
      requireLifecycleApplied(f.service.renewClaim({ commandId, runId, claim }));
    } else {
      assert.equal(f.database.authority.runs.renewClaim({ runId, now, claim }).state, "renewed");
    }
    const renewed = requireLifecycleApplied(f.service.renewClaim({ commandId: randomUUID(), runId, claim }));
    const evidence = await earlierCrash({ ...f, run: renewed, recoveryRequest: { ...f.recoveryRequest, expectedVersion: renewed.version } });
    if (damage === "missing audit") removeAudit(f, commandId);
    else if (damage !== "missing version") {
      const id = randomUUID();
      const owner = damage === "other claim" ? { ...claim, claimGeneration: claim.claimGeneration + 1 } : claim;
      const operation = damage === "other claim" || damage === "duplicate renewal" ? "renew-claim" : "transition";
      const version = damage === "duplicate running owner" ? expectedVersion - 1 : expectedVersion;
      const request = operation === "renew-claim" ? { commandId: id, runId, claim: owner }
        : { commandId: id, runId, expectedVersion: version, ...(damage === "illegal priority" ? { priority: "interactive" } : { displayName: "Competing name" }) };
      const fence = operation === "renew-claim" ? { kind: "claim", ...owner } : { kind: "version", expectedVersion: version };
      const command = { kind: "run-lifecycle", commandId: id, operation, request, recordedAt: now, fence, requestFingerprint: runLifecycleRequestFingerprint(operation, request) };
      insertHistory(f, version + 1, command);
    }
    assertUnprovedPark(f, evidence, claim.workerId, claimOtherRun(f));
  });

it.each(["acquisition", "validation", "running", "gap", "competing", "later", "false repeat", "wrong node"] as const)(
  "rejects an unproved executor history (%s) and continues cleanup", async damage => {
    const f = await executorHistory(world, damage === "gap" ? "gap" : "direct");
    const { claim, runId, now } = f.recoveryRequest;
    if (damage === "wrong node") {
      f.run = requireLifecycleApplied(f.service.workerTransition({ commandId: randomUUID(), runId, claim,
        lifecycle: { state: "running", workerId: claim.workerId, claimedAt: now, heartbeatAt: now, currentNodeId: "other-node" } }));
      f.recoveryRequest.expectedVersion = f.run.version;
    }
    const evidence = await earlierCrash(f);
    if (damage === "acquisition" || damage === "validation" || damage === "running") {
      removeAudit(f, f[damage]);
      using raw = new DatabaseSync(join(f.root, "state.db"));
      editStoredProof(raw, undefined, "DELETE FROM commands WHERE id=?", [f[damage]]);
    } else if (damage === "competing" || damage === "later" || damage === "false repeat") {
      const commandId = randomUUID();
      const operation = damage === "false repeat" ? "pause" : "transition";
      const expectedVersion = damage === "later" ? evidence.parked.version : f.initial.version - Number(damage === "competing");
      const request = { commandId, runId, expectedVersion, ...(operation === "transition" ? { displayName: "Other name" } : {}) };
      const command = { kind: "run-lifecycle", commandId, operation, request, recordedAt: now,
        fence: { kind: "version", expectedVersion }, requestFingerprint: runLifecycleRequestFingerprint(operation, request) };
      insertHistory(f, expectedVersion + Number(operation === "transition"), command);
    }
    assertUnprovedPark(f, evidence, claim.workerId, claimOtherRun(f));
  });

it.each(["pending", "withdrawn", "gap", "claimed", "reclaimed", "stop", "early stop", "early pause", "resume at node", "reclaimed paused",
  "prior pause", "late claimed", "wrong worker", "wrong generation", "wrong version"] as const)("reopens the stopped save with a %s history", async history => {
  const f = await executorHistory(world, history);
  const { parked, intent, attempt } = await stageEarlierCrash(DatabaseSync, f, history);
  if (history === "withdrawn" || history === "resume at node") assert.equal(parked.envelope.dryRun, false);
  const unproved = ["gap", "early pause", "early stop", "reclaimed paused", "late claimed", "wrong worker", "wrong generation", "wrong version"].includes(history);
  const result = await stoppedCrash(f);
  assert.ok(result);
  assert.deepEqual(result.run, parked);
  assert.deepEqual(result.intents, [unproved ? intent : interruptedIntent(intent, f.recoveryRequest.now)]);
  assert.deepEqual(result.attempts, [unproved ? attempt : interruptedAttempt(attempt, f.recoveryRequest.now)]);
  assert.deepEqual(result.warnings.map(note => note.links), unproved ? [[{ kind: "run", runId: f.recoveryRequest.runId }]] : []);
});

it("refuses cold admission for a mismatched attempt creation time before recovery", async () => {
  const f = await executorHistory(world);
  const { intent } = await earlierCrash(f);
  f.clock.advanceWall(1000);
  const path = join(f.root, "state.db");
  const sql = "SELECT * FROM write_attempts WHERE id=?";
  const damaged = (() => {
    using raw = new DatabaseSync(path);
    editStoredProof(raw, "write_attempts_immutable", "UPDATE write_attempts SET created_at=? WHERE id=?", [f.clock.now().toISOString(), intent.currentAttemptId]);
    return raw.prepare(sql).get(intent.currentAttemptId);
  })();
  await stoppedCrash(f, true);
  using reopened = new DatabaseSync(path, { readOnly: true });
  assert.deepEqual(reopened.prepare(sql).get(intent.currentAttemptId), damaged);
});

it("preserves an attempt with a mismatched creation time and continues cleanup", async () => {
  const f = await world.interruptedFixture();
  const evidence = await earlierCrash(f);
  const { currentAttemptId } = evidence.intent;
  using raw = new DatabaseSync(join(f.root, "state.db"));
  f.clock.advanceWall(1000);
  const createdAt = f.clock.now().toISOString();
  assert.notEqual(createdAt, evidence.attempt.recordedAt);
  editStoredProof(raw, "write_attempts_immutable", "UPDATE write_attempts SET created_at=? WHERE id=?", [createdAt, currentAttemptId]);
  const read = () => raw.prepare("SELECT * FROM write_attempts WHERE id=?").get(currentAttemptId);
  const damaged = read();
  assert.equal(damaged?.created_at, createdAt);
  assert.throws(() => f.database.authority.writeAttempts.get(currentAttemptId), /write_attempts-row-created_at-mismatch/u);
  assertUnprovedStartup(f, evidence, f.recoveryRequest.claim.workerId, claimOtherRun(f));
  assert.deepEqual(read(), damaged);
});

it.each(["attempting", "parked"] as const)("checks a parked run with an %s intent on the exact accepted startup image", async status => {
  const f = await world.interruptedFixture({ nativePaths: true });
  if (status === "attempting") await earlierCrash(f);
  else {
    leaveWaiting(f, await firstSave(f));
    requireLifecycleApplied(f.service.recoverCrash(f.recoveryRequest, f.lock));
  }
  const context = f.machine.readInstallationContext();
  assert.ok(context);
  const { profileId } = f.admission.profileBinding;
  await f.closeController();
  for (const pass of ["issue", "accept"]) {
    const lifetime = await RuntimeLifetimeLock.acquire(0);
    world.cleanups.push(() => lifetime.close());
    const machine = RuntimeAdmission.issue.acquireStoppedMachineControlMaintenance(context.workspace, lifetime);
    try {
      await AuthorityDatabase.stopped.withUpgradeInspections(() => withReusableReadonlyAuthoritySnapshots(async () => {
        const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
        AuthorityDatabase.stopped.inspectRegisteredPersonAtStartup(machine, profileId, "a".repeat(64));
        const checked = prepare.mock.calls.some(([sql]) => sql === "PRAGMA quick_check(1)");
        prepare.mockRestore();
        assert.equal(checked, pass === "issue");
        if (pass === "issue") return;
        const operation = machine.machine.maintenanceOperation();
        const owner = machine.profiles.admitStoppedProfileRepair(profileId, operation);
        try {
          const admission = owner.stopped.forStoppedMaintenance(operation);
          try { assert.equal(AuthorityDatabase.stopped.startupRecoveryIdle(admission, f.clock), status === "parked"); }
          finally { if (admission !== owner) admission.release(); }
        } finally { owner.release(); }
      }));
    } finally { machine.release(); }
  }
});

it("ends a run whose attempt was settled as safe to retry without claiming a save", async () => {
  const f = await world.interruptedFixture();
  const intent = await firstSave(f);
  proveAbsent(f, intent);
  const settled = f.database.authority.writeIntents.get(intent.writeIntentId);
  reconcileStartupCrash({ ...f, lifecycle: f.service });
  const run = f.database.authority.runs.get(f.run.envelope.runId);
  assert.ok(run?.lifecycle.state === "terminal" && run.lifecycle.outcome === "failed");
  const [failure] = f.database.authority.failures.listByRun(f.run.envelope.runId);
  assert.equal(failure?.code, "RUN_INTERRUPTED_BY_CRASH");
  assert.equal(failure.writeState, "not-attempted");
  assert.deepEqual(f.database.authority.writeIntents.get(intent.writeIntentId), settled);
});

it("lets Relay close after an ended run whose automatic check proved the save absent, only with that stored proof", async () => {
  const f = await world.interruptedFixture();
  const { writeIntentId, currentAttemptId, idempotencyKeyDigest, generation, version, fencedAt } = await firstSave(f);
  const now = f.clock.now().toISOString();
  const evidence = [ABSENCE_1, ABSENCE_2].map(absence => ({ ...absence, idempotencyKeyDigest, observedAt: fencedAt }));
  f.database.authority.writeIntents.settleRetryable({ writeIntentId, generation, expectedVersion: version, now,
    settlement: { state: "safe-to-retry", writeIntentId, generation, decidedAt: now, evidence } });
  const read = () => f.database.custody.readProfileResourceCustody();
  assert.throws(() => assertShutdownResourcesClosed(read()), /profile-shutdown-custody-unproved/u);
  reconcileStartupCrash({ ...f, lifecycle: f.service });
  assert.doesNotThrow(() => assertShutdownResourcesClosed(read()));
  assert.throws(() => assertLogoutResourcesClosed(read()), /credential-maintenance-custody-unproved/u);

  using raw = new DatabaseSync(join(f.root, "state.db"));
  const guard = raw.prepare("SELECT sql FROM sqlite_schema WHERE name = 'write_attempts_immutable'").get();
  assert.ok(typeof guard?.sql === "string");
  raw.exec("BEGIN; DROP TRIGGER write_attempts_immutable");
  assert.equal(raw.prepare("UPDATE write_attempts SET payload_json = json_set(payload_json, '$.outcome.settlement.evidence[0].queryDigest', ?) WHERE id = ?")
    .run("0".repeat(64), currentAttemptId).changes, 1);
  raw.exec(guard.sql);
  raw.exec("COMMIT");
  assert.equal(read().provedAbsentWriteAttempts, undefined);
  assert.throws(() => assertShutdownResourcesClosed(read()), /profile-shutdown-custody-unproved/u);
});

it("refuses other unfinished write states and rolls back all cleanup", async () => {
  const f = await world.interruptedFixture();
  secondSave(f, await firstSave(f));
  assertStartRefused(f);
});

it.each([
  ["a second one proved absent", proveAbsent],
  ["one still being submitted", leaveSubmitting],
  ["one waiting for an answer", leaveWaiting],
] as const)("refuses the start when a run holds a save proved absent and %s", async (_name, settleSecond) => {
  const f = await world.interruptedFixture();
  const first = await firstSave(f);
  const second = secondSave(f, first);
  proveAbsent(f, first);
  settleSecond(f, second);
  assertStartRefused(f);
});

it("refuses a closed controller without consuming a run", async () => {
  const f = await world.interruptedFixture();
  const closed = await RuntimeLifetimeLock.acquire(0);
  await closed.close();
  assert.throws(() => reconcileStartupCrash({ ...f, lock: closed, lifecycle: f.service }), StartupCrashRecoveryRefusedError);
  assert.deepEqual(f.database.authority.runs.get(f.run.envelope.runId), f.run);
});

it("refuses an unrelated held controller before changing any interrupted run or resource", async () => {
  const f = await world.interruptedFixture(), unrelated = await RuntimeLifetimeLock.acquire(0);
  const before = f.database.custody.readProfileResourceCustody(), generation = f.database.getMeta().authorityGeneration;
  try {
    assert.throws(() => reconcileStartupCrash({ ...f, lock: unrelated, lifecycle: f.service }), error => {
      assert.ok(error instanceof StartupCrashRecoveryRefusedError);
      assert.ok(error.cause instanceof Error);
      assert.equal(error.cause.message, "crash-recovery-controller-mismatch");
      return true;
    });
    assert.deepEqual(f.database.custody.readProfileResourceCustody(), before);
    assert.equal(f.database.getMeta().authorityGeneration, generation);
    assert.deepEqual(f.database.authority.notifications.listByActor(LOCAL_OPERATOR_ACTOR_ID), []);
    f.lifetime.assertHeld();
  } finally { await unrelated.close(); }
});

it("preserves the source-closure error identity for composition custody retention", async () => {
  const f = await world.interruptedFixture();
  const failure = new AuthoritySourceClosureUnprovedError([new Error("synthetic unclosed reader")]);
  vi.spyOn(f.database, "withAuthorityTransaction").mockImplementationOnce(() => { throw failure; });
  assert.throws(() => reconcileStartupCrash({ ...f, lifecycle: f.service }), error => error === failure);
});
