import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { afterEach, it, vi } from "vitest";
import { deriveIdempotencyKeyDigest } from "../../../../src/rules/write-safety/write-safety.js";
import { createApplicationLifecycle } from "../../../../src/backend/runs/lifecycle/application-lifecycle.js";
import { assertShutdownResourcesClosed } from "../../../../src/backend/storage/maintenance/profile-custody.js";
import { lifecycleModel } from "../../../support/helpers/backend/lifecycle-model.js";
import { resumeSystemPausedRuns } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { canRestoreQueuedWrite } from "../../../../src/backend/storage/sqlite/write-answer-authority.js";
import { testRunService } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { absentProbeEvidence, WRITE_FIXTURE_NODE_ID, WRITE_FIXTURE_NOW, WRITE_FIXTURE_RUN_ID, WRITE_FIXTURE_WORKER_ID, unknownProbeVerdict } from "../../../support/fixtures/write-sequencer-contracts.js";
import { recoverInterruptedTestRun } from "../../../support/helpers/backend/run-record-service-world.js";
import { answerParkedSave, claimAnsweredRun, parkedSaveOf } from "../../../support/helpers/backend/parked-save-answer.js";
import { createParkedWriteRoundTripTestWorld } from "../../../support/helpers/backend/parked-write-round-trip-world.js";
import { reachedHooks } from "../../../support/helpers/backend/reached-hooks.js";
import { queueFor } from "../../../support/helpers/backend/parked-write-section.js";
import { damageQueuedAnswer, editOpenStore, editStoredProof, shiftAuditedVersion } from "../../../support/helpers/backend/stored-proof-edit.js";

const { roundTrip, parkedIntent, cleanup } = createParkedWriteRoundTripTestWorld();
afterEach(cleanup);

async function waiting() {
  const h = await roundTrip();
  assert.equal((await h.park()).outcomes[0]?.state, "parked-write");
  const { run, intent } = parkedSaveOf(h.database, WRITE_FIXTURE_RUN_ID);
  const { runId, workflow, traceId, itemId, attempt } = run.envelope;
  const target = { runId, workflowId: workflow, traceId, itemId, runAttempt: attempt, nodeId: WRITE_FIXTURE_NODE_ID,
    runVersion: run.version, writeIntentId: intent.writeIntentId, intentGeneration: intent.generation, intentVersion: intent.version,
    writeAttemptId: intent.currentAttemptId, occurrenceKeyDigest: intent.idempotencyKeyDigest, bindingProofDigest: intent.bindingProofDigest,
    workerId: WRITE_FIXTURE_WORKER_ID, expectedVersion: 1, lifetimeId: randomUUID(), installationId: randomUUID(), profileId: randomUUID() };
  const check = (owner: string = runId, expired = false, writeAttemptId: string = target.writeAttemptId) => {
    const checked = { ...target, runId: owner, writeAttemptId };
    const commandId = randomUUID(), requestedBy = "local-operator";
    const request = { family: "worker-browser", type: "check-parked-write", source: "run-detail", commandId, requestedBy, requestedAt: expired ? "2026-08-03T08:58:00.000Z" : WRITE_FIXTURE_NOW, target: checked };
    h.database.authority.commands.insert(request);
    if (expired) return;
    h.database.authority.commandAudits.insert({ request, auditId: randomUUID(), completedAt: WRITE_FIXTURE_NOW,
      result: { state: "applied", commandId, affectedTargets: [{ family: "worker-browser", workerId: target.workerId }, { family: "run", runId: owner }] },
      parkedWriteCheck: { result: { commandId, requestedBy, target: checked, observedAt: WRITE_FIXTURE_NOW, held: true,
        provenance: "not-observed", state: "unknown", code: "PARKED_CHECK_UNKNOWN", evidenceDigest: "0".repeat(64) } },
      versionChanges: [], affectedDependencyIds: [] });
  };
  h.world.events.length = 0;
  return { h, check, runId, workflow };
}

it.each(["newer attempt", "unsettled transition"] as const)("holds a direct Not saved claim with a %s", async damage => {
  const { h, runId, workflow } = await waiting();
  assert.equal(answerParkedSave(h, runId, "resolve-write-absent").state, "applied");
  const { runs } = h.database.authority;
  const queued = runs.get(runId);
  const retained = damageQueuedAnswer(DatabaseSync, h, parkedIntent(h.database).writeIntentId, damage);
  assert.equal(runs.claimNext({ workflow, workerId: WRITE_FIXTURE_WORKER_ID, now: WRITE_FIXTURE_NOW }).state, "idle");
  assert.deepEqual((await h.resume()).outcomes, []);
  assert.deepEqual(h.world.events, []);
  assert.deepEqual(runs.get(runId), queued);
  retained();
});

it("refuses Cancel with the support instruction when a later check holds the answer", async () => {
  const { h, runId, check } = await waiting();
  assert.equal(answerParkedSave(h, runId, "resolve-write-absent").state, "applied");
  check();
  const queued = h.database.authority.runs.get(runId);
  assert.ok(queued);
  const result = h.kernel.execute({ family: "run", type: "cancel", source: "dashboard", requestedBy: "local-operator",
    commandId: randomUUID(), requestedAt: WRITE_FIXTURE_NOW, target: { runId, expectedVersion: queued.version } });
  assert.equal(result.state, "rejected");
  assert.equal(result.message, "Relay cannot verify the latest save answer. Ask support to check the record. Do not save again.");
  assert.deepEqual(h.database.authority.runs.get(runId), queued);
  assert.deepEqual(h.world.events, []);
});

it("names the run and refuses Close Relay when the answer audit has lost its settlement", async () => {
  const { h, runId } = await waiting();
  assert.equal(answerParkedSave(h, runId, "resolve-write-absent").state, "applied");
  const { database, clock } = h;
  const queued = database.authority.runs.get(runId);
  const intent = parkedIntent(database);
  assert.ok(queued && intent.status === "parked" && intent.recheck);
  const { commandId } = intent.recheck;
  assert.equal(testRunService(database, clock).pause({ commandId: randomUUID(), runId, expectedVersion: queued.version, origin: "shutdown" }).state, "applied");
  assert.doesNotThrow(() => assertShutdownResourcesClosed(database.custody.readProfileResourceCustody()));
  editOpenStore(DatabaseSync, h, raw => editStoredProof(raw, undefined, "UPDATE commands SET state='admitted', outcome_json=NULL WHERE id=?", [commandId]));
  const facts = database.custody.readProfileResourceCustody();
  assert.deepEqual(facts.unreadableWriteRunIds, [runId]);
  assert.throws(() => assertShutdownResourcesClosed(facts), /profile-shutdown-custody-unproved/u);
  const lifecycle = createApplicationLifecycle({ database, model: lifecycleModel(database), requestQuit() {}, onFailure: error => { throw error; } });
  try {
    assert.deepEqual(await lifecycle.quitCheck(), { unreadableWriteRunId: runId });
  } finally {
    lifecycle.dispose();
  }
  assert.deepEqual(parkedIntent(database), intent);
  assert.deepEqual(h.world.events, []);
});

function localName(expectedVersion: number, displayName: string) {
  return { family: "run", type: "rename", source: "dashboard", requestedBy: "local-operator",
    commandId: randomUUID(), requestedAt: WRITE_FIXTURE_NOW, target: { runId: WRITE_FIXTURE_RUN_ID, expectedVersion }, payload: { displayName } } as const;
}

it.each(["later check", "cross-run check", "missing link", "damaged audit", "shared proof"] as const)("holds Not saved with a %s before either claim path", async damage => {
  const { h, runId, workflow, check } = await waiting();
  const parked = parkedSaveOf(h.database, runId);
  assert.equal(h.kernel.execute(localName(parked.run.version, "Synthetic original")).state, "applied");
  assert.equal(answerParkedSave(h, runId, "resolve-write-absent").state, "applied");
  const intent = parkedIntent(h.database);
  assert.ok(intent.status === "parked" && intent.recheck !== undefined);
  const { commandId } = intent.recheck;
  if (damage === "later check") check();
  else if (damage === "cross-run check") check(randomUUID());
  else editOpenStore(DatabaseSync, h, raw => {
    if (damage === "damaged audit") shiftAuditedVersion(raw, commandId, -1);
    else if (damage === "shared proof") {
      const idempotencyKey = "synthetic:other-save";
      const other = { ...intent, writeIntentId: randomUUID(), runId: randomUUID(), idempotencyKey,
        idempotencyKeyDigest: deriveIdempotencyKeyDigest(intent.system, idempotencyKey) };
      editStoredProof(raw, undefined, `INSERT INTO write_intents
        (id, system, idempotency_key, idempotency_key_digest, status, generation, run_id, payload_json, created_at, updated_at)
        SELECT ?, system, ?, ?, status, generation, ?, ?, created_at, updated_at FROM write_intents WHERE id=?`,
      [other.writeIntentId, idempotencyKey, other.idempotencyKeyDigest, other.runId, JSON.stringify(other), intent.writeIntentId]);
    } else editStoredProof(raw, undefined, "UPDATE write_intents SET payload_json=json_remove(payload_json,'$.recheck') WHERE id=?", [intent.writeIntentId]);
  });
  const before = parkedIntent(h.database);
  const { runs, writeAttempts } = h.database.authority;
  const queued = runs.get(runId);
  const row = queueFor(h).buildDashboardDayWire(h.clock.todayLocal()).queueSurfaces[0];
  assert.equal(row?.status, "blocked");
  assert.match(row.cardLine ?? "", /do not save again/iu);
  assert.equal(row.cardLine, "Save unverified. Do not save again");
  assert.equal(row.liveMessage.state, "present");
  assert.match(row.liveMessage.value, /do not save again/iu);
  assert.equal(row.liveMessage.value, "Relay cannot verify the latest save answer. Ask support to check the record. Do not save again.");
  assert.ok(queued);
  assert.equal(queued.displayName, "Synthetic original");
  assert.equal(row.rowRevision, queued.version);
  assert.equal(row.pauseControl?.state, "unavailable");
  assert.deepEqual(row.actions, []);
  const { commandAudits, delegationManifests } = h.database.authority;
  const attempts = writeAttempts.listByIntent(intent.writeIntentId);
  using raw = new DatabaseSync(h.profile.path, { readOnly: true });
  const audits = raw.prepare("SELECT * FROM command_audits WHERE command_id=? ORDER BY id");
  const savedAnswer = audits.all(commandId);
  assert.equal(savedAnswer.length, 1);
  for (const displayName of ["Synthetic replacement", ""]) {
    const request = localName(queued.version, displayName);
    const result = h.kernel.execute(request);
    assert.ok(result.state === "rejected");
    assert.equal(result.code, "policy-refused");
    const audit = commandAudits.findByCommand(request.commandId);
    assert.ok(audit);
    assert.deepEqual(audit.request, request);
    assert.deepEqual(audit.result, result);
    assert.deepEqual(audit.versionChanges, []);
    assert.deepEqual(h.kernel.execute(request), result);
    assert.equal(audits.all(request.commandId).length, 1);
    assert.deepEqual(commandAudits.findByCommand(request.commandId), audit);
    assert.deepEqual(audits.all(commandId), savedAnswer);
    assert.deepEqual(runs.get(runId), queued);
    assert.deepEqual(parkedIntent(h.database), before);
    assert.deepEqual(writeAttempts.listByIntent(intent.writeIntentId), attempts);
    assert.deepEqual(delegationManifests.listByParentRun(runId), []);
    assert.deepEqual(queueFor(h).buildDashboardDayWire(h.clock.todayLocal()).queueSurfaces, [row]);
  }
  assert.equal(runs.claimNext({ workflow, workerId: WRITE_FIXTURE_WORKER_ID, now: WRITE_FIXTURE_NOW }).state, "idle");
  assert.deepEqual((await h.resume()).outcomes, []);
  assert.deepEqual(h.world.events, []);
  assert.deepEqual(runs.get(runId), queued);
  assert.deepEqual(parkedIntent(h.database), before);
  assert.equal(writeAttempts.listByIntent(intent.writeIntentId).length, 1);
});

it("reads after an earlier Check again but holds a later check for the same attempt", async () => {
  const { h, runId, check } = await waiting();
  check();
  assert.equal(answerParkedSave(h, runId, "recheck-write").state, "applied");
  h.world.probeResults.push(unknownProbeVerdict(WRITE_FIXTURE_NOW));
  assert.equal((await h.resume()).outcomes[0]?.state, "parked-write");
  assert.deepEqual(h.world.events, ["probe"]);
  assert.equal(answerParkedSave(h, runId, "resolve-write-absent").state, "applied");
  const before = parkedIntent(h.database);
  check();
  assert.deepEqual((await h.resume()).outcomes, []);
  assert.deepEqual(h.world.events, ["probe"]);
  assert.deepEqual(parkedIntent(h.database), before);
});

it.each([
  ["expired", "missing"],
  ["expired", "reordered"],
  ["audited", "reordered"],
] as const)("refuses an %s Check again across generations when Not saved is %s", async (checkState, damage) => {
  const { h, runId, check } = await waiting();
  check(runId, checkState === "expired");
  assert.equal(answerParkedSave(h, runId, "resolve-write-absent").state, "applied");
  const first = parkedIntent(h.database);
  assert.ok(first.status === "parked" && first.recheck);
  const { commandId } = first.recheck;
  h.world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW));
  assert.equal((await h.resume()).outcomes[0]?.state, "parked-write");
  assert.equal(parkedSaveOf(h.database, runId).intent.generation, first.generation + 1);
  assert.equal(answerParkedSave(h, runId, "recheck-write").state, "applied");
  h.world.events.length = 0;
  const claim = () => claimAnsweredRun({ database: h.database, lifecycle: testRunService(h.database, h.clock) }, runId);
  assert.throws(() => h.database.withAuthorityTransaction(() => {
    assert.equal(claim().state, "applied");
    throw new Error("restore queued answer");
  }), /restore queued answer/u);
  assert.deepEqual(h.world.events, []);
  editOpenStore(DatabaseSync, h, raw => {
    if (damage === "reordered") {
      editStoredProof(raw, undefined, "UPDATE commands SET rowid=(SELECT MAX(rowid)+1 FROM commands) WHERE id=?", [commandId]);
      return;
    }
    editStoredProof(raw, "command_audits_retained", "DELETE FROM command_audits WHERE command_id=?", [commandId]);
    editStoredProof(raw, undefined, "DELETE FROM commands WHERE id=?", [commandId]);
  });
  const queued = h.database.authority.runs.get(runId);
  const before = parkedIntent(h.database);
  assert.deepEqual(claim(), { state: "refused", refusal: { reason: "none-eligible" } });
  assert.deepEqual(h.database.authority.runs.get(runId), queued);
  assert.deepEqual(parkedIntent(h.database), before);
  assert.deepEqual(h.world.events, []);
});

it("accepts an earlier Check again only for the proved generation before a retry", async () => {
  const { h, runId, check } = await waiting();
  check();
  const first = parkedIntent(h.database);
  assert.equal(answerParkedSave(h, runId, "resolve-write-absent").state, "applied");
  h.world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW));
  assert.equal((await h.resume()).outcomes[0]?.state, "parked-write");
  const second = parkedSaveOf(h.database, runId).intent;
  assert.equal(second.writeIntentId, first.writeIntentId);
  assert.equal(second.generation, first.generation + 1);
  assert.equal(answerParkedSave(h, runId, "recheck-write").state, "applied");
  h.world.events.length = 0;
  h.world.probeResults.push(unknownProbeVerdict(WRITE_FIXTURE_NOW));
  assert.equal((await h.resume()).outcomes[0]?.state, "parked-write");
  assert.deepEqual(h.world.events, ["probe"]);
  assert.equal(answerParkedSave(h, runId, "recheck-write").state, "applied");
  check();
  assert.deepEqual((await h.resume()).outcomes, []);
  assert.deepEqual(h.world.events, ["probe"]);
});

it("holds an older Not saved when only the later Saved lifecycle transition remains", async () => {
  const { h, runId, workflow } = await waiting();
  assert.equal(answerParkedSave(h, runId, "resolve-write-absent").state, "applied");
  const older = parkedIntent(h.database);
  h.world.probeResults.push(unknownProbeVerdict(WRITE_FIXTURE_NOW));
  assert.equal((await h.resume()).outcomes[0]?.state, "parked-write");
  assert.equal(answerParkedSave(h, runId, "Saved").state, "applied");
  const latest = parkedIntent(h.database);
  assert.ok(latest.status === "parked" && latest.recheck !== undefined);
  const { commandId } = latest.recheck;
  const queued = h.database.authority.runs.get(runId);
  editOpenStore(DatabaseSync, h, raw => {
    editStoredProof(raw, "command_audits_retained", "DELETE FROM command_audits WHERE command_id=?", [commandId]);
    editStoredProof(raw, undefined, "DELETE FROM commands WHERE id=?", [commandId]);
    editStoredProof(raw, undefined, "UPDATE write_intents SET payload_json=?, updated_at=? WHERE id=?",
      [JSON.stringify(older), older.updatedAt, older.writeIntentId]);
  });
  h.world.events.length = 0;
  assert.equal(h.database.authority.runs.claimNext({ workflow, workerId: WRITE_FIXTURE_WORKER_ID, now: WRITE_FIXTURE_NOW }).state, "idle");
  assert.deepEqual((await h.resume()).outcomes, []);
  assert.deepEqual(h.world.events, []);
  assert.deepEqual(h.database.authority.runs.get(runId), queued);
  assert.deepEqual(parkedIntent(h.database), older);
});

it.each(["queued", "validating", "running"] as const)("refuses a %s claim replay after a conflicting check", async state => {
  const { h, runId, workflow, check } = await waiting();
  const service = testRunService(h.database, h.clock);
  assert.equal(answerParkedSave(h, runId, "recheck-write").state, "applied");
  const active = h.database.authority.runtimeConfig.get();
  assert.ok(active);
  const { generation, settingsRevision, settingsFingerprint, configFingerprint } = active;
  const workerId = WRITE_FIXTURE_WORKER_ID;
  const request = { commandId: randomUUID(), workflow, workerId, runtimeConfig: { generation, settingsRevision, settingsFingerprint, configFingerprint } };
  let replayId: string = request.commandId;
  if (state === "queued") {
    editOpenStore(DatabaseSync, h, raw => {
      const row = raw.prepare("SELECT id FROM commands WHERE family='run-lifecycle' AND json_extract(request_json,'$.operation')='claim-next'").get();
      assert.ok(typeof row?.id === "string");
      replayId = row.id;
    });
  } else {
    const claimed = service.claimNext(request);
    assert.ok(claimed.state === "applied");
    const claim = { workerId, claimGeneration: claimed.run.claimGeneration };
    const times = { workerId, claimedAt: WRITE_FIXTURE_NOW, heartbeatAt: WRITE_FIXTURE_NOW };
    assert.equal(service.workerTransition({ commandId: randomUUID(), runId, claim, lifecycle: { state: "validating", ...times } }).state, "applied");
    if (state === "running") assert.equal(service.workerTransition({ commandId: randomUUID(), runId, claim,
      lifecycle: { state: "running", ...times, currentNodeId: WRITE_FIXTURE_NODE_ID } }).state, "applied");
  }
  const before = h.database.authority.runs.get(runId);
  assert.equal(before?.lifecycle.state, state);
  const replay = () => service.claimNext({ ...request, commandId: replayId });
  assert.equal(replay().state, "applied-already");
  check();
  assert.deepEqual(replay(), { state: "refused", refusal: { reason: "none-eligible" } });
  assert.deepEqual(h.database.authority.runs.get(runId), before);
  assert.deepEqual(h.world.events, []);
  if (state !== "queued") assert.equal(recoverInterruptedTestRun(h.database, h.clock, runId, h.profile.lifetime).lifecycle.state, "parked-write");
});

it.each(["shutdown", "stop"] as const)("keeps a conflicting answer intact on %s recovery", async path => {
  const { h, runId, check } = await waiting();
  const service = testRunService(h.database, h.clock);
  assert.equal(answerParkedSave(h, runId, path === "shutdown" ? "fail-read-back" : "recheck-write").state, "applied");
  const queued = h.database.authority.runs.get(runId);
  assert.ok(queued?.lifecycle.state === "queued");
  if (path === "shutdown") assert.equal(service.pause({ commandId: randomUUID(), runId, expectedVersion: queued.version, origin: "shutdown" }).state, "applied");
  else editOpenStore(DatabaseSync, h, raw => editStoredProof(raw, undefined,
    "UPDATE runs SET lifecycle_json=json_set(lifecycle_json,'$.cancelRequested',json('true')) WHERE id=?", [runId]));
  check();
  const before = h.database.authority.runs.get(runId), intent = parkedIntent(h.database);
  assert.ok(before);
  if (path === "shutdown") resumeSystemPausedRuns(h.database, service);
  else assert.equal(service.recoverStoppedWrite(before, h.profile.lifetime), false);
  assert.deepEqual(h.database.authority.runs.get(runId), before);
  assert.deepEqual(parkedIntent(h.database), intent);
  assert.deepEqual(h.world.events, []);
});

it("reads save owners once across selection and claim in an unchanged transaction", async () => {
  const { h, runId, workflow } = await waiting();
  assert.equal(answerParkedSave(h, runId, "recheck-write").state, "applied");
  const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
  try {
    const result = h.database.authority.runs.claimNext({ workflow, workerId: WRITE_FIXTURE_WORKER_ID, now: WRITE_FIXTURE_NOW });
    assert.equal(result.state, "claimed");
    const reads = prepare.mock.calls.map(([sql]) => sql);
    assert.equal(reads.filter(sql => /FROM write_intents WHERE run_id = \?/u.test(sql)).length, 1);
    assert.equal(reads.filter(sql => /FROM write_intents WHERE status IN/u.test(sql)).length, 1);
    assert.equal(reads.filter(sql => sql.includes("$.target.writeAttemptId") && sql.includes("check-parked-write")).length, 1);
    assert.equal(reads.filter(sql => sql.includes("check-parked-write") && sql.includes("ORDER BY commands.rowid")).length, 1);
  } finally {
    prepare.mockRestore();
  }
  assert.equal(recoverInterruptedTestRun(h.database, h.clock, runId, h.profile.lifetime).lifecycle.state, "parked-write");
});

it("seeks both run and attempt on a cold claim and holds a conflicting cross-run check", async () => {
  const { h, runId, check } = await waiting();
  assert.equal(answerParkedSave(h, runId, "resolve-write-absent").state, "applied");
  const intent = parkedIntent(h.database);
  assert.ok(intent.status === "parked");
  const run = h.database.authority.runs.get(runId);
  assert.ok(run);
  h.database.withAuthorityTransaction(() => {
    for (let i = 0; i < 128; i++) check(randomUUID(), true, randomUUID());
    check(randomUUID());
  });
  const reads = vi.spyOn(StatementSync.prototype, "all");
  try {
    h.database.withAuthorityTransaction(authority => {
      assert.equal(canRestoreQueuedWrite(authority, { ...run, cancelRequested: true }, intent), false);
    });
    const queries = reads.mock.contexts.flatMap(statement => statement instanceof StatementSync
      && statement.sourceSQL.includes("$.target.writeAttemptId") && statement.sourceSQL.includes("check-parked-write") ? [statement.sourceSQL] : []);
    assert.equal(queries.length, 1);
    using raw = new DatabaseSync(h.profile.path, { readOnly: true });
    const details = raw.prepare(`EXPLAIN QUERY PLAN ${queries[0]}`).all(runId, intent.currentAttemptId).map(row => row.detail);
    for (const key of ["run", "write_attempt"]) {
      assert.ok(details.includes(`SEARCH commands USING INDEX commands_target_${key}_idx (family=? AND <expr>=?)`), JSON.stringify(details));
    }
    assert.doesNotMatch(details.join("\n"), /SCAN commands\b/u);
  } finally { reads.mockRestore(); }
});

it("returns only matching decision rows before and after a proof cache invalidation", async () => {
  const { h, runId, check } = await waiting();
  assert.equal(answerParkedSave(h, runId, "recheck-write").state, "applied");
  const { database } = h;
  const run = database.authority.runs.get(runId);
  assert.ok(run);
  const intent = parkedIntent(database);
  assert.ok(intent.status === "parked");
  database.withAuthorityTransaction(authority => {
    for (let i = 0; i < 8; i++) check(randomUUID(), true, randomUUID());
    const reads = vi.spyOn(StatementSync.prototype, "all");
    try {
      assert.equal(canRestoreQueuedWrite(authority, { ...run, cancelRequested: true }, intent), true);
      check(randomUUID(), true, randomUUID());
      assert.equal(canRestoreQueuedWrite(authority, { ...run, cancelRequested: true }, intent), true);
      const counts = reads.mock.contexts.flatMap((statement, index) => {
        if (!(statement instanceof StatementSync) || !statement.sourceSQL.includes("check-parked-write")) return [];
        const result = reads.mock.results[index];
        assert.ok(result?.type === "return");
        return [result.value.length];
      });
      assert.deepEqual(counts, [1, 1]);
    } finally { reads.mockRestore(); }
  });
});

it.each(["outer transaction", "savepoint"])("discards a conflicting check proof after %s rollback", async boundary => {
  const { h, runId, check } = await waiting();
  assert.equal(answerParkedSave(h, runId, "recheck-write").state, "applied");
  const { database } = h;
  const run = database.authority.runs.get(runId);
  assert.ok(run);
  const intent = parkedIntent(database);
  assert.ok(intent.status === "parked");
  const rollback = () => assert.throws(() => database.withAuthorityTransaction(authority => {
    assert.equal(canRestoreQueuedWrite(authority, { ...run, cancelRequested: true }, intent), true);
    check(randomUUID());
    assert.equal(canRestoreQueuedWrite(authority, { ...run, cancelRequested: true }, intent), false);
    throw new Error("rollback conflicting check");
  }), /rollback conflicting check/u);
  if (boundary === "outer transaction") rollback();
  database.withAuthorityTransaction(authority => {
    if (boundary === "savepoint") rollback();
    assert.equal(canRestoreQueuedWrite(authority, { ...run, cancelRequested: true }, intent), true);
    assert.equal(authority.commands.listSaveDecisions(runId, intent.currentAttemptId).length, 1);
  });
});

it("rechecks ownership when admission records a check after selection", async () => {
  const { h, runId, check } = await waiting();
  const service = testRunService(h.database, h.clock);
  assert.equal(answerParkedSave(h, runId, "recheck-write").state, "applied");
  const before = h.database.authority.runs.get(runId);
  const admit = vi.fn(() => check());
  const result = claimAnsweredRun({ database: h.database, lifecycle: { claimNext: request => service.claimNext(request, admit) } }, runId);
  assert.equal(admit.mock.calls.length, 1);
  assert.deepEqual(result, { state: "refused", refusal: { reason: "none-eligible" } });
  assert.deepEqual(h.database.authority.runs.get(runId), before);
  assert.deepEqual(h.world.events, []);
});

it("parks a lost claim after an authenticated earlier check and asks for a fresh answer", async () => {
  const { h, runId, check } = await waiting();
  check();
  assert.equal(answerParkedSave(h, runId, "recheck-write").state, "applied");
  const { database, clock, profile } = h;
  const original = parkedIntent(database);
  assert.ok(original.status === "parked" && original.recheck);
  assert.equal(claimAnsweredRun({ database, lifecycle: testRunService(database, clock) }, runId).state, "applied");
  assert.equal(recoverInterruptedTestRun(database, clock, runId, profile.lifetime).lifecycle.state, "parked-write");
  const { intent } = parkedSaveOf(database, runId);
  assert.equal(intent.recheck, undefined);
  assert.equal(intent.currentAttemptId, original.currentAttemptId);
  assert.equal(answerParkedSave(h, runId, "recheck-write").state, "applied");
  check();
  assert.deepEqual(claimAnsweredRun({ database, lifecycle: testRunService(database, clock) }, runId),
    { state: "refused", refusal: { reason: "none-eligible" } });
  assert.deepEqual(h.world.events, []);
});

it("blocks a new fence when another run checks the same attempt after claim", async () => {
  const { h, runId, check } = await waiting();
  const { world, database } = h;
  const { hook, assertReached } = reachedHooks();
  assert.equal(answerParkedSave(h, runId, "resolve-write-absent").state, "applied");
  const intent = parkedIntent(database);
  const attempts = database.authority.writeAttempts.listByIntent(intent.writeIntentId);
  delete world.commitThrows;
  world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW));
  world.onPrepare = hook("competing check after a fresh absence", () => check(randomUUID()));
  await h.resume();
  assertReached();
  assert.deepEqual(database.authority.writeAttempts.listByIntent(intent.writeIntentId), attempts);
  assert.equal(parkedIntent(database).status, "parked");
  assert.deepEqual(world.events.filter(event => event.startsWith("commit-click:")), []);
});
