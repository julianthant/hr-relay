import { assertCredentialCopyResourcesClosed, assertLogoutResourcesClosed, assertShutdownResourcesClosed } from "../../../../src/backend/storage/maintenance/profile-custody.js";
import { holdsWriteAnswer } from "../../../../src/backend/storage/sqlite/write-answer-authority.js";
import { RunRecordSchema } from "../../../../src/models/run/record.js";
import { deriveIdempotencyKeyDigest } from "../../../../src/rules/write-safety/write-safety.js";
import { editStoredProof } from "../../../support/helpers/backend/stored-proof-edit.js";
import { PositiveIntSchema } from "../../../../src/rules/identity/ids.js";
import { cancelParkedSave } from "../../../support/helpers/backend/cancelled-save-harness.js";
import { parkedSection } from "../../../support/helpers/backend/parked-write-section.js";
import { createParkedWriteRoundTripTestWorld } from "../../../support/helpers/backend/parked-write-round-trip-world.js";
import { testRunService } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { lifecycleCommandId, resumeSystemPausedRuns } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it, vi } from "vitest";
import { absentProbeEvidence, WRITE_FIXTURE_NODE_ID, WRITE_FIXTURE_NOW, WRITE_FIXTURE_RUN_ID, WRITE_FIXTURE_WORKFLOW_ID } from "../../../support/fixtures/write-sequencer-contracts.js";
import { unprovableWriteFixture, writeFixtureDescriptor, writeFixtureQueuedRun, writeFixtureSaveDescriptor } from "../../../support/fixtures/write-sequencer-descriptors.js";

const { cleanup, roundTrip, parkedIntent, resolutionCommand } = createParkedWriteRoundTripTestWorld();


afterEach(cleanup);

describe("post-fence park → typed outcome arm → typed operator resolution", () => {

  it.each(["current", "queued"] as const)("keeps an unprovable Save parked after a lost response and a %s absence request", async mode => {
    const { descriptor, commit } = unprovableWriteFixture();
    const harness = await roundTrip(mode === "queued" ? writeFixtureDescriptor : descriptor, undefined, descriptor, commit);
    const { database, world, kernel } = harness;
    world.afterCommitClickBeforeTaskSettlement = async () => { throw new Error("Save response lost"); };
    await harness.park(false);
    const intent = parkedIntent(database);
    const parked = database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
    assert.ok(intent.status === "parked" && parked?.lifecycle.state === "parked-write");
    const attempts = database.authority.writeAttempts.listByIntent(intent.writeIntentId);
    const target = { runId: WRITE_FIXTURE_RUN_ID, expectedVersion: parked.version,
      writeIntentId: intent.writeIntentId, intentGeneration: intent.generation };
    const absent = absentProbeEvidence(WRITE_FIXTURE_NOW);
    world.probeResults.push(absent);
    const probesBeforeResume = world.events.filter(event => event === "probe").length;
    const result = kernel.execute(resolutionCommand("resolve-write-absent", target, {}));
    if (mode === "current") {
      assert.ok(result.state === "rejected" && result.code === "policy-refused");
      assert.match(result.message, /empty form/u);
      const section = parkedSection(harness, descriptor);
      assert.match(section.parkedMessage, /empty form/u);
      assert.deepEqual(section.decision?.options.map(option => option.id), ["saved", "mark-as-failed"]);
      assert.deepEqual(parkedIntent(database), intent);
      assert.deepEqual(database.authority.runs.get(WRITE_FIXTURE_RUN_ID), parked);
      assert.equal(kernel.execute(resolutionCommand("recheck-write", target, {})).state, "applied");
    } else {
      assert.equal(result.state, "applied");
    }
    await harness.resume();
    const held = parkedIntent(database);
    assert.ok(held.status === "parked" && held.generation === intent.generation && held.currentAttemptId === intent.currentAttemptId);
    assert.deepEqual(database.authority.writeAttempts.listByIntent(intent.writeIntentId), attempts);
    assert.deepEqual(world.probeResults, mode === "current" ? [] : [absent]);
    assert.equal(world.events.filter(event => event === "probe").length - probesBeforeResume, mode === "current" ? 1 : 0);
    harness.enqueue(randomUUID(), 2);
    assert.equal((await harness.resume()).outcomes[0]?.state, "failed");
    assert.deepEqual(parkedIntent(database), held);
    assert.equal(world.events.filter(event => event.startsWith("commit-click:")).length, 1);
  });

  it("settles an unprovable Save on an independent positive recheck", async () => {
    const { descriptor, commit } = unprovableWriteFixture();
    const harness = await roundTrip(descriptor, undefined, descriptor, commit);
    harness.world.afterCommitClickBeforeTaskSettlement = async () => { throw new Error("Save response lost"); };
    await harness.park(false);
    const intent = parkedIntent(harness.database);
    const parked = harness.database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
    assert.ok(parked?.lifecycle.state === "parked-write");
    const command = resolutionCommand("recheck-write", { runId: WRITE_FIXTURE_RUN_ID, expectedVersion: parked.version,
      writeIntentId: intent.writeIntentId, intentGeneration: intent.generation }, {});
    assert.equal(harness.kernel.execute(command).state, "applied");
    harness.world.probeResults.push({ state: "present", proof: { transactionId: "T998877" } });
    assert.equal((await harness.resume()).outcomes[0]?.state, "done");
    assert.equal(parkedIntent(harness.database).status, "committed");
    assert.equal(harness.world.events.filter(event => event.startsWith("commit-click:")).length, 1);
  });

  it.each(["recheck-write", "resolve-write-absent", "fail-read-back"] as const)("accepts %s while the clock keeps running", async type => {
    const harness = await roundTrip();
    const { clock, database, kernel, world } = harness;
    world.afterCommitClickBeforeTaskSettlement = async () => { throw new Error("Save response lost"); };
    await harness.park(false);
    const intent = parkedIntent(database);
    const parked = database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
    assert.ok(parked?.lifecycle.state === "parked-write");
    const command = resolutionCommand(type, { runId: WRITE_FIXTURE_RUN_ID, expectedVersion: parked.version,
      writeIntentId: intent.writeIntentId, intentGeneration: intent.generation }, {});
    let at = clock.nowMs();
    const running = vi.spyOn(clock, "now").mockImplementation(() => new Date(at++));
    try { assert.equal(kernel.execute(command).state, "applied"); }
    finally { running.mockRestore(); }

    const answered = parkedIntent(database);
    const queued = database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
    assert.ok(answered.status === "parked" && answered.recheck !== undefined);
    assert.equal(queued?.lifecycle.state, "queued");
    assert.equal(queued.updatedAt, answered.recheck.requestedAt);
    assert.equal(world.events.filter(event => event.startsWith("commit-click:")).length, 1);
  });

  it("recheck settles the same beat ⑦ bundle and resumes the run", async () => {
    const harness = await roundTrip();
    await harness.park();
    const intent = parkedIntent(harness.database);
    const parked = harness.database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
    assert.ok(parked);

    const parks = harness.database.authority.timelineEvents.page({ runId: WRITE_FIXTURE_RUN_ID })
      .filter(record => record.payload.kind === "write-parked");
    assert.equal(parks.length, 1);
    assert.deepEqual(parks[0].payload, { kind: "write-parked", runId: WRITE_FIXTURE_RUN_ID,
      workflow: WRITE_FIXTURE_WORKFLOW_ID, attempt: parked.envelope.attempt, traceId: parked.envelope.traceId,
      nodeId: WRITE_FIXTURE_NODE_ID, writeIntentId: intent.writeIntentId, generation: intent.generation });

    const command = resolutionCommand("recheck-write", {
      runId: WRITE_FIXTURE_RUN_ID,
      expectedVersion: parked.version,
      writeIntentId: intent.writeIntentId,
      intentGeneration: intent.generation,
    }, {});
    const result = harness.kernel.execute(command);
    assert.equal(result.state, "applied");

    harness.world.events.length = 0;
    harness.world.probeResults.push({ state: "present", proof: { transactionId: "T998877" } });
    assert.equal((await harness.resume()).outcomes[0]?.state, "done");
    assert.equal(harness.world.events.some(event => /prepare|stage|fence|commit-click/u.test(event)), false);
    const settled = harness.database.authority.writeIntents.get(intent.writeIntentId);
    assert.ok(settled && settled.status === "committed");
    const resumed = harness.database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
    assert.ok(resumed && resumed.lifecycle.state === "terminal");
    assert.equal(resumed.envelope.startAt, WRITE_FIXTURE_NODE_ID);
    const checkpoint = harness.database.authority.runCheckpoints.latest(
      WRITE_FIXTURE_WORKFLOW_ID,
      parked.envelope.itemId,
      WRITE_FIXTURE_NODE_ID,
    );
    assert.ok(checkpoint);
    const nestedId = lifecycleCommandId("write-recheck", command.commandId);
    assert.notEqual(nestedId, command.commandId);
    assert.ok(harness.database.authority.commands.get(command.commandId));
    const nested = harness.database.authority.lifecycleJournal.getCommand(nestedId);
    assert.ok(nested && "kind" in nested && nested.kind === "run-lifecycle");
    const generation = harness.database.getMeta().authorityGeneration;
    assert.equal(harness.kernel.execute(command).state, "already-applied");
    assert.equal(harness.database.getMeta().authorityGeneration, generation);
  });

  it("Not saved queues a read that settles a saved write against the original attempt", async () => {
    const harness = await roundTrip();
    await harness.park();
    const intent = parkedIntent(harness.database);
    const parked = harness.database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
    assert.ok(parked);
    const command = resolutionCommand("resolve-write-absent", { runId: WRITE_FIXTURE_RUN_ID, expectedVersion: parked.version,
      writeIntentId: intent.writeIntentId, intentGeneration: intent.generation }, {});
    assert.equal(harness.kernel.execute(command).state, "applied");
    const requested = harness.database.authority.writeIntents.get(intent.writeIntentId);
    assert.ok(requested?.status === "parked" && requested.recheck?.commandId === command.commandId);
    assert.equal(harness.database.authority.writeAttempts.listByIntent(intent.writeIntentId).length, 1, "the answer itself starts no attempt");

    harness.world.events.length = 0;
    harness.world.probeResults.push({ state: "present", proof: { transactionId: "T998877" } });
    assert.equal((await harness.resume()).outcomes[0]?.state, "done");
    assert.equal(harness.world.events[0], "probe");
    assert.equal(harness.world.events.some(event => /prepare|commit-click/u.test(event)), false, "a present probe files nothing again");
    const saved = harness.database.authority.writeIntents.get(intent.writeIntentId);
    assert.ok(saved?.status === "committed");
    assert.equal(saved.resolution?.writeAttemptId, requested.currentAttemptId);
    assert.deepEqual(saved.completionProof.value, { transactionId: "T998877" });
  });

  it("file again leaves a read-back failure parked when the fresh read is indeterminate", async () => {
    const harness = await roundTrip(writeFixtureSaveDescriptor, undefined, writeFixtureSaveDescriptor);
    harness.world.verifyResults.push({ state: "unknown", reason: "Read unavailable", observedAt: WRITE_FIXTURE_NOW });
    await harness.park(false);
    const intent = parkedIntent(harness.database);
    const parked = harness.database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
    assert.ok(intent.status === "parked" && parked?.lifecycle.state === "parked-write");
    const command = resolutionCommand("resolve-write-absent", { runId: WRITE_FIXTURE_RUN_ID, expectedVersion: parked.version,
      writeIntentId: intent.writeIntentId, intentGeneration: intent.generation }, {});
    assert.equal(harness.kernel.execute(command).state, "applied");

    harness.world.events.length = 0;
    harness.world.probeResults.push({ state: "unknown", reason: "Read unavailable", observedAt: WRITE_FIXTURE_NOW });
    assert.equal((await harness.resume()).outcomes[0]?.state, "parked-write");
    assert.deepEqual(harness.world.events, ["probe"]);
    const retained = parkedIntent(harness.database);
    assert.ok(retained.status === "parked" && retained.generation === intent.generation);
    assert.equal(harness.database.authority.writeAttempts.listByIntent(intent.writeIntentId).length, 1);

    const { database } = harness;
    const parks = database.authority.timelineEvents.page({ runId: WRITE_FIXTURE_RUN_ID }).filter(event => event.payload.kind === "write-parked");
    assert.equal(parks.length, 2);
    const section = parkedSection(harness, writeFixtureSaveDescriptor);
    assert.equal(section.native?.eventId, parks[1]?.eventId);
    assert.deepEqual(section.decision?.options.map(option => option.id), ["check-again", "saved", "not-saved", "mark-as-failed"]);
  });

  it("offers the answers again after Not saved on an unconfirmed save ends in an unclear read", async () => {
    const harness = await roundTrip();
    await harness.park();
    const { database, world } = harness;
    const intent = parkedIntent(database);
    const parked = database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
    assert.ok(intent.status === "parked" && parked?.lifecycle.state === "parked-write");
    assert.deepEqual(parkedSection(harness).decision?.options.map(option => option.id), ["saved", "not-saved", "mark-as-failed"]);
    assert.equal(harness.kernel.execute(resolutionCommand("resolve-write-absent", { runId: WRITE_FIXTURE_RUN_ID,
      expectedVersion: parked.version, writeIntentId: intent.writeIntentId, intentGeneration: intent.generation }, {})).state, "applied");
    world.probeResults.push({ state: "unknown", reason: "Read unavailable", observedAt: WRITE_FIXTURE_NOW });
    assert.equal((await harness.resume()).outcomes[0]?.state, "parked-write");
    assert.equal(parkedIntent(database).generation, intent.generation);
    const parks = database.authority.timelineEvents.page({ runId: WRITE_FIXTURE_RUN_ID }).filter(event => event.payload.kind === "write-parked");
    assert.equal(parks.length, 2);
    const section = parkedSection(harness);
    assert.equal(section.native?.eventId, parks[1]?.eventId);
    assert.deepEqual(section.decision?.options.map(option => option.id), ["saved", "not-saved", "mark-as-failed"]);
  });

  it("retains the exact operator-cancelled save at shutdown without releasing it for logout or copy", async () => {
    const harness = await roundTrip();
    await harness.park();
    const { database } = harness;
    const run = cancelParkedSave(harness, WRITE_FIXTURE_RUN_ID);
    const intent = parkedIntent(database);
    assert.ok(intent.status === "parked");
    const facts = database.custody.readProfileResourceCustody();
    assert.doesNotThrow(() => assertShutdownResourcesClosed(facts, database.authority));
    assert.throws(() => assertShutdownResourcesClosed(facts), /profile-shutdown-custody-unproved/u);
    const stale = { ...facts, runs: [{ ...run, version: PositiveIntSchema.parse(run.version + 1) }] };
    assert.throws(() => assertShutdownResourcesClosed(stale, database.authority), /profile-shutdown-custody-unproved/u);
    const changed = { ...facts, writeIntents: [{ ...intent, generation: PositiveIntSchema.parse(intent.generation + 1) }] };
    assert.throws(() => assertShutdownResourcesClosed(changed, database.authority), /profile-shutdown-custody-unproved/u);
    assert.throws(() => assertLogoutResourcesClosed(facts), /credential-maintenance-custody-unproved/u);
    assert.throws(() => assertCredentialCopyResourcesClosed(facts), /credential-maintenance-custody-unproved/u);
    assert.deepEqual(parkedIntent(database), intent);
  });

  it("ends a read-back failure without reading or filing and retains the fenced write", async () => {
    const harness = await roundTrip(writeFixtureSaveDescriptor, undefined, writeFixtureSaveDescriptor);
    harness.world.verifyResults.push({ state: "unknown", reason: "Read unavailable", observedAt: WRITE_FIXTURE_NOW });
    await harness.park(false);
    const intent = parkedIntent(harness.database);
    const parked = harness.database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
    assert.ok(intent.status === "parked" && parked?.lifecycle.state === "parked-write");
    const target = { runId: WRITE_FIXTURE_RUN_ID, expectedVersion: parked.version, writeIntentId: intent.writeIntentId,
      intentGeneration: intent.generation };
    assert.notEqual(harness.kernel.execute(resolutionCommand("fail-read-back", { ...target, expectedVersion: parked.version + 1 }, {})).state, "applied");
    assert.equal(harness.kernel.execute(resolutionCommand("fail-read-back", target, {})).state, "applied");

    harness.world.events.length = 0;
    assert.deepEqual((await harness.resume()).outcomes, []);
    assert.deepEqual(harness.world.events, []);
    const ended = harness.database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
    assert.ok(ended?.lifecycle.state === "terminal" && ended.lifecycle.outcome === "failed" && ended.lifecycle.failureId !== undefined);
    const failure = harness.database.authority.failures.get(ended.lifecycle.failureId);
    assert.equal(failure?.code, "RUN_READ_BACK_FAILED");
    assert.equal(failure?.writeState, "unknown");
    assert.deepEqual(failure?.writeAuthorityReason, intent.authorityReason);
    const retained = parkedIntent(harness.database);
    assert.ok(retained.status === "parked" && retained.recheck === undefined);
    assert.equal(retained.currentAttemptId, intent.currentAttemptId);
    assert.equal(harness.database.authority.writeAttempts.listByIntent(intent.writeIntentId).length, 1);

    const custody = harness.database.custody.readProfileResourceCustody();
    assert.deepEqual(custody.failedReadBackWriteAttempts, [intent.currentAttemptId]);
    assert.doesNotThrow(() => assertShutdownResourcesClosed(custody));
    assert.throws(() => assertShutdownResourcesClosed({ ...custody, failedReadBackWriteAttempts: [] }), /profile-shutdown-custody-unproved/u);
    assert.throws(() => assertShutdownResourcesClosed({ ...custody, runs: [] }), /profile-shutdown-custody-unproved/u);
    assert.throws(() => assertCredentialCopyResourcesClosed(custody), /credential-maintenance-custody-unproved/u);
    assert.throws(() => assertLogoutResourcesClosed(custody), /credential-maintenance-custody-unproved/u);
    const deletion = harness.kernel.execute({ commandId: randomUUID(), requestedAt: WRITE_FIXTURE_NOW, requestedBy: "local-operator",
      source: "run-detail", family: "run", type: "delete", target: { runId: WRITE_FIXTURE_RUN_ID, expectedVersion: ended.version } });
    assert.ok(deletion.state === "rejected" && deletion.code === "RUN_DELETE_SAVE_UNRESOLVED");
    assert.ok(harness.database.authority.runs.get(WRITE_FIXTURE_RUN_ID));

    const next = randomUUID();
    harness.enqueue(next, 2);
    const outcome = (await harness.resume()).outcomes[0];
    assert.ok(outcome?.state === "failed" && outcome.runId === next);
    assert.deepEqual(harness.world.events, []);
    assert.deepEqual(parkedIntent(harness.database), retained);
  });

  it("refuses shutdown when a different terminal failure retains the parked write", async () => {
    const harness = await roundTrip(writeFixtureSaveDescriptor, undefined, writeFixtureSaveDescriptor);
    harness.world.verifyResults.push({ state: "unknown", reason: "Read unavailable", observedAt: WRITE_FIXTURE_NOW });
    await harness.park(false);
    const intent = parkedIntent(harness.database);
    const parked = harness.database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
    assert.ok(intent.status === "parked" && parked?.lifecycle.state === "parked-write");
    const command = resolutionCommand("fail-read-back", { runId: WRITE_FIXTURE_RUN_ID, expectedVersion: parked.version,
      writeIntentId: intent.writeIntentId, intentGeneration: intent.generation }, {});
    assert.equal(harness.kernel.execute(command).state, "applied");
    assert.deepEqual((await harness.resume()).outcomes, []);
    const ended = harness.database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
    assert.ok(ended?.lifecycle.state === "terminal" && ended.lifecycle.outcome === "failed" && ended.lifecycle.failureId !== undefined);
    const failureId = ended.lifecycle.failureId;
    const retained = parkedIntent(harness.database);
    assert.ok(retained.status === "parked" && retained.currentAttemptId === intent.currentAttemptId && retained.recheck === undefined);

    {
      using raw = new DatabaseSync(harness.profile.path);
      const guard = raw.prepare("SELECT sql FROM sqlite_schema WHERE name = 'run_failures_evidence'").get();
      assert.ok(typeof guard?.sql === "string");
      raw.exec("BEGIN; DROP TRIGGER run_failures_evidence");
      const code = "RUN_CRASH_WRITE_UNRESOLVED";
      assert.equal(raw.prepare("UPDATE run_failures SET code = ?, payload_json = json_set(payload_json, '$.code', ?) WHERE id = ?")
        .run(code, code, failureId).changes, 1);
      raw.exec(guard.sql);
      raw.exec("COMMIT");
      assert.equal(harness.database.authority.failures.get(failureId)?.code, code);
    }
    const custody = harness.database.custody.readProfileResourceCustody();
    assert.equal(custody.failedReadBackWriteAttempts, undefined);
    assert.throws(() => assertShutdownResourcesClosed(custody), /profile-shutdown-custody-unproved/u);
  });

  it("refuses Mark as failed on a parked write: the run stays parked and the intent UNKNOWN", async () => {
    const harness = await roundTrip();
    await harness.park();
    const intent = parkedIntent(harness.database);
    const parked = harness.database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
    assert.ok(parked);
    const result = harness.kernel.execute({ commandId: randomUUID(), requestedAt: harness.clock.now().toISOString(), requestedBy: "local-operator",
      source: "run-detail", family: "failure-resolution", type: "annotate-failure",
      target: { runId: WRITE_FIXTURE_RUN_ID, failureId: randomUUID(), expectedVersion: 1 }, payload: { action: "resolve" } });
    assert.equal(result.state, "rejected");
    assert.deepEqual(harness.database.authority.writeIntents.get(intent.writeIntentId), intent);
    assert.deepEqual(harness.database.authority.runs.get(WRITE_FIXTURE_RUN_ID), parked);
  });
});

it.each(["recheck-write", "resolve-write-absent"] as const)("closes after %s and confirms the original save after restart", async answer => {
  const harness = await roundTrip();
  await harness.park();
  const { database, clock, kernel, world } = harness;
  const intent = parkedIntent(database);
  const run = database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
  assert.ok(run?.lifecycle.state === "parked-write" && intent.status === "parked");
  const target = { runId: WRITE_FIXTURE_RUN_ID, expectedVersion: run.version, writeIntentId: intent.writeIntentId, intentGeneration: intent.generation };
  assert.equal(kernel.execute(resolutionCommand(answer, target, {})).state, "applied");
  const queued = database.authority.runs.get(target.runId);
  assert.ok(queued?.lifecycle.state === "queued");
  assert.equal(testRunService(database, clock).pause({ commandId: randomUUID(), runId: target.runId, expectedVersion: queued.version, origin: "shutdown" }).state, "applied");
  const facts = database.custody.readProfileResourceCustody();
  assert.doesNotThrow(() => assertShutdownResourcesClosed(facts));
  assert.throws(() => assertLogoutResourcesClosed(facts), /credential-maintenance-custody-unproved/u);
  assert.throws(() => assertCredentialCopyResourcesClosed(facts), /credential-maintenance-custody-unproved/u);

  const restarted = harness.restart();
  resumeSystemPausedRuns(restarted.database, testRunService(restarted.database, clock));
  assert.equal(restarted.database.authority.runs.get(target.runId)?.pause, undefined);
  world.events.length = 0;
  world.probeResults.push({ state: "present", proof: { transactionId: "T998877" } });
  assert.equal((await restarted.resume()).outcomes[0]?.state, "done");
  assert.deepEqual(world.events, ["probe"]);
  const saved = restarted.database.authority.writeIntents.get(intent.writeIntentId);
  assert.ok(saved?.status === "committed");
  assert.equal(saved.resolution?.writeAttemptId, intent.currentAttemptId);
  assert.equal(restarted.database.authority.writeAttempts.listByIntent(intent.writeIntentId).length, 1);
});

type Harness = Awaited<ReturnType<typeof roundTrip>>;

function answerAndPause({ database, clock, kernel }: Harness, runId: string, answer: "saved" | "check" | "failed" | "absent") {
  const run = database.authority.runs.get(runId);
  assert.ok(run?.lifecycle.state === "parked-write");
  const { writeIntentId, intentGeneration } = run.lifecycle;
  const type = answer === "failed" ? "fail-read-back" : answer === "absent" ? "resolve-write-absent" : "recheck-write";
  const command = { ...resolutionCommand(type, { runId, expectedVersion: run.version, writeIntentId, intentGeneration }, {}), requestedAt: clock.now().toISOString() };
  const request = answer === "check" ? { ...command, payload: { occurrenceKeyDigest: command.payload.occurrenceKeyDigest } } : command;
  assert.equal(kernel.execute(request).state, "applied");
  const queued = database.authority.runs.get(runId);
  assert.ok(queued?.lifecycle.state === "queued");
  assert.equal(testRunService(database, clock).pause({ commandId: randomUUID(), runId, expectedVersion: queued.version, origin: "shutdown" }).state, "applied");
  const intent = database.authority.writeIntents.get(writeIntentId);
  assert.ok(intent?.status === "parked" && intent.recheck?.commandId === command.commandId);
  return intent;
}

async function secondAnswer(answer: "saved" | "absent" | "check") {
  const harness = await roundTrip();
  const { database, clock, world } = harness;
  await harness.park();
  const first = answerAndPause(harness, WRITE_FIXTURE_RUN_ID, "absent");
  assert.doesNotThrow(() => assertShutdownResourcesClosed(database.custody.readProfileResourceCustody()));
  resumeSystemPausedRuns(database, testRunService(database, clock));
  world.probeResults.push({ state: "unknown", reason: "Read unavailable", observedAt: WRITE_FIXTURE_NOW });
  assert.equal((await harness.resume()).outcomes[0]?.state, "parked-write");
  clock.advanceWall(1000);
  const second = answerAndPause(harness, WRITE_FIXTURE_RUN_ID, answer);
  assert.equal(second.currentAttemptId, first.currentAttemptId);
  assert.notEqual(second.recheck?.commandId, first.recheck?.commandId);
  return { harness, first, second };
}

it.each(["saved", "check"] as const)("refuses an older Not saved answer restored over %s", async answer => {
  const { harness, first } = await secondAnswer(answer);
  const { database, clock, world } = harness;
  const events = [...world.events];
  {
    using raw = new DatabaseSync(harness.profile.path);
    editStoredProof(raw, undefined, "UPDATE write_intents SET payload_json=?, updated_at=? WHERE id=?", [JSON.stringify(first), first.updatedAt, first.writeIntentId]);
  }
  assert.deepEqual(parkedIntent(database), first);
  assert.throws(() => assertShutdownResourcesClosed(database.custody.readProfileResourceCustody()), /profile-shutdown-custody-unproved/u);
  const restarted = harness.restart();
  resumeSystemPausedRuns(restarted.database, testRunService(restarted.database, clock));
  assert.equal(restarted.database.authority.runs.get(WRITE_FIXTURE_RUN_ID)?.pause?.state, "paused");
  assert.deepEqual(world.events, events);
});

it("keeps Not saved paused across restart when only the later Saved transition remains", async () => {
  const { harness, first, second } = await secondAnswer("saved");
  const { database, clock, world } = harness;
  assert.ok(second.recheck);
  const { commandId } = second.recheck;
  const transitionId = lifecycleCommandId("write-recheck", commandId);
  const transition = database.authority.lifecycleJournal.findAuditByCommand(transitionId);
  assert.ok(transition && "kind" in transition && transition.kind === "run-lifecycle" && transition.request.operation === "transition");
  const paused = database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
  assert.equal(paused?.pause?.state, "paused");
  const attempts = database.authority.writeAttempts.listByIntent(first.writeIntentId);
  {
    using raw = new DatabaseSync(harness.profile.path);
    editStoredProof(raw, "command_audits_retained", "DELETE FROM command_audits WHERE command_id=?", [commandId]);
    editStoredProof(raw, undefined, "DELETE FROM commands WHERE id=?", [commandId]);
    editStoredProof(raw, undefined, "UPDATE write_intents SET payload_json=?, updated_at=? WHERE id=?", [JSON.stringify(first), first.updatedAt, first.writeIntentId]);
  }
  world.events.length = 0;
  assert.deepEqual(parkedIntent(database), first);
  assert.deepEqual(database.authority.lifecycleJournal.findAuditByCommand(transitionId), transition);
  assert.throws(() => assertShutdownResourcesClosed(database.custody.readProfileResourceCustody()), /profile-shutdown-custody-unproved/u);
  const restarted = harness.restart();
  const { authority } = restarted.database;
  resumeSystemPausedRuns(restarted.database, testRunService(restarted.database, clock));
  assert.equal(authority.runs.get(WRITE_FIXTURE_RUN_ID)?.pause?.state, "paused");
  assert.deepEqual((await restarted.resume()).outcomes, []);
  assert.deepEqual(world.events, []);
  assert.deepEqual(authority.runs.get(WRITE_FIXTURE_RUN_ID), paused);
  assert.deepEqual(parkedIntent(restarted.database), first);
  assert.deepEqual(authority.writeAttempts.listByIntent(first.writeIntentId), attempts);
  assert.deepEqual(authority.lifecycleJournal.findAuditByCommand(transitionId), transition);
  assert.equal(authority.commands.get(commandId), undefined);
  assert.equal(authority.commandAudits.findByCommand(commandId), undefined);
});

it.each(["saved", "absent"] as const)("resumes a later %s answer after an unclear Not saved read", async answer => {
  const { harness, second } = await secondAnswer(answer);
  const { database, clock, world } = harness;
  assert.doesNotThrow(() => assertShutdownResourcesClosed(database.custody.readProfileResourceCustody()));
  const restarted = harness.restart();
  resumeSystemPausedRuns(restarted.database, testRunService(restarted.database, clock));
  assert.equal(restarted.database.authority.runs.get(WRITE_FIXTURE_RUN_ID)?.pause, undefined);
  assert.deepEqual(parkedIntent(restarted.database), second);
  world.events.length = 0;
  world.probeResults.push({ state: "present", proof: { transactionId: "T998877" } });
  assert.equal((await restarted.resume()).outcomes[0]?.state, "done");
  assert.deepEqual(world.events, ["probe"]);
  const saved = parkedIntent(restarted.database);
  assert.ok(saved.status === "committed");
  assert.equal(saved.resolution?.writeAttemptId, second.currentAttemptId);
  assert.equal(restarted.database.authority.writeAttempts.listByIntent(second.writeIntentId).length, 1);
});

async function parkBatch() {
  const harness = await roundTrip();
  const { database, world } = harness;
  const sessionId = randomUUID();
  database.authority.runSessions.insert({ sessionId, workflow: writeFixtureDescriptor.id, origin: { kind: "start-plan", startPlanId: randomUUID(), actorId: "local-operator" },
    startedAt: WRITE_FIXTURE_NOW, createdAt: WRITE_FIXTURE_NOW, groupInQueue: true });
  await harness.park(true, sessionId);
  const first = database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
  assert.ok(first?.lifecycle.state === "parked-write");
  const runId = randomUUID();
  const next = RunRecordSchema.parse(writeFixtureQueuedRun({ runId, itemId: randomUUID() }));
  const { configFingerprint, configSnapshotId, contractFingerprint } = first.envelope;
  const eid = "10812346";
  const input = { ...next.input, raw: { eid }, parsed: { ...next.input.parsed, value: { eid } } };
  assert.equal(database.authority.runs.enqueue({ ...next, sessionId, input, envelope: { ...next.envelope,
    traceId: "wf-090000-3333", configFingerprint, configSnapshotId, contractFingerprint } }).state, "inserted");
  world.subjectEid = eid;
  const absent = absentProbeEvidence(WRITE_FIXTURE_NOW);
  world.probeResults.push({ ...absent, evidence: { ...absent.evidence, idempotencyKeyDigest: deriveIdempotencyKeyDigest("ucpath", `${eid}|fixture-termination`) } });
  assert.equal((await harness.resume()).outcomes[0]?.state, "parked-write");
  return { harness, runId };
}

it.each(["saved", "failed"] as const)("refuses a batch member borrowing the attempt of a %s answer", async answer => {
  const { harness, runId } = await parkBatch();
  const first = answerAndPause(harness, WRITE_FIXTURE_RUN_ID, answer);
  assert.doesNotThrow(() => assertShutdownResourcesClosed(harness.database.custody.readProfileResourceCustody()));
  const other = answerAndPause(harness, runId, "check");
  assert.notEqual(first.currentAttemptId, other.currentAttemptId);
  const { database, clock, world } = harness;
  const events = [...world.events];
  {
    using raw = new DatabaseSync(harness.profile.path);
    editStoredProof(raw, undefined, "UPDATE write_intents SET payload_json=json_set(payload_json,'$.currentAttemptId',?) WHERE id=?", [first.currentAttemptId, other.writeIntentId]);
  }
  const facts = database.custody.readProfileResourceCustody();
  assert.throws(() => assertShutdownResourcesClosed(facts), /profile-shutdown-custody-unproved/u);
  assert.equal(facts.recordedEndingWriteAttempts, undefined);
  resumeSystemPausedRuns(database, testRunService(database, clock));
  for (const id of [WRITE_FIXTURE_RUN_ID, runId]) assert.equal(database.authority.runs.get(id)?.pause?.state, "paused");
  assert.deepEqual(world.events, events);
});

it.each(["is missing", "reads as already applied"])("blocks an older answer when the later Saved audit %s", async fault => {
  const { harness, first, second } = await secondAnswer("saved");
  assert.ok(second.recheck);
  {
    using raw = new DatabaseSync(harness.profile.path);
    editStoredProof(raw, undefined, "UPDATE write_intents SET payload_json=?, updated_at=? WHERE id=?", [JSON.stringify(first), first.updatedAt, first.writeIntentId]);
    if (fault === "is missing") {
      editStoredProof(raw, "command_audits_retained", "DELETE FROM command_audits WHERE command_id=?", [second.recheck.commandId]);
    } else {
      editStoredProof(raw, "command_audits_immutable",
        "UPDATE command_audits SET payload_json=json_remove(json_set(payload_json,'$.result.state','already-applied'),'$.writeResolution') WHERE command_id=?", [second.recheck.commandId]);
    }
  }
  const { database, clock } = harness;
  assert.throws(() => assertShutdownResourcesClosed(database.custody.readProfileResourceCustody()), /profile-shutdown-custody-unproved/u);
  resumeSystemPausedRuns(database, testRunService(database, clock));
  assert.equal(database.authority.runs.get(WRITE_FIXTURE_RUN_ID)?.pause?.state, "paused");
});

async function pauseAfterLaterRefusal() {
  const harness = await roundTrip();
  const { database, clock, kernel } = harness;
  await harness.park();
  const runId = WRITE_FIXTURE_RUN_ID;
  const run = database.authority.runs.get(runId);
  assert.ok(run?.lifecycle.state === "parked-write");
  const { writeIntentId, intentGeneration } = run.lifecycle;
  const target = { runId, writeIntentId, intentGeneration, expectedVersion: run.version };
  assert.equal(kernel.execute(resolutionCommand("fail-read-back", target, {})).state, "applied");
  const queued = database.authority.runs.get(runId);
  assert.ok(queued?.lifecycle.state === "queued");
  assert.equal(kernel.execute(resolutionCommand("recheck-write", target, {})).state, "conflict");
  const later = resolutionCommand("recheck-write", { ...target, expectedVersion: queued.version }, {});
  assert.equal(kernel.execute(later).state, "rejected");
  assert.equal(testRunService(database, clock).pause({ commandId: randomUUID(), runId, expectedVersion: queued.version, origin: "shutdown" }).state, "applied");
  return { harness, later, runId };
}

it("resumes Mark as failed when the later refusal audit is intact", async () => {
  const { harness: { database, clock }, runId } = await pauseAfterLaterRefusal();
  assert.doesNotThrow(() => assertShutdownResourcesClosed(database.custody.readProfileResourceCustody()));
  resumeSystemPausedRuns(database, testRunService(database, clock));
  assert.equal(database.authority.runs.get(runId)?.pause?.state, undefined);
});

it("keeps Mark as failed paused when the later refusal audit is damaged", async () => {
  const { harness, later, runId } = await pauseAfterLaterRefusal();
  const { database, clock } = harness;
  {
    using raw = new DatabaseSync(harness.profile.path);
    editStoredProof(raw, "command_audits_immutable",
      "UPDATE command_audits SET payload_json=json_set(payload_json,'$.result.message','Changed refusal') WHERE command_id=?", [later.commandId]);
  }
  assert.throws(() => assertShutdownResourcesClosed(database.custody.readProfileResourceCustody()), /profile-shutdown-custody-unproved/u);
  resumeSystemPausedRuns(database, testRunService(database, clock));
  assert.equal(database.authority.runs.get(runId)?.pause?.state, "paused");
});

it("keeps an answered run paused when an automatically retryable save borrows its attempt", async () => {
  const { harness, runId } = await parkBatch();
  const { database, clock } = harness;
  const first = answerAndPause(harness, WRITE_FIXTURE_RUN_ID, "failed");
  const [other] = database.authority.writeIntents.listByRun(runId);
  assert.ok(other?.status === "parked");
  const { writeIntentId, generation, updatedAt } = other;
  const evidence = { ...absentProbeEvidence(updatedAt).evidence, idempotencyKeyDigest: other.idempotencyKeyDigest };
  const next = { ...evidence, evidenceRef: `observation:${randomUUID()}` };
  const settlement = { state: "safe-to-retry", writeIntentId, generation, decidedAt: updatedAt, evidence: [evidence, next] };
  {
    using raw = new DatabaseSync(harness.profile.path);
    editStoredProof(raw, undefined, `UPDATE write_intents SET status='retryable',
      payload_json=json_set(json_remove(payload_json,'$.parkedCode','$.message','$.authorityReason'),
        '$.status','retryable','$.currentAttemptId',?,'$.settlement',json(?),'$.resolvedAt',?) WHERE id=?`,
    [first.currentAttemptId, JSON.stringify(settlement), updatedAt, writeIntentId]);
  }
  const answered = database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
  assert.ok(answered);
  assert.equal(holdsWriteAnswer(database.authority, answered), true);
  const facts = database.custody.readProfileResourceCustody();
  assert.equal(facts.recordedEndingWriteAttempts, undefined);
  assert.throws(() => assertShutdownResourcesClosed(facts), /profile-shutdown-custody-unproved/u);
  resumeSystemPausedRuns(database, testRunService(database, clock));
  assert.equal(database.authority.runs.get(WRITE_FIXTURE_RUN_ID)?.pause?.state, "paused");
});
