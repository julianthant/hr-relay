import { resumeCheck } from "../../../support/helpers/backend/held-check-interrupts.js";
import { assertShutdownResourcesClosed } from "../../../../src/backend/storage/maintenance/profile-custody.js";
import { composeProfileActivity } from "../../../../src/backend/profiles/profile-runtime.js";
import * as checks from "../../../../src/backend/runs/lifecycle/held-write-recheck.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { createOperatorQueueProjection } from "../../../../src/backend/app/composition/dashboard/operator-projection.js";
import { RunRecordService, coldPreflightRecheckPort, lifecycleCommandId, resumeSystemPausedRuns } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { selectRunRuntime } from "../../../../src/backend/runs/settings/run-settings.js";
import { launchRefusal } from "../../../../src/backend/runs/start/launch-modes.js";
import type { AuthorityRepositories } from "../../../../src/backend/storage/sqlite/authority-repositories.js";
import { createTransactionHistory } from "../../../../src/backend/storage/sqlite/transaction-history.js";
import { RunRecordSchema, type RunRecord } from "../../../../src/models/run/record.js";
import { defineTaskContract } from "../../../../src/models/task/task-contract.js";
import { testRunService, testWorkerLifetime } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { WRITE_FIXTURE_NOW, WRITE_FIXTURE_RUN_ID, WriteFixtureCommit } from "../../../support/fixtures/write-sequencer-contracts.js";
import { oneTimeWriteDescriptor, writeFixtureDescriptor, writeFixtureQueuedRun, writeFixtureSaveDescriptor } from "../../../support/fixtures/write-sequencer-descriptors.js";
import { createParkedWriteRoundTripTestWorld } from "../../../support/helpers/backend/parked-write-round-trip-world.js";

const { cleanup, roundTrip, parkedIntent, resolutionCommand } = createParkedWriteRoundTripTestWorld();
afterEach(cleanup);

function renameParkedRun({ database, clock, kernel }: Awaited<ReturnType<typeof roundTrip>>, count: number) {
  const renameIds: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const current = database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
    assert.ok(current?.lifecycle.state === "parked-write");
    const intent = parkedIntent(database);
    const displayName = `Synthetic rename ${index + 1}`;
    clock.advanceWall(100);
    const result = queueEdit(kernel, current, "rename", displayName);
    assert.ok(result.state === "applied");
    renameIds.push(result.commandId);
    assert.deepEqual(database.authority.runs.get(WRITE_FIXTURE_RUN_ID), {
      ...current, displayName, version: current.version + 1, updatedAt: clock.now().toISOString(),
    });
    assert.deepEqual(parkedIntent(database), intent);
  }
  return renameIds;
}

async function queueHeldRecheck(type: "recheck-write" | "resolve-write-absent" | "check-again" = "recheck-write", repark = false, renames = 0) {
  const descriptor = writeFixtureDescriptor;
  const harness = await roundTrip(descriptor, undefined, descriptor);
  const { database, clock, kernel } = harness;
  await harness.park(true);
  if (repark) {
    const firstPark = database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
    const original = parkedIntent(database);
    assert.ok(firstPark?.lifecycle.state === "parked-write" && original.status === "parked");
    const attempts = database.authority.writeAttempts.listByIntent(original.writeIntentId);
    const first = resolutionCommand("recheck-write", { runId: WRITE_FIXTURE_RUN_ID, expectedVersion: firstPark.version,
      writeIntentId: original.writeIntentId, intentGeneration: original.generation }, {});
    assert.equal(kernel.execute(first).state, "applied");
    const audit = database.authority.commandAudits.findByCommand(first.commandId);
    assert.ok(audit);
    clock.advanceWall(1_000);
    harness.world.events.length = 0;
    harness.world.probeResults.push({ state: "unknown", reason: "Still UNKNOWN", observedAt: clock.now().toISOString() });
    assert.equal((await harness.resume()).outcomes[0]?.state, "parked-write");
    assert.deepEqual(harness.world.events, ["probe"]);
    assert.deepEqual(database.authority.writeAttempts.listByIntent(original.writeIntentId), attempts);
    assert.deepEqual(database.authority.commandAudits.findByCommand(first.commandId), audit);
    const latest = database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
    assert.ok(latest?.lifecycle.state === "parked-write");
    assert.notDeepEqual(latest.lifecycle, firstPark.lifecycle);
    assert.equal(latest.lifecycle.parkedAt, clock.now().toISOString());
  }
  const renameIds = renameParkedRun(harness, renames);
  const parked = database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
  const intent = parkedIntent(database);
  assert.ok(parked?.lifecycle.state === "parked-write" && intent.status === "parked");
  const request = resolutionCommand(type === "check-again" ? "recheck-write" : type, {
    runId: WRITE_FIXTURE_RUN_ID, expectedVersion: parked.version, writeIntentId: intent.writeIntentId, intentGeneration: intent.generation,
  }, {});
  const command = type === "check-again" ? { ...request, payload: { occurrenceKeyDigest: request.payload.occurrenceKeyDigest } } : request;
  assert.equal(kernel.execute(command).state, "applied");
  const queued = database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
  assert.ok(queued?.lifecycle.state === "queued");
  const { service, claim } = heldService(harness, queued);
  return { harness, command, intent, parked, queued, service, claim, renameIds };
}

function heldService({ database, clock }: Awaited<ReturnType<typeof roundTrip>>, queued: RunRecord) {
  const reason = "The fixture cannot verify a live save.";
  const launch = { state: "preview-only" as const, reason, stopPoint: "Stops before Save." };
  const { id, title, effect, input, output, errorCodes, subject, scenarios, writeSafety, example } = WriteFixtureCommit;
  const held = oneTimeWriteDescriptor(defineTaskContract({
    id, title, effect, input, output, errorCodes, subject, scenarios, writeSafety, example, launch,
  }));
  assert.equal(launchRefusal(held, queued.envelope.dryRun, { inputs: [queued.input.parsed.value] }), reason);
  const service = new RunRecordService({ database, clock, ids: { uuid: randomUUID },
    resolveDescriptor: workflowId => workflowId === held.id ? held : undefined,
    publishQueued: () => assert.fail("claim admission must not publish a successor"),
  });
  const { workerId } = testWorkerLifetime(database, held.id, 1);
  const claim = (admit?: (run: RunRecord) => void) => service.claimNext({ commandId: randomUUID(), workflow: held.id, workerId,
    runtimeConfig: selectRunRuntime(database.authority) }, admit);
  return { service, claim, held };
}

it.each(["recheck-write", "resolve-write-absent"] as const)("restores the original park when launch holds a queued %s", async type => {
  const { harness: { database, clock, world }, command, intent, parked, queued, claim } = await queueHeldRecheck(type);
  const { runs, writeAttempts, commandAudits, lifecycleJournal, timelineEvents } = database.authority;
  const requested = parkedIntent(database);
  assert.ok(requested.status === "parked");
  assert.equal(requested.recheck?.commandId, command.commandId);
  const attempts = writeAttempts.listByIntent(intent.writeIntentId);
  const events = [...world.events];
  const audit = commandAudits.findByCommand(command.commandId);
  const continuationId = lifecycleCommandId("write-recheck", command.commandId);
  const continuation = lifecycleJournal.getCommand(continuationId);
  const timeline = timelineEvents.page({ runId: WRITE_FIXTURE_RUN_ID });
  assert.ok(audit && continuation && attempts[0]?.outcome.state === "parked");
  clock.advanceWall(1_000);

  const outcome = claim(() => assert.fail("a launch hold must settle before claim preparation"));

  assert.deepEqual(outcome, { state: "refused", refusal: { reason: "none-eligible" } });
  const restored = runs.get(WRITE_FIXTURE_RUN_ID);
  assert.ok(restored?.lifecycle.state === "parked-write", "the held recheck must return to the parked recovery surface");
  assert.deepEqual(restored.lifecycle, parked.lifecycle);
  assert.deepEqual(restored.envelope, queued.envelope);
  assert.equal(restored.claimGeneration, queued.claimGeneration);
  assert.equal(restored.version, queued.version + 1);
  assert.equal(restored.lifecycle.writeIntentId, intent.writeIntentId);
  assert.equal(restored.lifecycle.intentGeneration, intent.generation);
  const retained = parkedIntent(database);
  assert.ok(retained.status === "parked");
  assert.equal(retained.generation, intent.generation);
  assert.equal(retained.currentAttemptId, intent.currentAttemptId);
  assert.equal(retained.bindingProofDigest, intent.bindingProofDigest);
  assert.equal(retained.idempotencyKeyDigest, intent.idempotencyKeyDigest);
  assert.deepEqual(writeAttempts.listByIntent(intent.writeIntentId), attempts);
  assert.deepEqual(commandAudits.findByCommand(command.commandId), audit);
  assert.deepEqual(lifecycleJournal.getCommand(continuationId), continuation);
  const restoreId = lifecycleCommandId("held-write-recheck", { runId: WRITE_FIXTURE_RUN_ID, version: queued.version });
  assert.ok(lifecycleJournal.findAuditByCommand(restoreId));
  assert.deepEqual(timelineEvents.page({ runId: WRITE_FIXTURE_RUN_ID }), timeline);
  assert.deepEqual(world.events, events);
});

it.each(["writeAttempts", "commands", "commandAudits"] as const)("propagates a failed %s read during held-check admission and cold restoration", async repository => {
  const { harness: { database, kernel, world }, command, queued, service, claim } = await queueHeldRecheck();
  const { runs, writeAttempts, commandAudits, lifecycleJournal, timelineEvents } = database.authority;
  const requested = parkedIntent(database);
  const attempts = writeAttempts.listByIntent(requested.writeIntentId);
  const events = [...world.events];
  const timeline = timelineEvents.page({ runId: queued.envelope.runId });
  const audit = commandAudits.findByCommand(command.commandId);
  const continuationId = lifecycleCommandId("write-recheck", command.commandId);
  const continuation = lifecycleJournal.getCommand(continuationId);
  assert.ok(audit && continuation);
  const restoreId = lifecycleCommandId("held-write-recheck", { runId: queued.envelope.runId, version: queued.version });
  const failure = new Error("synthetic repository read failure");
  const read = vi.fn<() => undefined>(() => { throw failure; });
  const transaction = database.withAuthorityTransaction.bind(database);
  const fault = vi.spyOn(database, "withAuthorityTransaction").mockImplementation(
    <Result>(work: (repositories: AuthorityRepositories) => Result) => transaction(repositories => work({
      ...repositories,
      [repository]: { ...repositories[repository], get: read },
    })));
  try {
    assert.throws(() => claim(() => assert.fail("failed evidence must never reach claim preparation")), error => error === failure);
    assert.throws(() => coldPreflightRecheckPort(service).restoreColdPreflightRechecks([queued], queued.envelope.workflow), error => error === failure);
    read.mockReturnValue(undefined);
    assert.deepEqual(claim(() => assert.fail("missing evidence must never reach claim preparation")),
      { state: "refused", refusal: { reason: "none-eligible" } });
    coldPreflightRecheckPort(service).restoreColdPreflightRechecks([queued], queued.envelope.workflow);
  } finally {
    fault.mockRestore();
  }
  assert.deepEqual(runs.get(queued.envelope.runId), queued);
  assert.deepEqual(parkedIntent(database), requested);
  assert.deepEqual(writeAttempts.listByIntent(requested.writeIntentId), attempts);
  assert.deepEqual(commandAudits.findByCommand(command.commandId), audit);
  assert.deepEqual(lifecycleJournal.getCommand(continuationId), continuation);
  assert.equal(lifecycleJournal.getCommand(restoreId), undefined);
  assert.equal(lifecycleJournal.findAuditByCommand(restoreId), undefined);
  assert.deepEqual(timelineEvents.page({ runId: queued.envelope.runId }), timeline);
  assert.equal(kernel.execute(command).state, "already-applied");
  assert.deepEqual(runs.get(queued.envelope.runId), queued);
  assert.deepEqual(parkedIntent(database), requested);
  assert.deepEqual(world.events, events);
});

it("refuses a direct queued-to-parked transition and accepts a fresh check of the restored write", async () => {
  const { harness: { database, kernel, world }, intent, queued, service, claim } = await queueHeldRecheck();
  const { runs } = database.authority;
  assert.ok(intent.status === "parked");
  const events = [...world.events];
  const direct = service.transition({ commandId: randomUUID(), runId: WRITE_FIXTURE_RUN_ID, expectedVersion: queued.version,
    lifecycle: { state: "parked-write", writeIntentId: intent.writeIntentId, intentGeneration: intent.generation,
      parkedAt: WRITE_FIXTURE_NOW, code: intent.parkedCode, message: intent.message } });
  assert.ok(direct.state === "refused" && direct.refusal.reason === "illegal-transition");
  assert.equal(runs.get(WRITE_FIXTURE_RUN_ID)?.version, queued.version);

  assert.equal(claim().state, "refused");
  const restored = runs.get(WRITE_FIXTURE_RUN_ID);
  assert.ok(restored?.lifecycle.state === "parked-write");
  assert.equal(restored.lifecycle.code, intent.parkedCode);
  assert.equal(restored.lifecycle.message, intent.message);
  const released = parkedIntent(database);
  assert.ok(released.status === "parked");
  assert.equal(released.recheck, undefined);
  assert.deepEqual(released.authorityReason, intent.authorityReason);

  const again = resolutionCommand("recheck-write", {
    runId: WRITE_FIXTURE_RUN_ID, expectedVersion: restored.version,
    writeIntentId: intent.writeIntentId, intentGeneration: intent.generation,
  }, {});
  assert.equal(kernel.execute(again).state, "applied");
  assert.equal(runs.get(WRITE_FIXTURE_RUN_ID)?.lifecycle.state, "queued");
  assert.equal(parkedIntent(database).generation, intent.generation);
  assert.deepEqual(world.events, events);
});

it("skips an older queued write check while claiming an independent preview", async () => {
  const { harness: { database, clock }, queued, claim } = await queueHeldRecheck();
  const { runs } = database.authority;
  const changed = database.withAuthorityTransaction(({ runs }) => runs.advanceRevision({
    runId: queued.envelope.runId, expectedVersion: queued.version, now: clock.now().toISOString(),
  }));
  assert.ok(changed.state === "applied");
  assert.equal(changed.run.version, queued.version + 1);
  const preview = RunRecordSchema.parse(writeFixtureQueuedRun({ runId: randomUUID(), itemId: randomUUID(), dryRun: true }));
  const independent = RunRecordSchema.parse({ ...preview, envelope: { ...preview.envelope,
    configSnapshotId: queued.envelope.configSnapshotId, configFingerprint: queued.envelope.configFingerprint } });
  assert.equal(runs.enqueue(independent).state, "inserted");
  const requested = parkedIntent(database);

  const outcome = claim(run => assert.equal(run.envelope.runId, independent.envelope.runId));

  assert.ok(outcome.state === "applied");
  assert.equal(outcome.run.envelope.runId, independent.envelope.runId);
  assert.deepEqual(runs.get(queued.envelope.runId), changed.run);
  assert.deepEqual(parkedIntent(database), requested);

  assert.ok(outcome.run.lifecycle.state === "claimed");
  assert.deepEqual(database.authority.writeIntents.listByRun(independent.envelope.runId), []);
  const released = testRunService(database, clock).requeue({ commandId: randomUUID(), runId: independent.envelope.runId,
    expectedVersion: outcome.run.version, claim: { workerId: outcome.run.lifecycle.workerId,
      claimGeneration: outcome.run.claimGeneration }, cause: "recovery" });
  assert.ok(released.state === "applied");
  assert.equal(released.run.lifecycle.state, "queued");
  assert.deepEqual(released.run.envelope, outcome.run.envelope);
  assert.equal(released.run.claimGeneration, outcome.run.claimGeneration);
  assert.deepEqual(runs.get(queued.envelope.runId), changed.run);
  assert.deepEqual(parkedIntent(database), requested);
});

function queueEdit(kernel: Awaited<ReturnType<typeof roundTrip>>["kernel"], run: RunRecord, type: "bump" | "rename", displayName = "Synthetic preview") {
  return kernel.execute({
    family: "run", type, commandId: randomUUID(), requestedAt: WRITE_FIXTURE_NOW, requestedBy: "local-operator", source: "dashboard",
    target: { runId: run.envelope.runId, expectedVersion: run.version },
    ...(type === "rename" ? { payload: { displayName } } : {}),
  });
}

it("refuses Run next and Rename on a queued parked-write continuation and keeps sibling edits available", async () => {
  const { harness: { database, clock, kernel, profile }, command, queued, service } = await queueHeldRecheck();
  const { runs, commandAudits, lifecycleJournal } = database.authority;
  const audit = commandAudits.findByCommand(command.commandId);
  const continuationId = lifecycleCommandId("write-recheck", command.commandId);
  const continuation = lifecycleJournal.findAuditByCommand(continuationId);
  const requested = parkedIntent(database);
  assert.ok(audit && continuation && requested.status === "parked" && requested.recheck);
  assert.equal(queued.envelope.priority, "bulk");
  for (const type of ["bump", "rename"] as const) {
    const result = queueEdit(kernel, queued, type);
    assert.ok(result.state === "rejected");
    assert.equal(result.code, "policy-refused");
    const denial = commandAudits.findByCommand(result.commandId);
    assert.ok(denial);
    assert.equal(denial.request.type, type);
    assert.deepEqual(denial.result, result);
    assert.deepEqual(denial.versionChanges, []);
    assert.deepEqual(kernel.execute(denial.request), result);
    assert.deepEqual(commandAudits.findByCommand(result.commandId), denial);
    assert.deepEqual(runs.get(queued.envelope.runId), queued);
  }
  assert.deepEqual(commandAudits.findByCommand(command.commandId), audit);
  assert.deepEqual(lifecycleJournal.findAuditByCommand(continuationId), continuation);
  assert.deepEqual(parkedIntent(database), requested);

  const preview = RunRecordSchema.parse(writeFixtureQueuedRun({ runId: randomUUID(), itemId: randomUUID(), dryRun: true }));
  const sibling = RunRecordSchema.parse({ ...preview, envelope: { ...preview.envelope,
    configSnapshotId: queued.envelope.configSnapshotId, configFingerprint: queued.envelope.configFingerprint } });
  assert.equal(runs.enqueue(sibling).state, "inserted");
  const projection = createOperatorQueueProjection({ database, clock, reader: service, stateRoot: profile.stateRoot, appVersion: "0.1.0",
    descriptorSetHash: queued.envelope.contractFingerprint, ledger: createTransactionHistory(database.authority),
    descriptors: { resolve: id => id === writeFixtureDescriptor.id ? writeFixtureDescriptor : undefined } });
  const heldRow = projection.queueSurface(queued.envelope.runId);
  const siblingRow = projection.queueSurface(sibling.envelope.runId);
  assert.ok(heldRow && siblingRow);
  assert.equal(siblingRow.pauseControl?.command, "pause");
  const editKeys = (keys: readonly { key: string }[]) => keys.map(action => action.key).filter(key => key === "bump" || key === "rename");
  assert.deepEqual(editKeys(heldRow.actions), []);
  assert.deepEqual(editKeys(siblingRow.actions), ["bump", "rename"]);

  assert.equal(queueEdit(kernel, sibling, "bump").state, "applied");
  const bumped = runs.get(sibling.envelope.runId);
  assert.ok(bumped);
  assert.equal(bumped.version, sibling.version + 1);
  assert.equal(bumped.envelope.priority, "interactive");
  assert.equal(queueEdit(kernel, bumped, "bump").state, "applied");
  assert.deepEqual(runs.get(sibling.envelope.runId), bumped);
  assert.equal(queueEdit(kernel, bumped, "rename").state, "applied");
  assert.equal(runs.get(sibling.envelope.runId)?.displayName, "Synthetic preview");
  assert.equal(runs.get(sibling.envelope.runId)?.version, bumped.version + 1);
  assert.deepEqual(runs.get(queued.envelope.runId), queued);
});

it.each([0, 1, 2])("restores the most recent UNKNOWN park after %i renames and a second read-only check held cold", async renames => {
  const { harness: { database, kernel, clock, world }, command, intent, parked, queued, service } = await queueHeldRecheck("recheck-write", true, renames);
  const { runs, writeAttempts, commandAudits, lifecycleJournal, timelineEvents } = database.authority;
  const attempts = writeAttempts.listByIntent(intent.writeIntentId);
  const timeline = timelineEvents.page({ runId: queued.envelope.runId });
  assert.equal(timeline.filter(event => event.payload.kind === "write-parked").length, 2);
  const audit = commandAudits.findByCommand(command.commandId);
  const continuation = lifecycleJournal.findAuditByCommand(lifecycleCommandId("write-recheck", command.commandId));
  assert.ok(audit && continuation);
  const events = [...world.events];
  clock.advanceWall(1_000);

  coldPreflightRecheckPort(service).restoreColdPreflightRechecks([queued], queued.envelope.workflow);

  const restored = runs.get(queued.envelope.runId);
  assert.ok(restored?.lifecycle.state === "parked-write");
  assert.deepEqual(restored.lifecycle, parked.lifecycle);
  assert.equal(restored.displayName, parked.displayName);
  assert.equal(restored.version, queued.version + 1);
  assert.equal(restored.claimGeneration, queued.claimGeneration);
  assert.deepEqual(restored.envelope, queued.envelope);
  const retained = parkedIntent(database);
  assert.ok(retained.status === "parked" && intent.status === "parked");
  assert.deepEqual(retained, { ...intent, version: intent.version + 2, updatedAt: clock.now().toISOString() });
  assert.deepEqual(writeAttempts.listByIntent(intent.writeIntentId), attempts);
  assert.deepEqual(commandAudits.findByCommand(command.commandId), audit);
  assert.deepEqual(lifecycleJournal.findAuditByCommand(lifecycleCommandId("write-recheck", command.commandId)), continuation);
  assert.deepEqual(timelineEvents.page({ runId: queued.envelope.runId }), timeline);
  assert.equal(kernel.execute(command).state, "already-applied");
  const again = resolutionCommand("recheck-write", { runId: restored.envelope.runId, expectedVersion: restored.version,
    writeIntentId: retained.writeIntentId, intentGeneration: retained.generation }, {});
  assert.equal(kernel.execute(again).state, "applied");
  const queuedAgain = runs.get(restored.envelope.runId);
  assert.ok(queuedAgain?.lifecycle.state === "queued");
  coldPreflightRecheckPort(service).restoreColdPreflightRechecks([queuedAgain], queuedAgain.envelope.workflow);
  assert.deepEqual(runs.get(restored.envelope.runId)?.lifecycle, parked.lifecycle);
  assert.deepEqual(writeAttempts.listByIntent(intent.writeIntentId), attempts);
  assert.deepEqual(timelineEvents.page({ runId: queued.envelope.runId }), timeline);
  assert.deepEqual(world.events, events);
});

it("refuses to restore a repeated park with an unauthenticated latest native event", async () => {
  const { harness: { database }, queued, service } = await queueHeldRecheck("recheck-write", true);
  const { timelineEvents, runs } = database.authority;
  const latest = timelineEvents.page({ runId: queued.envelope.runId }).filter(event => event.payload.kind === "write-parked").at(-1);
  assert.ok(latest);
  const { cursor: _cursor, ...event } = latest;
  timelineEvents.append({ ...event, eventId: randomUUID() });
  const timeline = timelineEvents.page({ runId: queued.envelope.runId });
  const requested = parkedIntent(database);
  coldPreflightRecheckPort(service).restoreColdPreflightRechecks([queued], queued.envelope.workflow);
  assert.deepEqual(runs.get(queued.envelope.runId), queued);
  assert.deepEqual(parkedIntent(database), requested);
  assert.deepEqual(timelineEvents.page({ runId: queued.envelope.runId }), timeline);
});

it.each(["operator", "lifecycle"] as const)("keeps the recheck queued when an earlier rename lacks its %s audit", async missing => {
  const { harness: { database, world }, queued, service, claim, renameIds } = await queueHeldRecheck("recheck-write", true, 2);
  const [renameId] = renameIds;
  assert.ok(renameId);
  const lifecycleId = lifecycleCommandId("operator-rename", renameId);
  const requested = parkedIntent(database);
  const events = [...world.events];
  const transaction = database.withAuthorityTransaction.bind(database);
  const fault = vi.spyOn(database, "withAuthorityTransaction").mockImplementation(
    <Result>(work: (repositories: AuthorityRepositories) => Result) => transaction(repositories => work({
      ...repositories,
      commandAudits: { ...repositories.commandAudits, findByCommand: id => missing === "operator" && id === renameId
        ? undefined : repositories.commandAudits.findByCommand(id) },
      lifecycleJournal: { ...repositories.lifecycleJournal, findAuditByCommand: id => missing === "lifecycle" && id === lifecycleId
        ? undefined : repositories.lifecycleJournal.findAuditByCommand(id) },
    })));
  try {
    coldPreflightRecheckPort(service).restoreColdPreflightRechecks([queued], queued.envelope.workflow);
    assert.deepEqual(claim(() => assert.fail("unproved rename must never reach claim preparation")),
      { state: "refused", refusal: { reason: "none-eligible" } });
  } finally {
    fault.mockRestore();
  }
  assert.deepEqual(database.authority.runs.get(queued.envelope.runId), queued);
  assert.deepEqual(parkedIntent(database), requested);
  assert.deepEqual(world.events, events);
});

it("refuses Pause and Resume on an unclaimed parked-write check without stranding the cold hold", async () => {
  const { harness: { database, kernel, clock, profile }, queued, parked, service } = await queueHeldRecheck();
  const { runs } = database.authority;
  const requested = parkedIntent(database);
  const projection = createOperatorQueueProjection({ database, clock, reader: service, stateRoot: profile.stateRoot, appVersion: "0.1.0",
    descriptorSetHash: queued.envelope.contractFingerprint, ledger: createTransactionHistory(database.authority),
    descriptors: { resolve: id => id === writeFixtureDescriptor.id ? writeFixtureDescriptor : undefined } });
  const row = projection.queueSurface(queued.envelope.runId);
  assert.ok(row);
  expect.soft(row.pauseControl?.command).toBeUndefined();
  expect.soft(row.actions.some(action => action.key === "pause" || action.key === "resume")).toBe(false);
  const pause = kernel.execute({ family: "run", type: "pause", commandId: randomUUID(), requestedAt: WRITE_FIXTURE_NOW,
    requestedBy: "local-operator", source: "dashboard", target: { runId: queued.envelope.runId, expectedVersion: queued.version } });
  expect.soft(pause).toMatchObject({ state: "rejected", code: "policy-refused" });
  const current = runs.get(queued.envelope.runId);
  assert.ok(current);
  const resume = service.resumePaused({ commandId: randomUUID(), runId: current.envelope.runId, expectedVersion: current.version });
  expect.soft(resume).toMatchObject({ state: "refused", refusal: { reason: "policy-refused" } });
  const candidate = runs.get(queued.envelope.runId);
  assert.ok(candidate);
  expect.soft(candidate).toEqual(queued);
  assert.deepEqual(parkedIntent(database), requested);
  coldPreflightRecheckPort(service).restoreColdPreflightRechecks([candidate], candidate.envelope.workflow);
  assert.deepEqual(runs.get(queued.envelope.runId)?.lifecycle, parked.lifecycle);
});

it("keeps a recorded failed read-back terminal under a launch hold without resending", async () => {
  const harness = await roundTrip(writeFixtureSaveDescriptor, undefined, writeFixtureSaveDescriptor);
  const { database, world, kernel } = harness;
  world.verifyResults.push({ state: "unknown", reason: "Read unavailable", observedAt: WRITE_FIXTURE_NOW });
  await harness.park(false);
  const parked = database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
  const intent = parkedIntent(database);
  assert.ok(parked?.lifecycle.state === "parked-write" && intent.status === "parked");
  const command = resolutionCommand("fail-read-back", { runId: WRITE_FIXTURE_RUN_ID, expectedVersion: parked.version,
    writeIntentId: intent.writeIntentId, intentGeneration: intent.generation }, {});
  const events = [...world.events];
  const attempts = database.authority.writeAttempts.listByIntent(intent.writeIntentId);
  assert.equal(kernel.execute(command).state, "applied");
  const audit = database.authority.commandAudits.findByCommand(command.commandId);
  assert.ok(audit);
  const queued = database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
  assert.ok(queued?.lifecycle.state === "queued");
  const { service, claim } = heldService(harness, queued);
  coldPreflightRecheckPort(service).restoreColdPreflightRechecks([queued], queued.envelope.workflow);
  assert.deepEqual(database.authority.runs.get(WRITE_FIXTURE_RUN_ID), queued);
  assert.equal(claim(() => assert.fail("Mark failed cannot prepare an external action")).state, "refused");
  const ended = database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
  assert.ok(ended?.lifecycle.state === "terminal" && ended.lifecycle.outcome === "failed");
  assert.ok(ended.lifecycle.failureId);
  const failure = database.authority.failures.get(ended.lifecycle.failureId);
  assert.equal(failure?.writeState, "unknown");
  assert.deepEqual(failure.writeAuthorityReason, intent.authorityReason);
  assert.equal(kernel.execute(command).state, "already-applied");
  assert.deepEqual(database.authority.commandAudits.findByCommand(command.commandId), audit);
  assert.deepEqual(database.authority.writeAttempts.listByIntent(intent.writeIntentId), attempts);
  assert.deepEqual(world.events, events);
});

async function shutdownAndReopen(harness: Awaited<ReturnType<typeof roundTrip>>, canClose: boolean) {
  const { database, clock, profile } = harness;
  const stopAll = vi.fn(async () => []);
  const activity = composeProfileActivity({ admission: profile.admission, database, clock, lifecycle: testRunService(database, clock),
    supervisor: { snapshot: () => [], stopAll } });
  activity.requestShutdown(profile.admission.profileBinding.profileId);
  await activity.awaitCancellation();
  assert.equal(stopAll.mock.calls.length, 1);
  assert.equal(database.authority.runs.admission().state, "draining");
  const custody = database.custody.readProfileResourceCustody();
  if (canClose) assert.doesNotThrow(() => assertShutdownResourcesClosed(custody));
  else assert.throws(() => assertShutdownResourcesClosed(custody), /profile-shutdown-custody-unproved/u);
  const reopened = harness.restart();
  const { runtimeConfig } = reopened.database.authority;
  const active = runtimeConfig.get();
  assert.ok(active);
  runtimeConfig.activate({ settingsRevision: active.settingsRevision, settingsFingerprint: active.settingsFingerprint,
    configSnapshotId: active.configSnapshotId, configFingerprint: active.configFingerprint, activatedAt: clock.now().toISOString() });
  return reopened;
}

it.each(["check-again", "recheck-write", "resolve-write-absent"] as const)("restores the original park after shutdown and the permitted Resume for %s", async type => {
  const { harness, queued, command, parked, intent } = await queueHeldRecheck(type);
  const { clock, world, profile } = harness;
  const audit = harness.database.authority.commandAudits.findByCommand(command.commandId);
  const attempts = harness.database.authority.writeAttempts.listByIntent(intent.writeIntentId);
  const events = [...world.events];
  const manual = type === "check-again";
  const { database } = await shutdownAndReopen(harness, !manual);
  const { runs, lifecycleJournal } = database.authority;
  const runId = queued.envelope.runId;
  const paused = runs.get(runId);
  assert.ok(paused?.pause?.state === "paused" && paused.pause.origin === "shutdown");
  const { service, held } = heldService({ ...harness, database }, queued);
  const projection = createOperatorQueueProjection({ database, clock, reader: service, stateRoot: profile.stateRoot, appVersion: "0.1.0",
    descriptorSetHash: queued.envelope.contractFingerprint, ledger: createTransactionHistory(database.authority),
    descriptors: { resolve: id => id === writeFixtureDescriptor.id ? writeFixtureDescriptor : undefined } });
  const row = projection.queueSurface(runId);
  assert.equal(row?.pauseControl?.command, "resume");
  assert.equal(row?.actions.some(action => ["pause", "rename", "bump"].includes(action.key)), false);
  const request = { commandId: randomUUID(), runId, expectedVersion: paused.version };
  assert.equal(service.resumePaused({ ...request, expectedVersion: queued.version }).state, "refused");
  resumeSystemPausedRuns(database, service);
  if (manual) assert.deepEqual(runs.get(runId), paused);
  const resumed = manual ? resumeCheck(database, clock, paused, held) : runs.get(runId);
  assert.ok(resumed && resumed.pause === undefined);
  assert.equal(resumed.version, paused.version + 1);
  if (!manual) assert.equal(lifecycleJournal.findRunResume(runId, resumed.version)?.request.commandId,
    lifecycleCommandId("startup-resume", { runId, pausedVersion: paused.version }));
  const port = coldPreflightRecheckPort(service);
  port.restoreColdPreflightRechecks([queued], queued.envelope.workflow);
  assert.deepEqual(runs.get(runId), resumed);
  port.restoreColdPreflightRechecks([resumed], queued.envelope.workflow);
  port.restoreColdPreflightRechecks([resumed], queued.envelope.workflow);
  const restored = runs.get(runId);
  assert.deepEqual(restored?.lifecycle, parked.lifecycle);
  assert.equal(restored?.version, resumed.version + 1);
  assert.equal(restored?.claimGeneration, queued.claimGeneration);
  assert.ok(lifecycleJournal.findAuditByCommand(lifecycleCommandId("held-write-recheck", { runId, version: resumed.version })));
  assert.deepEqual(database.authority.commandAudits.findByCommand(command.commandId), audit);
  assert.deepEqual(database.authority.writeAttempts.listByIntent(intent.writeIntentId), attempts);
  assert.deepEqual(parkedIntent(database), { ...intent, version: intent.version + 2, updatedAt: clock.now().toISOString() });
  assert.deepEqual(world.events, events);
});

it.each(["complete", "missing pause", "missing rename"] as const)("requires the %s history for a pre-upgrade paused and renamed check", async history => {
  const { harness, queued, parked } = await queueHeldRecheck();
  const { clock, kernel, world } = harness;
  const runId = queued.envelope.runId;
  const events = [...world.events];
  const pauseId = randomUUID();
  const previous = vi.spyOn(checks, "queuedWriteRecheck").mockReturnValue(false);
  const rename = (() => {
    try {
      assert.equal(kernel.execute({ family: "run", type: "pause", commandId: pauseId, requestedAt: WRITE_FIXTURE_NOW,
        requestedBy: "local-operator", source: "dashboard", target: { runId, expectedVersion: queued.version } }).state, "applied");
      const paused = harness.database.authority.runs.get(runId);
      assert.ok(paused?.pause);
      assert.equal(queueEdit(kernel, paused, "bump").state, "applied");
      const bumped = harness.database.authority.runs.get(runId);
      assert.ok(bumped?.envelope.priority === "interactive");
      return queueEdit(kernel, bumped, "rename");
    } finally { previous.mockRestore(); }
  })();
  assert.equal(rename.state, "applied");
  const { database } = harness.restart();
  const current = database.authority.runs.get(runId);
  assert.ok(current?.pause?.origin === "operator");
  const service = testRunService(database, clock);
  const hidden = history === "missing pause" ? lifecycleCommandId("operator-pause", pauseId) : lifecycleCommandId("operator-rename", rename.commandId);
  const transaction = database.withAuthorityTransaction.bind(database);
  const fault = vi.spyOn(database, "withAuthorityTransaction").mockImplementation(
    <Result>(work: (repositories: AuthorityRepositories) => Result) => transaction(repositories => work({
      ...repositories, lifecycleJournal: { ...repositories.lifecycleJournal, findAuditByCommand: id =>
        history !== "complete" && id === hidden ? undefined : repositories.lifecycleJournal.findAuditByCommand(id) },
    })));
  try {
    if (history === "complete") {
      const resumed = resumeCheck(database, clock, current);
      coldPreflightRecheckPort(service).restoreColdPreflightRechecks([resumed], queued.envelope.workflow);
      assert.deepEqual(database.authority.runs.get(runId)?.lifecycle, parked.lifecycle);
      assert.equal(database.authority.runs.get(runId)?.displayName, "Synthetic preview");
    } else {
      const outcome = service.resumePaused({ commandId: randomUUID(), runId, expectedVersion: current.version });
      assert.equal(outcome.state, "refused");
      assert.deepEqual(database.authority.runs.get(runId), current);
    }
    assert.deepEqual(world.events, events);
  } finally { fault.mockRestore(); }
});

it("drains a proved ending through shutdown and settles it once after reopening", async () => {
  const harness = await roundTrip(writeFixtureSaveDescriptor, undefined, writeFixtureSaveDescriptor);
  harness.world.verifyResults.push({ state: "unknown", reason: "Read unavailable", observedAt: WRITE_FIXTURE_NOW });
  await harness.park(false);
  const runId = WRITE_FIXTURE_RUN_ID;
  const parked = harness.database.authority.runs.get(runId);
  const intent = parkedIntent(harness.database);
  assert.ok(parked?.lifecycle.state === "parked-write" && intent.status === "parked");
  const command = resolutionCommand("fail-read-back", { runId, expectedVersion: parked.version,
    writeIntentId: intent.writeIntentId, intentGeneration: intent.generation }, {});
  assert.equal(harness.kernel.execute(command).state, "applied");
  const events = [...harness.world.events];
  const audit = harness.database.authority.commandAudits.findByCommand(command.commandId);
  const { database, resume } = await shutdownAndReopen(harness, true);
  const service = testRunService(database, harness.clock, writeFixtureSaveDescriptor);
  assert.equal(database.authority.runs.get(runId)?.pause?.origin, "shutdown");
  const projection = createOperatorQueueProjection({ database, clock: harness.clock, reader: service, stateRoot: harness.profile.stateRoot, appVersion: "0.1.0",
    descriptorSetHash: parked.envelope.contractFingerprint, ledger: createTransactionHistory(database.authority),
    descriptors: { resolve: id => id === writeFixtureSaveDescriptor.id ? writeFixtureSaveDescriptor : undefined } });
  assert.equal(projection.queueSurface(runId)?.pauseControl?.command, "resume");
  resumeSystemPausedRuns(database, service);
  assert.equal(database.authority.runs.get(runId)?.pause, undefined);
  assert.deepEqual((await resume()).outcomes, []);
  const ended = database.authority.runs.get(runId);
  assert.ok(ended?.lifecycle.state === "terminal" && ended.lifecycle.outcome === "failed");
  assert.deepEqual((await resume()).outcomes, []);
  assert.deepEqual(database.authority.runs.get(runId), ended);
  assert.deepEqual(database.authority.commandAudits.findByCommand(command.commandId), audit);
  assert.deepEqual(harness.world.events, events);
});
