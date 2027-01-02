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
import { reconcileStartupCrash, StartupCrashRecoveryRefusedError } from "../../../../src/backend/runs/lifecycle/startup-crash-recovery.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../src/rules/identity/ids.js";
import { lifecycleCommandId, requireLifecycleApplied, resumeSystemPausedRuns } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { deriveIdempotencyKeyDigest, deriveWriteAuthorityReason } from "../../../../src/rules/write-safety/write-safety.js";
import { assertLogoutResourcesClosed, assertShutdownResourcesClosed } from "../../../../src/backend/storage/maintenance/profile-custody.js";
import { ABSENCE_1, ABSENCE_2, WRITE_ATTEMPT } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { writeFenceFixtureInput } from "../../../support/helpers/write-fence-fixture.js";
import { RunRecordSchema } from "../../../../src/models/run/record.js";
import type { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { testRunService } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { WRITE_FIXTURE_RUN_ID } from "../../../support/fixtures/write-sequencer-contracts.js";
import { createParkedWriteRoundTripTestWorld } from "../../../support/helpers/backend/parked-write-round-trip-world.js";
import { queueFor } from "../../../support/helpers/backend/parked-write-section.js";
import { editOpenStore, editStoredProof } from "../../../support/helpers/backend/stored-proof-edit.js";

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
    assert.deepEqual(f.database.authority.writeIntents.get(intent.writeIntentId), intent);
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
  assert.deepEqual(f.database.authority.writeIntents.get(intent.writeIntentId), intent);
  assert.deepEqual(f.database.authority.writeAttempts.get(intent.currentAttemptId), attempt);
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

const siblingProofDamage = ["missing Pause audit", "missing Pause command and audit", "mismatched Pause audit",
  "mismatched answer audit", "unsettled answer command", "missing prior Resume audit", "mismatched prior Resume audit",
  "mismatched prior Resume outcome"] as const;
type SiblingProofDamage = (typeof siblingProofDamage)[number];

function removePauseProof(path: string, damage: SiblingProofDamage, pauseId: string) {
  if (damage !== "missing Pause audit" && damage !== "missing Pause command and audit") return;
  using raw = new DatabaseSync(path);
  editStoredProof(raw, "command_audits_retained", "DELETE FROM command_audits WHERE command_id=?", [pauseId]);
  if (damage === "missing Pause command and audit") editStoredProof(raw, undefined, "DELETE FROM commands WHERE id=?", [pauseId]);
}

function damageOpenProof(store: { database: AuthorityDatabase; profile: { path: string } },
  damage: SiblingProofDamage, ids: { answer: string; pause: string; priorResume: string | undefined }) {
  if (damage === "unsettled answer command") editOpenStore(DatabaseSync, store, raw => {
    editStoredProof(raw, undefined, "UPDATE commands SET state='admitted', outcome_json=NULL WHERE id=?", [ids.answer]);
  });
  if (damage === "mismatched prior Resume outcome") {
    const id = ids.priorResume;
    assert.ok(id);
    editOpenStore(DatabaseSync, store, raw => {
      editStoredProof(raw, "command_audits_immutable", `UPDATE command_audits SET payload_json=json_set(payload_json,
        '$.result.appliedVersion',json_extract(payload_json,'$.result.appliedVersion')-1) WHERE command_id=?`, [id]);
    });
  }
  if (damage === "missing prior Resume audit") {
    const id = ids.priorResume;
    assert.ok(id);
    editOpenStore(DatabaseSync, store, raw => {
      editStoredProof(raw, "command_audits_retained", "DELETE FROM command_audits WHERE command_id=?", [id]);
    });
  }
  if (damage === "mismatched Pause audit" || damage === "mismatched answer audit" || damage === "mismatched prior Resume audit") {
    const id = damage === "mismatched Pause audit" ? ids.pause
      : damage === "mismatched prior Resume audit" ? ids.priorResume : lifecycleCommandId("write-recheck", ids.answer);
    assert.ok(id);
    editOpenStore(DatabaseSync, store, raw => {
      editStoredProof(raw, "command_audits_immutable", "UPDATE command_audits SET payload_json=json_set(payload_json,'$.request.recordedAt',?) WHERE command_id=?",
        ["2000-01-01T00:00:00.000Z", id]);
    });
  }
}

function seedPriorResume(database: AuthorityDatabase, service: ReturnType<typeof testRunService>, damage: SiblingProofDamage) {
  if (damage !== "missing prior Resume audit" && damage !== "mismatched prior Resume audit" && damage !== "mismatched prior Resume outcome") return undefined;
  const queued = database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
  assert.ok(queued?.lifecycle.state === "queued");
  const first = requireLifecycleApplied(service.pause({ commandId: randomUUID(), runId: WRITE_FIXTURE_RUN_ID, expectedVersion: queued.version, origin: "shutdown" }));
  resumeSystemPausedRuns(database, service);
  const priorResumeId = lifecycleCommandId("startup-resume", { runId: WRITE_FIXTURE_RUN_ID, pausedVersion: first.version });
  assert.equal(database.authority.lifecycleJournal.findRunResume(WRITE_FIXTURE_RUN_ID)?.request.commandId, priorResumeId);
  assert.equal(database.authority.runs.get(WRITE_FIXTURE_RUN_ID)?.pause, undefined);
  return priorResumeId;
}

const siblingCases = (["recheck-write", "resolve-write-absent"] as const).flatMap(type => siblingProofDamage.map(damage => [type, damage] as const));
it.each([...siblingCases, ["fail-read-back", "mismatched prior Resume outcome"] as const])(
  "resumes an eligible sibling after a %s answer with a %s", async (type, damage) => {
  const h = await writes.roundTrip();
  await h.park();
  const intent = writes.parkedIntent(h.database);
  assert.equal(intent.status, "parked");
  const run = h.database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
  assert.ok(run?.lifecycle.state === "parked-write");
  const target = { runId: WRITE_FIXTURE_RUN_ID, expectedVersion: run.version, writeIntentId: intent.writeIntentId, intentGeneration: intent.generation };
  const answer = writes.resolutionCommand(type, target, {});
  assert.equal(h.kernel.execute(answer).state, "applied");
  const service = testRunService(h.database, h.clock);
  const priorResumeId = seedPriorResume(h.database, service, damage);
  const healthy = randomUUID();
  h.enqueue(healthy, 2, undefined, true);
  for (const runId of [WRITE_FIXTURE_RUN_ID, healthy]) {
    const queued = h.database.authority.runs.get(runId);
    assert.ok(queued);
    requireLifecycleApplied(service.pause({ commandId: randomUUID(), runId, expectedVersion: queued.version, origin: "shutdown" }));
  }
  const held = h.database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
  assert.ok(held?.pause?.state === "paused");
  const pending = writes.parkedIntent(h.database);
  const attempts = h.database.authority.writeAttempts.listByIntent(intent.writeIntentId);
  const audit = h.database.authority.commandAudits.findByCommand(answer.commandId);
  assert.ok(audit);
  removePauseProof(h.profile.path, damage, held.pause.commandId);
  const { database, resume } = h.restart();
  damageOpenProof({ ...h, database }, damage, { answer: answer.commandId, pause: held.pause.commandId, priorResume: priorResumeId });
  const { authority } = database;
  const pauseRevision = authority.lifecycleJournal.findRunRevision(WRITE_FIXTURE_RUN_ID, held.version);
  assert.equal(pauseRevision?.commandId, damage === "missing Pause command and audit" ? undefined : held.pause.commandId);
  const custody = database.custody.readProfileResourceCustody();
  if (damage === "mismatched answer audit" || damage === "unsettled answer command") {
    assert.throws(() => assertShutdownResourcesClosed(custody), /profile-shutdown-custody-unproved/u);
  } else {
    if (damage === "missing Pause audit" || damage === "mismatched Pause audit")
      assert.throws(() => authority.lifecycleJournal.findRunPause(WRITE_FIXTURE_RUN_ID, held.version), /run-pause-audit-unavailable/u);
    assert.deepEqual(custody.recordedEndingWriteAttempts, [{ runId: intent.runId, writeIntentId: intent.writeIntentId, currentAttemptId: intent.currentAttemptId }]);
  }
  if (priorResumeId !== undefined) {
    assert.throws(() => authority.lifecycleJournal.findRunResume(WRITE_FIXTURE_RUN_ID, held.version), /run-resume-audit-unavailable/u);
    assert.throws(() => authority.lifecycleJournal.findContinuationIssue(WRITE_FIXTURE_RUN_ID), /run-resume-audit-unavailable/u);
  }
  const lifecycle = testRunService(database, h.clock);
  const { machine, admission, lifetime: lock } = h.profile;
  reconcileStartupCrash({ database, machine, admission, lock, clock: h.clock, lifecycle });
  const events = [...h.world.events];
  assert.throws(() => resumeSystemPausedRuns(database, {
    resumePaused: () => ({ state: "refused", refusal: { reason: "policy-refused" } }),
  }), /run lifecycle policy-refused/u);
  const storageError = new Error("run-pause-audit-unavailable");
  assert.throws(() => resumeSystemPausedRuns(database, { resumePaused: () => { throw storageError; } }), error => error === storageError);
  resumeSystemPausedRuns(database, lifecycle);
  assert.deepEqual(h.world.events, events);
  assert.equal(authority.runs.get(healthy)?.pause, undefined);
  assert.ok(authority.lifecycleJournal.findRunResume(healthy));
  assert.deepEqual((await resume()).outcomes.map(outcome => outcome.runId), [healthy]);
  assert.equal(authority.runs.get(healthy)?.lifecycle.state, "terminal");
  assert.deepEqual(authority.runs.get(WRITE_FIXTURE_RUN_ID), held);
  const latestResumeId = lifecycleCommandId("startup-resume", { runId: WRITE_FIXTURE_RUN_ID, pausedVersion: held.version });
  assert.equal(authority.lifecycleJournal.getCommand(latestResumeId), undefined);
  assert.deepEqual(authority.commandAudits.findByCommand(answer.commandId), audit);
  assert.deepEqual(writes.parkedIntent(database), pending);
  assert.deepEqual(authority.writeAttempts.listByIntent(intent.writeIntentId), attempts);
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
  assert.doesNotThrow(() => assertLogoutResourcesClosed(read()));

  using raw = new DatabaseSync(join(f.root, "state.db"));
  const guard = raw.prepare("SELECT sql FROM sqlite_schema WHERE name = 'write_attempts_immutable'").get();
  assert.ok(typeof guard?.sql === "string");
  raw.exec("BEGIN; DROP TRIGGER write_attempts_immutable");
  assert.equal(raw.prepare("UPDATE write_attempts SET payload_json = json_set(payload_json, '$.outcome.settlement.evidence[0].queryDigest', ?) WHERE id = ?")
    .run("0".repeat(64), currentAttemptId).changes, 1);
  raw.exec(guard.sql);
  raw.exec("COMMIT");
  assert.equal(read().provedAbsentWriteAttempts, undefined);
  assert.throws(() => assertLogoutResourcesClosed(read()), /credential-maintenance-custody-unproved/u);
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
