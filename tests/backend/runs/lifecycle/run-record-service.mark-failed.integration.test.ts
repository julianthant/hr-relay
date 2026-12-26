import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "vitest";
import { assertCredentialCopyResourcesClosed, assertLogoutResourcesClosed, assertShutdownResourcesClosed } from "../../../../src/backend/storage/maintenance/profile-custody.js";
import { CommandResultSchema, WorkerBrowserCommandRequestSchema } from "../../../../src/rules/commands/commands.js";
import { RunRecordSchema } from "../../../../src/models/run/record.js";
import { WORKER_REQUEST_DEADLINE_MS } from "../../../../src/models/run/worker-control.js";
import { lifecycleCommandId } from "../../../../src/rules/identity/identifiers.js";
import { authenticateDescendantHome } from "../../../../src/backend/storage/sqlite/delegation-authority.js";
import { unreadableWriteRun } from "../../../../src/backend/storage/sqlite/unreadable-write-run.js";
import { createApplicationLifecycle } from "../../../../src/backend/runs/lifecycle/application-lifecycle.js";
import { resumeSystemPausedRuns } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { operatorAuthority } from "../../../../src/backend/app/composition/dashboard/operator-projection.js";
import { sqliteRunReader } from "../../../support/helpers/canonical-run-reader.js";
import { boundProfileCredentials } from "../../../support/helpers/admission-fixture.js";
import { AuthorityDatabase } from "../../../support/helpers/synthetic-storage-admission.js";
import { testRunService, testWorkerPorts } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { WRITE_FIXTURE_NODE_ID, WRITE_FIXTURE_NOW, WRITE_FIXTURE_RUN_ID, WRITE_FIXTURE_WORKER_ID } from "../../../support/fixtures/write-sequencer-contracts.js";
import {
  unprovableWriteFixture, writeFixtureQueuedRun, writeFixtureDescriptor, writeFixtureDescriptorAfterUnrelatedEdit, writeFixtureSaveDescriptor,
  writeFixtureSaveDescriptorAfterUnrelatedEdit,
} from "../../../support/fixtures/write-sequencer-descriptors.js";
import { editStoredProof, shiftAuditedVersion, editOpenStore } from "../../../support/helpers/backend/stored-proof-edit.js";
import { assertDamagedBatch, assertStopRefused, parkedSection, queueFor } from "../../../support/helpers/backend/parked-write-section.js";
import { lifecycleModel } from "../../../support/helpers/backend/lifecycle-model.js";
import { recoverInterruptedTestRun } from "../../../support/helpers/backend/run-record-service-world.js";
import { createParkedWriteRoundTripTestWorld } from "../../../support/helpers/backend/parked-write-round-trip-world.js";

const { cleanup, roundTrip, parkedIntent, resolutionCommand } = createParkedWriteRoundTripTestWorld();
type Harness = Awaited<ReturnType<typeof roundTrip>>;

afterEach(cleanup);

function waitingSave({ database }: Harness) {
  const intent = parkedIntent(database);
  const run = database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
  assert.ok(intent.status === "parked" && run?.lifecycle.state === "parked-write");
  return { intent, run, target: { runId: WRITE_FIXTURE_RUN_ID, expectedVersion: run.version, writeIntentId: intent.writeIntentId,
    intentGeneration: intent.generation } };
}

async function lostSave(sessionId?: string) {
  const harness = await roundTrip();
  if (sessionId !== undefined) harness.database.authority.runSessions.insert({ sessionId, workflow: writeFixtureDescriptor.id,
    origin: { kind: "start-plan", startPlanId: randomUUID(), actorId: "local-operator" }, startedAt: WRITE_FIXTURE_NOW, createdAt: WRITE_FIXTURE_NOW, groupInQueue: true });
  await harness.park(true, sessionId);
  return { harness, events: [...harness.world.events], ...waitingSave(harness) };
}

function assertEndedUnresolved({ database, world }: Pick<Harness, "database" | "world">, before: ReturnType<typeof waitingSave>["intent"], events: readonly string[]) {
  const ended = database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
  assert.ok(ended?.lifecycle.state === "terminal" && ended.lifecycle.outcome === "failed" && ended.lifecycle.failureId !== undefined,
    JSON.stringify(ended?.lifecycle));
  const failure = database.authority.failures.get(ended.lifecycle.failureId);
  assert.equal(failure?.writeState, "unknown");
  assert.deepEqual(failure.writeAuthorityReason, before.authorityReason);
  const kept = parkedIntent(database);
  assert.ok(kept.status === "parked" && kept.recheck === undefined);
  assert.equal(kept.currentAttemptId, before.currentAttemptId);
  assert.equal(kept.generation, before.generation);
  assert.equal(database.authority.writeAttempts.listByIntent(before.writeIntentId).length, 1);
  assert.deepEqual(world.events, events);
  return ended;
}

function startedCheck({ harness, intent, run: { envelope, version } }: Awaited<ReturnType<typeof lostSave>>) {
  const check = WorkerBrowserCommandRequestSchema.parse({ commandId: randomUUID(), requestedAt: harness.clock.now().toISOString(),
    requestedBy: "local-operator", source: "run-detail", family: "worker-browser", type: "check-parked-write", target: {
      workerId: WRITE_FIXTURE_WORKER_ID, lifetimeId: randomUUID(), expectedVersion: 1, installationId: randomUUID(), profileId: randomUUID(),
      workflowId: envelope.workflow, itemId: envelope.itemId, runId: envelope.runId, runVersion: version, runAttempt: envelope.attempt,
      traceId: envelope.traceId, nodeId: WRITE_FIXTURE_NODE_ID, writeIntentId: intent.writeIntentId, intentVersion: intent.version,
      intentGeneration: intent.generation, writeAttemptId: intent.currentAttemptId, bindingProofDigest: intent.bindingProofDigest,
      occurrenceKeyDigest: intent.idempotencyKeyDigest } });
  harness.database.authority.commands.insert(check);
  return check;
}

const CONTRACTS = [
  ["a save with a receipt", () => ({ descriptor: writeFixtureDescriptor })],
  ["a save Relay reads back", () => ({ descriptor: writeFixtureSaveDescriptor })],
  ["a save whose absence cannot be proved", unprovableWriteFixture],
  ["a workflow that a Relay update changed", () => ({ descriptor: writeFixtureDescriptor, current: writeFixtureDescriptorAfterUnrelatedEdit })],
] as const;

describe("Mark as failed on a waiting save", () => {
  it.each(CONTRACTS)("ends the run at once and saves nothing for %s", async (_name, contract) => {
    const { descriptor, commit, current } = { commit: undefined, current: undefined, ...contract() };
    const harness = await roundTrip(current ?? descriptor, undefined, descriptor, commit);
    harness.world.afterCommitClickBeforeTaskSettlement = async () => { throw new Error("Save response lost"); };
    await harness.park(false);
    const { intent, target } = waitingSave(harness);
    const events = [...harness.world.events];

    const result = harness.kernel.execute(resolutionCommand("fail-read-back", target, {}));

    assert.equal(result.state, "applied", JSON.stringify(result));
    assert.deepEqual((await harness.resume()).outcomes, []);
    assertEndedUnresolved(harness, intent, events);
    const next = randomUUID();
    harness.enqueue(next, 2);
    const later = (await harness.resume()).outcomes[0];
    assert.ok(later?.state === "failed" && later.runId === next);
    assert.deepEqual(harness.world.events, events);
  });

  it("ends a failed read-back after a Relay update changed the workflow", async () => {
    const harness = await roundTrip(writeFixtureSaveDescriptorAfterUnrelatedEdit, undefined, writeFixtureSaveDescriptor);
    harness.world.verifyResults.push({ state: "unknown", reason: "Read unavailable", observedAt: WRITE_FIXTURE_NOW });
    await harness.park(false);
    const { intent, target } = waitingSave(harness);
    const events = [...harness.world.events];
    assert.equal(harness.kernel.execute(resolutionCommand("fail-read-back", target, {})).state, "applied");
    await harness.resume();
    assertEndedUnresolved(harness, intent, events);
  });

  it("reports the save as unresolved after the run ended, as Delete refuses it", async () => {
    const { harness, intent, target, events } = await lostSave();
    const { database, clock, kernel } = harness;
    const authority = operatorAuthority({ database, reader: sqliteRunReader(database, clock), descriptors: { resolve: () => writeFixtureDescriptor } });
    assert.equal(kernel.execute(resolutionCommand("fail-read-back", target, {})).state, "applied");
    await harness.resume();
    const ended = assertEndedUnresolved(harness, intent, events);
    assert.equal(authority.writeUnresolved?.(WRITE_FIXTURE_RUN_ID), true);
    const later = randomUUID();
    harness.enqueue(later, 2);
    assert.equal(authority.writeUnresolved?.(later), false);
    const refused = kernel.execute({ commandId: randomUUID(), requestedAt: WRITE_FIXTURE_NOW, requestedBy: "local-operator", source: "dashboard",
      family: "run", type: "delete", target: { runId: WRITE_FIXTURE_RUN_ID, expectedVersion: ended.version } });
    assert.ok(refused.state === "rejected" && refused.code === "RUN_DELETE_SAVE_UNRESOLVED", JSON.stringify(refused));
  });

  it("offers Mark as failed last and names what the operator must finish", async () => {
    const { harness } = await lostSave();
    const { decision, actions } = parkedSection(harness);
    assert.ok(decision);
    assert.deepEqual(decision.options.map(option => option.id), ["saved", "not-saved", "mark-as-failed"]);
    const option = decision.options.at(-1);
    assert.equal(option?.label, "Mark as failed");
    assert.equal(option.recommended, undefined);
    assert.equal(option.confirm?.body,
      "Ends the run as failed. Relay cannot save this record again, so finish it in the target system.");
    const action = actions.find(({ key }) => key === "fail-read-back");
    assert.deepEqual(action?.placement, ["review"]);
  });

  it("accepts only the exact save the operator saw and only from the operator", async () => {
    const { harness, intent, run, target, events } = await lostSave();
    const command = resolutionCommand("fail-read-back", target, {});
    const refused = [
      { ...command, commandId: randomUUID(), target: { ...command.target, expectedVersion: run.version + 1 } },
      { ...command, commandId: randomUUID(), target: { ...command.target, intentGeneration: intent.generation + 1 } },
      { ...command, commandId: randomUUID(), target: { ...command.target, writeAttemptId: randomUUID() } },
      { ...command, commandId: randomUUID(), source: "assistant" },
    ];
    for (const request of refused) assert.notEqual(harness.kernel.execute(request).state, "applied", JSON.stringify(request));
    assert.deepEqual(harness.database.authority.runs.get(WRITE_FIXTURE_RUN_ID), run);
    assert.deepEqual(parkedIntent(harness.database), intent);
    assert.equal(harness.kernel.execute(command).state, "applied");
    assert.notEqual(harness.kernel.execute({ ...command, commandId: randomUUID() }).state, "applied");
    assert.equal(harness.kernel.execute(command).state, "already-applied");
    await harness.resume();
    assert.equal(harness.kernel.execute(command).state, "already-applied");
    assertEndedUnresolved(harness, intent, events);
  });

  it.each(["recheck-write", "resolve-write-absent"] as const)("keeps whichever of Mark as failed and %s was recorded first", async answer => {
    const first = await lostSave();
    const late = resolutionCommand("fail-read-back", first.target, {});
    assert.equal(first.harness.kernel.execute(resolutionCommand(answer, first.target, {})).state, "applied");
    const queued = first.harness.database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
    const lost = first.harness.kernel.execute(late);
    assert.ok(lost.state === "conflict" || lost.state === "rejected", JSON.stringify(lost));
    assert.deepEqual(first.harness.database.authority.runs.get(WRITE_FIXTURE_RUN_ID), queued);

    const second = await lostSave();
    const lateAnswer = resolutionCommand(answer, second.target, {});
    assert.equal(second.harness.kernel.execute(resolutionCommand("fail-read-back", second.target, {})).state, "applied");
    const refusal = second.harness.kernel.execute(lateAnswer);
    assert.ok(refusal.state === "conflict" || refusal.state === "rejected", JSON.stringify(refusal));
    await second.harness.resume();
    assertEndedUnresolved(second.harness, second.intent, second.events);
  });

  it("waits for a running check before it ends the run", async () => {
    const save = await lostSave();
    const { harness, run, target } = save;
    const { authority } = harness.database;
    const check = startedCheck(save);
    const early = harness.kernel.execute(resolutionCommand("fail-read-back", target, {}));
    assert.ok(early.state === "rejected");
    assert.match(early.message, /check is still running/u);
    assert.deepEqual(authority.runs.get(WRITE_FIXTURE_RUN_ID), run);

    authority.commandAudits.insert({ auditId: randomUUID(), request: check, completedAt: check.requestedAt, versionChanges: [], affectedDependencyIds: [],
      result: CommandResultSchema.parse({ state: "rejected", commandId: check.commandId, code: "invalid-state", message: "Synthetic check ended" }) });
    assert.equal(harness.kernel.execute(resolutionCommand("fail-read-back", target, {})).state, "applied");
  });

  it("stops waiting for a check that a crash left open once its time is over", async () => {
    const save = await lostSave();
    const { harness, intent, target, events } = save;
    startedCheck(save);
    harness.clock.advanceWall(WORKER_REQUEST_DEADLINE_MS - 1);
    assert.equal(harness.kernel.execute(resolutionCommand("fail-read-back", target, {})).state, "rejected");
    harness.clock.advanceWall(1);
    assert.equal(harness.kernel.execute(resolutionCommand("fail-read-back", target, {})).state, "applied");
    await harness.resume();
    assertEndedUnresolved(harness, intent, events);
  });

  it("lets Relay close while the save waits and after its exact ending, but not before the queued run is paused", async () => {
    const { harness, intent, target, events } = await lostSave();
    const { custody } = harness.database;
    assert.doesNotThrow(() => assertShutdownResourcesClosed(custody.readProfileResourceCustody()));
    assert.equal(harness.kernel.execute(resolutionCommand("fail-read-back", target, {})).state, "applied");
    assert.throws(() => assertShutdownResourcesClosed(custody.readProfileResourceCustody()), /profile-shutdown-custody-unproved/u);
    await harness.resume();
    const ended = assertEndedUnresolved(harness, intent, events);
    const proof = custody.readProfileResourceCustody();
    assert.doesNotThrow(() => assertShutdownResourcesClosed(proof));
    assert.throws(() => assertShutdownResourcesClosed({ ...proof, runs: [] }), /profile-shutdown-custody-unproved/u);

    assert.ok(ended.lifecycle.state === "terminal" && ended.lifecycle.outcome === "failed" && ended.lifecycle.failureId !== undefined);
    using raw = new DatabaseSync(harness.profile.path);
    const guard = raw.prepare("SELECT sql FROM sqlite_schema WHERE name = 'run_failures_evidence'").get();
    assert.ok(typeof guard?.sql === "string");
    raw.exec("BEGIN; DROP TRIGGER run_failures_evidence");
    const code = "RUN_CRASH_WRITE_UNRESOLVED";
    assert.equal(raw.prepare("UPDATE run_failures SET code = ?, payload_json = json_set(payload_json, '$.code', ?) WHERE id = ?")
      .run(code, code, ended.lifecycle.failureId).changes, 1);
    raw.exec(guard.sql);
    raw.exec("COMMIT");
    assert.throws(() => assertShutdownResourcesClosed(custody.readProfileResourceCustody()), /profile-shutdown-custody-unproved/u);
  });
});

async function recordedEnding(sessionId?: string) {
  const save = await lostSave(sessionId);
  const lateAnswer = resolutionCommand("recheck-write", save.target, {});
  assert.equal(save.harness.kernel.execute(resolutionCommand("fail-read-back", save.target, {})).state, "applied");
  return { ...save, lateAnswer };
}

function queuedRun(database: Harness["database"]) {
  const run = database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
  assert.ok(run?.lifecycle.state === "queued", JSON.stringify(run?.lifecycle));
  return run;
}

function runCommand({ clock, database, kernel }: Harness, type: "cancel" | "pause" | "resume") {
  return kernel.execute({ commandId: randomUUID(), requestedAt: clock.now().toISOString(), requestedBy: "local-operator", source: "dashboard",
    family: "run", type, target: { runId: WRITE_FIXTURE_RUN_ID, expectedVersion: queuedRun(database).version } });
}

function pauseForClose({ clock, database }: Harness) {
  assert.equal(testRunService(database, clock).pause({ commandId: randomUUID(), runId: WRITE_FIXTURE_RUN_ID,
    expectedVersion: queuedRun(database).version, origin: "shutdown" }).state, "applied");
}

function closeForShutdown({ database }: Pick<Harness, "database">) {
  assertShutdownResourcesClosed(database.custody.readProfileResourceCustody());
}

function editStore({ profile }: Harness, edit: (raw: DatabaseSync) => void) {
  using raw = new DatabaseSync(profile.path);
  edit(raw);
}
const damageOpenAudit = (harness: Harness, commandId: string) => editOpenStore(DatabaseSync, harness, raw => shiftAuditedVersion(raw, commandId, -1));
const brokenLink = (missing: boolean) => (harness: Harness) => editOpenStore(DatabaseSync, harness, raw => {
  const value = missing ? "json_remove(payload_json,'$.recheck')" : "json_set(payload_json,'$.recheck.commandId',?)";
  const id = parkedIntent(harness.database).writeIntentId;
  editStoredProof(raw, undefined, `UPDATE write_intents SET payload_json=${value} WHERE id=?`, missing ? [id] : [randomUUID(), id]);
});
const LINK_DAMAGE = [["missing link", brokenLink(true)], ["misdirected link", brokenLink(false)]] as const;
const BROKEN_PROOFS = [
  ["a command audit that names another version", (harness: Harness, commandId: string) => {
    editStore(harness, raw => { shiftAuditedVersion(raw, commandId, -1); });
  }],
  ["no record of the queued run", (harness: Harness, commandId: string) => {
    editStore(harness, raw => {
      editStoredProof(raw, "command_audits_retained", "DELETE FROM command_audits WHERE command_id=?",
        [String(lifecycleCommandId("write-recheck", commandId))]);
    });
  }],
  ["a save that differs from the audited one", (harness: Harness) => {
    editStore(harness, raw => {
      editStoredProof(raw, undefined, "UPDATE write_intents SET payload_json=json_set(payload_json,'$.message','Synthetic edit') WHERE id=?",
        [parkedIntent(harness.database).writeIntentId]);
    });
  }],
] as const;

async function reopenDamaged(damage: (harness: Harness, commandId: string) => void) {
  const { harness, events } = await recordedEnding();
  pauseForClose(harness);
  const answer = parkedIntent(harness.database);
  assert.ok(answer.status === "parked" && answer.recheck !== undefined);
  damage(harness, answer.recheck.commandId);
  const { clock, database, profile } = harness;
  database.close();
  let refusal: unknown;
  try {
    AuthorityDatabase.open({ path: profile.path, busyTimeoutMs: 250, migrationOwner: "unit-test" }, { clock, credentials: boundProfileCredentials(profile.admission) }).close();
  } catch (error) {
    refusal = error;
  }
  assert.ok(refusal instanceof Error, "the damaged store must stay closed");
  assert.deepEqual(harness.world.events, events);
  return refusal;
}

async function damagedEnding(paused = false, damage: (harness: Harness, commandId: string) => void = BROKEN_PROOFS[0][1], sessionId?: string) {
  const { harness, events } = await recordedEnding(sessionId);
  if (paused) assert.equal(runCommand(harness, "pause").state, "applied");
  const { database } = harness;
  const run = queuedRun(database);
  const intent = parkedIntent(database);
  assert.ok(intent.status === "parked" && intent.recheck !== undefined);
  damage(harness, intent.recheck.commandId);
  const damaged = damage === BROKEN_PROOFS[2][1] || LINK_DAMAGE.some(([, edit]) => edit === damage) ? parkedIntent(database) : intent;
  const attempts = database.authority.writeAttempts.listByIntent(intent.writeIntentId);
  const unchanged = () => {
    assert.deepEqual(queuedRun(database), run);
    assert.deepEqual(parkedIntent(database), damaged);
    assert.deepEqual(database.authority.writeAttempts.listByIntent(intent.writeIntentId), attempts);
    assert.deepEqual(database.authority.failures.listByRun(WRITE_FIXTURE_RUN_ID), []);
    assert.deepEqual(harness.world.events, events);
  };
  return { harness, run, unchanged };
}

describe("claiming past a damaged Mark as failed record", () => {
  function claimNext({ harness, run, unchanged }: Awaited<ReturnType<typeof damagedEnding>>, sessionId?: string) {
    const { database, clock, profile } = harness;
    const runId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    const next = RunRecordSchema.parse(writeFixtureQueuedRun({ runId, itemId: randomUUID() }));
    const { workflow, configFingerprint, configSnapshotId, contractFingerprint } = run.envelope;
    const eid = "10812346";
    const input = { ...next.input, raw: { eid }, parsed: { ...next.input.parsed, value: { eid } } };
    assert.equal(database.authority.runs.enqueue({ ...next, ...(sessionId === undefined ? {} : { sessionId }), input, envelope: { ...next.envelope,
      traceId: "wf-090000-3333", configFingerprint, configSnapshotId, contractFingerprint } }).state, "inserted");
    if (sessionId !== undefined) assertDamagedBatch(harness, sessionId, runId);
    const worker = testWorkerPorts(database, clock, { path: profile.path, descriptor: writeFixtureDescriptor, poolIndex: 1 });
    const result = worker.claimNext({ commandId: randomUUID(), workflow, workerId: WRITE_FIXTURE_WORKER_ID });
    assert.ok(result.state === "applied" && "run" in result);
    assert.equal(result.run.envelope.runId, runId);
    unchanged();
    recoverInterruptedTestRun(database, clock, runId, profile.lifetime);
  }
  it("claims the next person in the same workflow and leaves the earlier save unresolved", async () => claimNext(await damagedEnding()));
  it.each([["open audit", damageOpenAudit], ...LINK_DAMAGE] as const)("claims the next batch member after %s", async (_name, damage) => {
    const sessionId = randomUUID();
    claimNext(await damagedEnding(false, damage, sessionId), sessionId);
  });

  async function assertIdle({ harness, run, unchanged }: Awaited<ReturnType<typeof damagedEnding>>) {
    const { database } = harness;
    assert.equal(database.withAuthorityReadSnapshot(() => authenticateDescendantHome(database.authority, run, run.envelope.workflow)), false,
      "the damaged run must not ask for a worker");
    const report = await harness.resume();
    assert.equal(report.stopped, "idle");
    assert.deepEqual(report.outcomes, []);
    unchanged();
    const facts = database.custody.readProfileResourceCustody();
    assert.deepEqual(facts.unreadableWriteRunIds, [WRITE_FIXTURE_RUN_ID]);
    assert.equal(facts.recordedEndingWriteAttempts, undefined);
    assert.throws(() => assertShutdownResourcesClosed(facts), /profile-shutdown-custody-unproved/u);
    assert.throws(() => assertLogoutResourcesClosed(facts), /credential-maintenance-custody-unproved/u);
  }

  it("returns idle with only the damaged run and still refuses close and sign-out", async () => assertIdle(await damagedEnding()));

  it.each([[BROKEN_PROOFS[0][0], damageOpenAudit], BROKEN_PROOFS[1], BROKEN_PROOFS[2], ...LINK_DAMAGE] as const)(
    "shows the wait, stays idle and refuses close and sign-out with %s", async (_name, damage) => {
    const { harness, run, unchanged } = await damagedEnding(false, damage);
    const projection = queueFor(harness);
    const day = projection.buildDashboardDayWire(harness.clock.todayLocal());
    assert.equal(day.queueSurfaces[0]?.status, "blocked");
    assert.equal(day.queueSurfaces[0]?.cardLine, "Mark as failed record is damaged");
    assert.deepEqual(day.queueSurfaces[0]?.actions.map(action => action.key), ["rename"]);
    assert.deepEqual(day.statusCounts, [{ status: "blocked", count: 1 }]);
    const cancel = runCommand(harness, "cancel");
    assert.ok(cancel.state === "rejected");
    assert.equal(cancel.message, "Relay cannot stop this run while its save is unresolved.");
    await assertStopRefused(harness, projection, run.version, cancel.message);
    const { writeIntentId, generation: intentGeneration } = parkedIntent(harness.database);
    const target = { runId: WRITE_FIXTURE_RUN_ID, expectedVersion: run.version, writeIntentId, intentGeneration };
    for (const answer of ["recheck-write", "resolve-write-absent", "fail-read-back"] as const) {
      assert.equal(harness.kernel.execute(resolutionCommand(answer, target, {})).state, "rejected");
    }
    await assertIdle({ harness, run, unchanged });
  });

  it("keeps the worker running without repeating a save for the same person", async () => {
    const { harness, unchanged } = await damagedEnding();
    const later = "ffffffff-ffff-4fff-8fff-ffffffffffff";
    harness.enqueue(later, 2);
    const report = await harness.resume();
    assert.equal(report.stopped, "idle");
    assert.deepEqual(report.outcomes.map(outcome => [outcome.runId, outcome.state]), [[later, "failed"]]);
    unchanged();
  });

  it("refuses Resume and identifies the damaged run", async () => {
    const { harness, unchanged } = await damagedEnding(true);
    const result = runCommand(harness, "resume");
    assert.ok(result.state === "rejected");
    assert.equal(result.message, `Could not resume the run: the Mark as failed record for run ${WRITE_FIXTURE_RUN_ID} is damaged.`);
    assert.throws(() => harness.database.authority.runs.listPage({ offset: 0, limit: 1 }), /run-search-index-rebuild-required/u);
    unchanged();
  });
});

describe("a damaged Mark as failed audit", () => {
  it("refuses to reopen the store when a paused run has a damaged Mark as failed audit", async () => {
    const error = await reopenDamaged(BROKEN_PROOFS[0][1]);

    assert.ok(error.message.endsWith(`: the Mark as failed record for run ${WRITE_FIXTURE_RUN_ID} is damaged`), error.message);
    const held = new Error("held", { cause: new AggregateError([error, new Error("no backup")], "repair", { cause: new Error("no backup") }) });
    assert.equal(unreadableWriteRun(held), WRITE_FIXTURE_RUN_ID);
  });

  it("names no run when the damaged audit points at another run", async () => {
    const error = await reopenDamaged((harness, commandId) => {
      editStore(harness, raw => {
        editStoredProof(raw, "command_audits_immutable",
          "UPDATE command_audits SET payload_json=json_set(payload_json,'$.request.target.runId',?) WHERE command_id=?", [randomUUID(), commandId]);
      });
    });

    assert.match(error.message, /command_audits failed native record validation: parked-write-recheck-binding-mismatch$/u);
    assert.equal(unreadableWriteRun(error), undefined);
  });

  it("names an unreadable ending and refuses closure without authenticating the save", async () => {
    const { harness, intent, events } = await recordedEnding();
    const answer = parkedIntent(harness.database);
    assert.ok(answer.status === "parked" && answer.recheck !== undefined);
    await harness.resume();
    assertEndedUnresolved(harness, intent, events);
    assert.doesNotThrow(() => closeForShutdown(harness));
    BROKEN_PROOFS[0][1](harness, answer.recheck.commandId);

    const facts = harness.database.custody.readProfileResourceCustody();

    assert.deepEqual(facts.unreadableWriteRunIds, [WRITE_FIXTURE_RUN_ID]);
    const lifecycle = createApplicationLifecycle({ database: harness.database, model: lifecycleModel(harness.database), requestQuit() {}, onFailure: error => { throw error; } });
    assert.deepEqual(await lifecycle.quitCheck(), { unreadableWriteRunId: WRITE_FIXTURE_RUN_ID });
    lifecycle.dispose();
    assert.equal(facts.failedReadBackWriteAttempts, undefined);
    assert.throws(() => assertShutdownResourcesClosed(facts), /profile-shutdown-custody-unproved/u);
    assert.throws(() => assertLogoutResourcesClosed(facts), /credential-maintenance-custody-unproved/u);
    assert.deepEqual(harness.world.events, events);
  });
});

describe("closing Relay between Mark as failed and the end of the run", () => {
  it("accepts only the recorded ending of that run and leaves the other closes as strict", async () => {
    const { harness, intent } = await recordedEnding();
    pauseForClose(harness);
    const custody = harness.database.custody.readProfileResourceCustody();
    assert.doesNotThrow(() => assertShutdownResourcesClosed(custody));
    assert.deepEqual(custody.recordedEndingWriteAttempts, [{ runId: intent.runId, writeIntentId: intent.writeIntentId, currentAttemptId: intent.currentAttemptId }]);
    assert.throws(() => assertShutdownResourcesClosed({ ...custody, recordedEndingWriteAttempts: [] }), /profile-shutdown-custody-unproved/u);
    assert.throws(() => assertShutdownResourcesClosed({ ...custody, runs: [] }), /profile-shutdown-custody-unproved/u);
    assert.throws(() => assertCredentialCopyResourcesClosed(custody), /credential-maintenance-custody-unproved/u);
    assert.throws(() => assertLogoutResourcesClosed(custody), /credential-maintenance-custody-unproved/u);
  });

  async function assertBroken(type: Parameters<typeof resolutionCommand>[0], change: typeof BROKEN_PROOFS[number][1]) {
    const { harness, target } = await lostSave();
    assert.equal(harness.kernel.execute(resolutionCommand(type, target, {})).state, "applied");
    pauseForClose(harness);
    assert.doesNotThrow(() => closeForShutdown(harness));
    const answer = parkedIntent(harness.database);
    assert.ok(answer.status === "parked" && answer.recheck !== undefined);
    change(harness, answer.recheck.commandId);
    const custody = harness.database.custody.readProfileResourceCustody();
    assert.deepEqual(custody.writeIntents.map(({ writeIntentId, status }) => [writeIntentId, status]), [[answer.writeIntentId, "parked"]]);
    assert.equal(custody.recordedEndingWriteAttempts, undefined);
    assert.throws(() => assertShutdownResourcesClosed(custody), /profile-shutdown-custody-unproved/u);
    resumeSystemPausedRuns(harness.database, testRunService(harness.database, harness.clock));
    assert.equal(queuedRun(harness.database).pause?.state, "paused");
  }

  it.each(BROKEN_PROOFS)("refuses shutdown after Mark as failed with %s", async (_name, change) => assertBroken("fail-read-back", change));
  const answers = ["recheck-write", "resolve-write-absent"] as const;
  it.each(answers.flatMap(type => BROKEN_PROOFS.map(([name, change]) => [type, name, change] as const)))(
    "refuses shutdown after %s with %s", async (type, _name, change) => assertBroken(type, change));
  it("closes and ends the run once after a backup from that moment is restored", async () => {
    const { harness, intent, events } = await recordedEnding();
    pauseForClose(harness);
    const { database, resume } = await harness.restoreBackup();
    assert.doesNotThrow(() => closeForShutdown({ database }));
    resumeSystemPausedRuns(database, testRunService(database, harness.clock));
    assert.deepEqual((await resume()).outcomes, []);
    assertEndedUnresolved({ ...harness, database }, intent, events);
    assert.equal(database.authority.failures.listByRun(WRITE_FIXTURE_RUN_ID).length, 1);
    assert.doesNotThrow(() => closeForShutdown({ database }));
  });
});

describe("an interruption between Mark as failed and the end of the run", () => {
  it("refuses a stop and still ends the run", async () => {
    const { harness, intent, events } = await recordedEnding();
    const cancel = runCommand(harness, "cancel");
    assert.ok(cancel.state === "rejected");
    assert.equal(cancel.message, "Relay cannot stop this run while its save is unresolved.");
    await harness.resume();
    assertEndedUnresolved(harness, intent, events);
  });

  it("refuses a second answer and still ends the run", async () => {
    const { harness, intent, events, lateAnswer } = await recordedEnding();
    const { version } = queuedRun(harness.database);
    assert.equal(harness.kernel.execute(lateAnswer).state, "conflict");
    const current = { ...lateAnswer, commandId: randomUUID(), target: { ...lateAnswer.target, expectedVersion: version } };
    assert.equal(harness.kernel.execute(current).state, "rejected");
    await harness.resume();
    assertEndedUnresolved(harness, intent, events);
  });

  it("keeps a paused run paused and ends it after Resume", async () => {
    const { harness, intent, events } = await recordedEnding();
    assert.equal(runCommand(harness, "pause").state, "applied");
    assert.deepEqual((await harness.resume()).outcomes, []);
    const paused = queuedRun(harness.database);
    assert.equal(paused.pause?.state, "paused");
    resumeSystemPausedRuns(harness.database, testRunService(harness.database, harness.clock));
    assert.deepEqual(queuedRun(harness.database), paused);
    assert.deepEqual(harness.world.events, events);
    assert.equal(runCommand(harness, "resume").state, "applied");
    await harness.resume();
    assertEndedUnresolved(harness, intent, events);
  });

  it("ends the run once after a crash while the ending is stored", async () => {
    const { harness, intent, events } = await recordedEnding();
    const queued = queuedRun(harness.database);
    {
      using raw = new DatabaseSync(harness.profile.path);
      raw.exec("CREATE TRIGGER synthetic_crash BEFORE INSERT ON run_failures BEGIN SELECT RAISE(ABORT, 'synthetic crash'); END");
    }
    await assert.rejects(harness.resume());
    {
      using raw = new DatabaseSync(harness.profile.path);
      raw.exec("DROP TRIGGER synthetic_crash");
    }
    const restarted = harness.restart();
    assert.deepEqual(queuedRun(restarted.database), queued);
    assert.deepEqual(harness.world.events, events);
    await restarted.resume();
    assertEndedUnresolved({ ...harness, database: restarted.database }, intent, events);
    assert.equal(restarted.database.authority.failures.listByRun(WRITE_FIXTURE_RUN_ID).length, 1);
  });

  it.each([["the same", writeFixtureDescriptor], ["an updated", writeFixtureDescriptorAfterUnrelatedEdit]] as const)(
    "ends the run after Relay closes and reopens with %s workflow", async (_name, descriptor) => {
      const { harness, intent, events } = await recordedEnding();
      pauseForClose(harness);
      assert.doesNotThrow(() => closeForShutdown(harness));
      const { database, resume } = harness.restart(descriptor);
      resumeSystemPausedRuns(database, testRunService(database, harness.clock));
      assert.equal(queuedRun(database).pause, undefined);
      assert.deepEqual((await resume()).outcomes, []);
      assertEndedUnresolved({ ...harness, database }, intent, events);
    });
});

describe("a run without a recorded ending", () => {
  it("refuses shutdown and stays paused after a reopen while Check again waits", async () => {
    const { harness, target, events } = await lostSave();
    const command = resolutionCommand("recheck-write", target, {});
    assert.equal(harness.kernel.execute({ ...command, payload: { occurrenceKeyDigest: command.payload.occurrenceKeyDigest } }).state, "applied");
    pauseForClose(harness);
    assert.throws(() => closeForShutdown(harness), /profile-shutdown-custody-unproved/u);
    const { database } = harness.restart();
    const paused = queuedRun(database);
    assert.equal(paused.pause?.state, "paused");
    resumeSystemPausedRuns(database, testRunService(database, harness.clock));
    assert.deepEqual(queuedRun(database), paused);
    assert.deepEqual(harness.world.events, events);
  });

  it.each(["recheck-write", "resolve-write-absent", undefined] as const)("still needs its own workflow version with answer %s", async answer => {
    const harness = await roundTrip();
    if (answer === undefined) harness.enqueue();
    else {
      await harness.park();
      assert.equal(harness.kernel.execute(resolutionCommand(answer, waitingSave(harness).target, {})).state, "applied");
    }
    const events = [...harness.world.events];
    const { database, resume } = harness.restart(writeFixtureDescriptorAfterUnrelatedEdit);
    await assert.rejects(resume(), /worker-execution-descriptor-unavailable/u);
    assert.deepEqual(harness.world.events, events);
    recoverInterruptedTestRun(database, harness.clock, WRITE_FIXTURE_RUN_ID, harness.profile.lifetime);
  });
});
