import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, it } from "vitest";
import { reconcileStartupCrash } from "../../../../src/backend/runs/lifecycle/startup-crash-recovery.js";
import { lifecycleCommandId, requireLifecycleApplied, resumeSystemPausedRuns } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { assertShutdownResourcesClosed } from "../../../../src/backend/storage/maintenance/profile-custody.js";
import { testRunService } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import type { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { WRITE_FIXTURE_RUN_ID } from "../../../support/fixtures/write-sequencer-contracts.js";
import { createParkedWriteRoundTripTestWorld } from "../../../support/helpers/backend/parked-write-round-trip-world.js";
import { recoverInterruptedTestRun } from "../../../support/helpers/backend/run-record-service-world.js";
import { answerParkedSave, parkedSaveOf } from "../../../support/helpers/backend/parked-save-answer.js";
import { queueFor } from "../../../support/helpers/backend/parked-write-section.js";
import { editOpenStore, editStoredProof } from "../../../support/helpers/backend/stored-proof-edit.js";

const writes = createParkedWriteRoundTripTestWorld();
afterEach(writes.cleanup);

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

it("closes after Saved on an interrupted Submit and confirms the original attempt after restart", async () => {
  const h = await writes.roundTrip();
  const { database, clock, world, profile } = h;
  const runId = WRITE_FIXTURE_RUN_ID;
  world.afterCommitClickBeforeTaskSettlement = async () => {
    assert.equal(writes.parkedIntent(database).status, "attempting");
    recoverInterruptedTestRun(database, clock, runId, profile.lifetime);
  };
  assert.equal((await h.park(false)).outcomes[0]?.state, "abandoned");
  const { intent } = parkedSaveOf(database, runId);
  assert.equal(intent.parkedCode, "unknown");
  assert.equal(intent.authorityReason.code, "interrupted-write");
  const attempt = database.authority.writeAttempts.get(intent.currentAttemptId);
  assert.ok(attempt?.outcome.state === "parked");
  assert.equal(answerParkedSave(h, runId, "Saved").state, "applied");
  const queued = database.authority.runs.get(runId);
  assert.ok(queued?.lifecycle.state === "queued");
  const paused = requireLifecycleApplied(testRunService(database, clock).pause({
    commandId: randomUUID(), runId, expectedVersion: queued.version, origin: "shutdown",
  }));
  assert.equal(paused.pause?.state, "paused");
  assert.doesNotThrow(() => assertShutdownResourcesClosed(database.custody.readProfileResourceCustody()));
  const restarted = h.restart();
  resumeSystemPausedRuns(restarted.database, testRunService(restarted.database, clock));
  assert.equal(restarted.database.authority.runs.get(runId)?.pause, undefined);
  world.probeResults.push({ state: "present", proof: { transactionId: "T123456" } });
  assert.equal((await restarted.resume()).outcomes[0]?.state, "done");
  const saved = writes.parkedIntent(restarted.database);
  assert.ok(saved.status === "committed");
  assert.equal(saved.resolution?.writeAttemptId, intent.currentAttemptId);
  assert.deepEqual(restarted.database.authority.writeAttempts.listByIntent(intent.writeIntentId), [attempt]);
  assert.deepEqual(world.events.filter(event => event.startsWith("commit-click:")), ["commit-click:ucpath.write-fixture.save-submit"]);
});
