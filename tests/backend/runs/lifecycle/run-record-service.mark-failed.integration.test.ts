import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "vitest";
import { assertShutdownResourcesClosed } from "../../../../src/backend/storage/maintenance/profile-custody.js";
import { CommandResultSchema, WorkerBrowserCommandRequestSchema } from "../../../../src/rules/commands/commands.js";
import { WRITE_FIXTURE_NODE_ID, WRITE_FIXTURE_NOW, WRITE_FIXTURE_RUN_ID, WRITE_FIXTURE_WORKER_ID } from "../../../support/fixtures/write-sequencer-contracts.js";
import {
  unprovableWriteFixture, writeFixtureDescriptor, writeFixtureDescriptorAfterUnrelatedEdit, writeFixtureSaveDescriptor,
  writeFixtureSaveDescriptorAfterUnrelatedEdit,
} from "../../../support/fixtures/write-sequencer-descriptors.js";
import { parkedSection } from "../../../support/helpers/backend/parked-write-section.js";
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

async function lostSave() {
  const harness = await roundTrip();
  await harness.park();
  return { harness, events: [...harness.world.events], ...waitingSave(harness) };
}

function assertEndedUnresolved({ database, world }: Harness, before: ReturnType<typeof waitingSave>["intent"], events: readonly string[]) {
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
    assertEndedUnresolved(harness, intent, events);
    assert.deepEqual((await harness.resume()).outcomes, []);
    assert.deepEqual(harness.world.events, events);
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
    assertEndedUnresolved(harness, intent, events);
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
      "Ends the run as failed and saves nothing. Relay cannot save this record again. Finish it in the target system.");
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
    assertEndedUnresolved(second.harness, second.intent, second.events);
  });

  it("waits for a running check before it ends the run", async () => {
    const { harness, intent, run, target } = await lostSave();
    const { authority } = harness.database;
    const now = harness.clock.now().toISOString();
    const { envelope } = run;
    const check = WorkerBrowserCommandRequestSchema.parse({ commandId: randomUUID(), requestedAt: now, requestedBy: "local-operator",
      source: "run-detail", family: "worker-browser", type: "check-parked-write", target: {
        workerId: WRITE_FIXTURE_WORKER_ID, lifetimeId: randomUUID(), expectedVersion: 1, installationId: randomUUID(), profileId: randomUUID(),
        workflowId: envelope.workflow, itemId: envelope.itemId, runId: envelope.runId, runVersion: run.version, runAttempt: envelope.attempt,
        traceId: envelope.traceId, nodeId: WRITE_FIXTURE_NODE_ID, writeIntentId: intent.writeIntentId, intentVersion: intent.version,
        intentGeneration: intent.generation, writeAttemptId: intent.currentAttemptId, bindingProofDigest: intent.bindingProofDigest,
        occurrenceKeyDigest: intent.idempotencyKeyDigest } });
    authority.commands.insert(check);
    const early = harness.kernel.execute(resolutionCommand("fail-read-back", target, {}));
    assert.ok(early.state === "rejected");
    assert.match(early.message, /check is still running/u);
    assert.deepEqual(authority.runs.get(WRITE_FIXTURE_RUN_ID), run);

    authority.commandAudits.insert({ auditId: randomUUID(), request: check, completedAt: now, versionChanges: [], affectedDependencyIds: [],
      result: CommandResultSchema.parse({ state: "rejected", commandId: check.commandId, code: "invalid-state", message: "Synthetic check ended" }) });
    assert.equal(harness.kernel.execute(resolutionCommand("fail-read-back", target, {})).state, "applied");
  });

  it("lets Relay close only when this exact save was marked as failed", async () => {
    const { harness, intent, target, events } = await lostSave();
    const { custody } = harness.database;
    assert.throws(() => assertShutdownResourcesClosed(custody.readProfileResourceCustody()), /profile-shutdown-custody-unproved/u);
    assert.equal(harness.kernel.execute(resolutionCommand("fail-read-back", target, {})).state, "applied");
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
