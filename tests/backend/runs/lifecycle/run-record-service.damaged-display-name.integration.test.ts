import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, it } from "vitest";
import { assertLogoutResourcesClosed, assertShutdownResourcesClosed } from "../../../../src/backend/storage/maintenance/profile-custody.js";
import { hasUnreadableEnding } from "../../../../src/backend/storage/sqlite/write-answer-authority.js";
import { lifecycleCommandId } from "../../../../src/rules/identity/identifiers.js";
import { WRITE_FIXTURE_NOW, WRITE_FIXTURE_RUN_ID } from "../../../support/fixtures/write-sequencer-contracts.js";
import { testRunService } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { createParkedWriteRoundTripTestWorld } from "../../../support/helpers/backend/parked-write-round-trip-world.js";
import { assertStopRefused, queueFor } from "../../../support/helpers/backend/parked-write-section.js";
import { editOpenStore, editStoredProof, shiftAuditedVersion } from "../../../support/helpers/backend/stored-proof-edit.js";

const { cleanup, roundTrip, parkedIntent, resolutionCommand } = createParkedWriteRoundTripTestWorld();
type Harness = Awaited<ReturnType<typeof roundTrip>>;
afterEach(cleanup);

function currentRun(harness: Harness) {
  const run = harness.database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
  assert.ok(run?.lifecycle.state === "queued");
  return run;
}

function renameRequest(run: ReturnType<typeof currentRun>, displayName: string) {
  return { commandId: randomUUID(), requestedAt: WRITE_FIXTURE_NOW, requestedBy: "local-operator", source: "dashboard",
    family: "run", type: "rename", target: { runId: WRITE_FIXTURE_RUN_ID, expectedVersion: run.version }, payload: { displayName } } as const;
}

async function queuedAnswer(type: "fail-read-back" | "recheck-write" | "resolve-write-absent") {
  const harness = await roundTrip();
  await harness.park(true);
  const run = harness.database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
  const intent = parkedIntent(harness.database);
  assert.ok(run?.lifecycle.state === "parked-write" && intent.status === "parked");
  const answer = resolutionCommand(type, { runId: WRITE_FIXTURE_RUN_ID, expectedVersion: run.version,
    writeIntentId: intent.writeIntentId, intentGeneration: intent.generation }, {});
  assert.equal(harness.kernel.execute(answer).state, "applied");
  return { harness, answer };
}

const DAMAGE = ["audit version", "missing transition", "changed save", "missing link", "misdirected link"] as const;

function damageEnding(harness: Harness, commandId: string, damage: typeof DAMAGE[number]) {
  editOpenStore(DatabaseSync, harness, raw => {
    const intentId = parkedIntent(harness.database).writeIntentId;
    switch (damage) {
      case "audit version": return shiftAuditedVersion(raw, commandId, -1);
      case "missing transition": return editStoredProof(raw, "command_audits_retained", "DELETE FROM command_audits WHERE command_id=?",
        [String(lifecycleCommandId("write-recheck", commandId))]);
      case "changed save": return editStoredProof(raw, undefined,
        "UPDATE write_intents SET payload_json=json_set(payload_json,'$.message','Synthetic edit') WHERE id=?", [intentId]);
      case "missing link": return editStoredProof(raw, undefined,
        "UPDATE write_intents SET payload_json=json_remove(payload_json,'$.recheck') WHERE id=?", [intentId]);
      case "misdirected link": return editStoredProof(raw, undefined,
        "UPDATE write_intents SET payload_json=json_set(payload_json,'$.recheck.commandId',?) WHERE id=?", [randomUUID(), intentId]);
    }
  });
}

function retainedEvidence(harness: Harness, commandId: string) {
  const { commands, lifecycleJournal, writeAttempts, failures, timelineEvents } = harness.database.authority;
  const intent = parkedIntent(harness.database);
  const transitionId = lifecycleCommandId("write-recheck", commandId);
  let audit: unknown;
  editOpenStore(DatabaseSync, harness, raw => {
    audit = raw.prepare("SELECT * FROM command_audits WHERE command_id=? ORDER BY id").all(commandId);
  });
  return { intent, attempts: writeAttempts.listByIntent(intent.writeIntentId), failures: failures.listByRun(WRITE_FIXTURE_RUN_ID),
    command: commands.get(commandId), audit,
    transition: lifecycleJournal.getCommand(transitionId), transitionAudit: lifecycleJournal.findAuditByCommand(transitionId),
    timeline: timelineEvents.page({ runId: WRITE_FIXTURE_RUN_ID, after: 0, limit: 1000 }), events: [...harness.world.events] };
}

async function assertDamagedDenials(harness: Harness) {
  const { database, kernel } = harness;
  const run = currentRun(harness);
  const projection = queueFor(harness);
  const row = projection.buildDashboardDayWire(harness.clock.todayLocal()).queueSurfaces[0];
  assert.equal(row?.status, "blocked");
  assert.equal(row?.cardLine, "Mark as failed record is damaged");
  assert.equal(row?.pauseControl?.state, "unavailable");
  assert.deepEqual(row?.actions.map(action => action.key), ["rename"]);
  assert.equal(hasUnreadableEnding(database.authority, run), true);
  for (const type of ["bump", "cancel", "pause", "resume", "retry", "delete"] as const) {
    const { payload: _payload, ...base } = renameRequest(run, "");
    const request = { ...base, type };
    const result = kernel.execute(request);
    assert.equal(result.state, "rejected", type);
    const audit = database.authority.commandAudits.findByCommand(request.commandId);
    assert.ok(audit);
    assert.deepEqual(audit.result, result);
    assert.deepEqual(audit.versionChanges, []);
    assert.deepEqual(kernel.execute(request), result);
  }
  const intent = parkedIntent(database);
  for (const type of ["recheck-write", "resolve-write-absent", "fail-read-back"] as const) {
    const request = resolutionCommand(type, { runId: WRITE_FIXTURE_RUN_ID, expectedVersion: run.version,
      writeIntentId: intent.writeIntentId, intentGeneration: intent.generation }, {});
    assert.equal(kernel.execute(request).state, "rejected");
  }
  await assertStopRefused(harness, projection, run.version, "Relay cannot stop this run while its save is unresolved.");
  const report = await harness.resume();
  assert.equal(report.stopped, "idle");
  assert.deepEqual(report.outcomes, []);
  assert.deepEqual(currentRun(harness), run);
  const custody = database.custody.readProfileResourceCustody();
  assert.deepEqual(custody.unreadableWriteRunIds, [WRITE_FIXTURE_RUN_ID]);
  assert.equal(custody.recordedEndingWriteAttempts, undefined);
  assert.throws(() => assertShutdownResourcesClosed(custody), /profile-shutdown-custody-unproved/u);
  assert.throws(() => assertLogoutResourcesClosed(custody), /credential-maintenance-custody-unproved/u);
}

function assertRenameAudit(harness: Harness, previous: ReturnType<typeof currentRun>, request: ReturnType<typeof renameRequest>,
  result: ReturnType<Harness["kernel"]["execute"]>) {
  const { displayName } = request.payload;
  const expectedVersion = previous.version + 1;
  const { commandAudits, lifecycleJournal } = harness.database.authority;
  const audit = commandAudits.findByCommand(request.commandId);
  assert.ok(audit);
  assert.deepEqual(audit.result, result);
  assert.deepEqual(audit.versionChanges, [{ target: { family: "run", runId: WRITE_FIXTURE_RUN_ID }, before: previous.version, after: expectedVersion }]);
  const journalId = lifecycleCommandId("operator-rename", request.commandId);
  const journal = lifecycleJournal.getCommand(journalId);
  const journalAudit = lifecycleJournal.findAuditByCommand(journalId);
  assert.ok(journal && "kind" in journal && journal.kind === "run-lifecycle");
  assert.deepEqual(journal.request, { commandId: journalId, runId: WRITE_FIXTURE_RUN_ID,
    expectedVersion: previous.version, displayName: displayName.trim() || null });
  assert.ok(journalAudit && "kind" in journalAudit && journalAudit.kind === "run-lifecycle" && journalAudit.result.kind === "run");
  assert.equal(journalAudit.result.appliedVersion, expectedVersion);
  assert.deepEqual(journalAudit.result.continuation, previous.envelope.continuation);
  assert.deepEqual(journalAudit.request, journal);
  assert.deepEqual(harness.kernel.execute(request), { state: "already-applied", commandId: request.commandId,
    affectedTargets: [{ family: "run", runId: WRITE_FIXTURE_RUN_ID }] });
  assert.deepEqual(commandAudits.findByCommand(request.commandId), audit);
  assert.deepEqual(lifecycleJournal.findAuditByCommand(journalId), journalAudit);
  const stale = { ...request, commandId: randomUUID() };
  assert.equal(harness.kernel.execute(stale).state, "conflict");
  assert.deepEqual(commandAudits.findByCommand(stale.commandId)?.versionChanges, []);
}

it.each(DAMAGE)("renames and clears a damaged ending with %s while retaining persisted evidence", async damage => {
  const { harness, answer } = await queuedAnswer("fail-read-back");
  damageEnding(harness, answer.commandId, damage);
  const before = currentRun(harness);
  const evidence = retainedEvidence(harness, answer.commandId);
  const renames: ReturnType<typeof renameRequest>[] = [];
  for (const displayName of ["Synthetic damaged save", "   "]) {
    const previous = currentRun(harness);
    const request = renameRequest(previous, displayName);
    renames.push(request);
    harness.clock.advanceWall(100);
    const result = harness.kernel.execute(request);
    assert.equal(result.state, "applied", JSON.stringify(result));
    const { displayName: _oldName, ...kept } = previous;
    const expected = { ...kept, version: previous.version + 1, updatedAt: harness.clock.now().toISOString(),
      ...(displayName.trim() === "" ? {} : { displayName }) };
    assert.deepEqual(currentRun(harness), expected);
    assertRenameAudit(harness, previous, request, result);
    const row = queueFor(harness).buildDashboardDayWire(harness.clock.todayLocal()).queueSurfaces[0];
    assert.deepEqual(row?.displayName, displayName.trim() === ""
      ? { state: "absent", reason: "the operator has not renamed this run" } : { state: "present", value: displayName });
    const rename = row?.actions.find(action => action.key === "rename");
    assert.ok(rename?.kind === "command");
    assert.equal(rename.expectedVersion, expected.version);
    assert.deepEqual(row?.actions.map(action => action.key), ["rename"]);
    assert.equal(row?.status, "blocked");
    assert.equal(row?.cardLine, "Mark as failed record is damaged");
    assert.equal(row?.pauseControl?.state, "unavailable");
    assert.equal(hasUnreadableEnding(harness.database.authority, currentRun(harness)), true);
    assert.deepEqual(currentRun(harness), expected);
    assert.deepEqual(retainedEvidence(harness, answer.commandId), evidence);
  }
  const cleared = currentRun(harness);
  assert.equal(cleared.version, before.version + 2);
  for (const request of renames) {
    const { commandAudits, lifecycleJournal } = harness.database.authority;
    const audit = commandAudits.findByCommand(request.commandId);
    const journalId = lifecycleCommandId("operator-rename", request.commandId);
    const journalAudit = lifecycleJournal.findAuditByCommand(journalId);
    assert.deepEqual(harness.kernel.execute(request), { state: "already-applied", commandId: request.commandId,
      affectedTargets: [{ family: "run", runId: WRITE_FIXTURE_RUN_ID }] });
    assert.deepEqual(commandAudits.findByCommand(request.commandId), audit);
    assert.deepEqual(lifecycleJournal.findAuditByCommand(journalId), journalAudit);
    assert.deepEqual(currentRun(harness), cleared);
  }
  assert.deepEqual(retainedEvidence(harness, answer.commandId), evidence);
});

it.each(DAMAGE)("preserves damaged-ending denials after naming and clearing a run with %s", async damage => {
  const { harness, answer } = await queuedAnswer("fail-read-back");
  damageEnding(harness, answer.commandId, damage);
  const evidence = retainedEvidence(harness, answer.commandId);
  await assertDamagedDenials(harness);
  for (const displayName of ["Synthetic damaged save", ""]) {
    const previous = currentRun(harness);
    assert.equal(harness.kernel.execute(renameRequest(previous, displayName)).state, "applied");
    const renamed = currentRun(harness);
    await assertDamagedDenials(harness);
    assert.deepEqual(currentRun(harness), renamed);
    assert.deepEqual(retainedEvidence(harness, answer.commandId), evidence);
  }
});

it.each([
  ["recheck-write", false], ["resolve-write-absent", false], ["recheck-write", true], ["resolve-write-absent", true],
] as const)("keeps Rename and Run next refused for a genuine %s check with shutdown pause %s", async (type, paused) => {
  const { harness, answer } = await queuedAnswer(type);
  if (paused) {
    assert.equal(testRunService(harness.database, harness.clock).pause({ commandId: randomUUID(), runId: WRITE_FIXTURE_RUN_ID,
      expectedVersion: currentRun(harness).version, origin: "shutdown" }).state, "applied");
  }
  const before = currentRun(harness);
  const evidence = retainedEvidence(harness, answer.commandId);
  assert.equal(hasUnreadableEnding(harness.database.authority, before), false);
  const row = queueFor(harness).buildDashboardDayWire(harness.clock.todayLocal()).queueSurfaces[0];
  assert.equal(row?.actions.some(action => action.key === "rename" || action.key === "bump"), false);
  assert.equal(row?.pauseControl?.state, paused ? "paused" : "unavailable");
  assert.equal(row?.pauseControl?.command, paused ? "resume" : undefined);
  for (const displayName of ["Synthetic check", ""]) {
    const request = renameRequest(before, displayName);
    const result = harness.kernel.execute(request);
    assert.ok(result.state === "rejected");
    assert.equal(result.code, "policy-refused");
    assert.deepEqual(harness.kernel.execute(request), result);
    assert.deepEqual(harness.database.authority.commandAudits.findByCommand(request.commandId)?.versionChanges, []);
  }
  const { payload: _payload, ...bump } = renameRequest(before, "");
  const request = { ...bump, type: "bump" };
  const refused = harness.kernel.execute(request);
  assert.ok(refused.state === "rejected" && refused.code === "policy-refused");
  assert.deepEqual(harness.kernel.execute(request), refused);
  assert.deepEqual(harness.database.authority.commandAudits.findByCommand(request.commandId)?.versionChanges, []);
  assert.deepEqual(currentRun(harness), before);
  assert.deepEqual(retainedEvidence(harness, answer.commandId), evidence);
});
