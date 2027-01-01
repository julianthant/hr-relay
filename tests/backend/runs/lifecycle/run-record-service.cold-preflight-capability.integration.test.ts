import assert from "node:assert/strict";
import { afterEach, it } from "vitest";
import { coldPreflightRecheckPort, lifecycleCommandId } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { testRunService } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { WRITE_FIXTURE_RUN_ID } from "../../../support/fixtures/write-sequencer-contracts.js";
import { writeFixtureDescriptor } from "../../../support/fixtures/write-sequencer-descriptors.js";
import { createParkedWriteRoundTripTestWorld } from "../../../support/helpers/backend/parked-write-round-trip-world.js";

const { cleanup, roundTrip, parkedIntent, resolutionCommand } = createParkedWriteRoundTripTestWorld();
afterEach(cleanup);

it("cold preflight capability restores once with one generation and no external writes", async () => {
  const harness = await roundTrip(writeFixtureDescriptor, undefined, writeFixtureDescriptor);
  const { database, clock, kernel, world } = harness;
  await harness.park(true);
  const { runs, writeAttempts, lifecycleJournal, commandAudits, timelineEvents } = database.authority;
  const parked = runs.get(WRITE_FIXTURE_RUN_ID);
  const intent = parkedIntent(database);
  assert.ok(parked?.lifecycle.state === "parked-write" && intent.status === "parked");
  const command = resolutionCommand("recheck-write", {
    runId: WRITE_FIXTURE_RUN_ID, expectedVersion: parked.version,
    writeIntentId: intent.writeIntentId, intentGeneration: intent.generation,
  }, {});
  assert.equal(kernel.execute(command).state, "applied");
  const queued = runs.get(WRITE_FIXTURE_RUN_ID);
  assert.ok(queued?.lifecycle.state === "queued");
  const pending = parkedIntent(database);
  assert.ok(pending.status === "parked" && pending.recheck);
  const attempts = writeAttempts.listByIntent(intent.writeIntentId);
  const events = [...world.events];
  const timeline = timelineEvents.page({ runId: WRITE_FIXTURE_RUN_ID });
  const audit = commandAudits.findByCommand(command.commandId);
  const continuationId = lifecycleCommandId("write-recheck", command.commandId);
  const continuation = lifecycleJournal.getCommand(continuationId);
  assert.ok(audit && continuation);
  const service = testRunService(database, clock, writeFixtureDescriptor);
  const generation = database.getMeta().authorityGeneration;
  const port = coldPreflightRecheckPort(service);
  assert.equal(database.getMeta().authorityGeneration, generation);
  assert.equal(Object.isFrozen(port), true);
  assert.deepEqual(Object.keys(port), ["restoreColdPreflightRechecks"]);
  const restoreId = lifecycleCommandId("held-write-recheck", { runId: WRITE_FIXTURE_RUN_ID, version: queued.version });

  assert.equal(port.restoreColdPreflightRechecks([parked], writeFixtureDescriptor.id), false);
  assert.equal(database.getMeta().authorityGeneration, generation);
  assert.deepEqual(runs.get(WRITE_FIXTURE_RUN_ID), queued);
  assert.deepEqual(parkedIntent(database), pending);
  assert.equal(lifecycleJournal.getCommand(restoreId), undefined);
  assert.equal(lifecycleJournal.findAuditByCommand(restoreId), undefined);

  assert.equal(port.restoreColdPreflightRechecks([queued], writeFixtureDescriptor.id), true);
  assert.equal(database.getMeta().authorityGeneration, generation + 1);
  const restored = runs.get(WRITE_FIXTURE_RUN_ID);
  assert.ok(restored?.lifecycle.state === "parked-write");
  assert.deepEqual(restored.lifecycle, parked.lifecycle);
  assert.deepEqual(restored.envelope, queued.envelope);
  assert.equal(restored.claimGeneration, queued.claimGeneration);
  assert.equal(restored.version, queued.version + 1);
  const retained = parkedIntent(database);
  assert.ok(retained.status === "parked");
  assert.equal(retained.recheck, undefined);
  assert.equal(retained.version, pending.version + 1);
  assert.equal(retained.generation, pending.generation);
  assert.equal(retained.currentAttemptId, pending.currentAttemptId);
  assert.equal(retained.bindingProofDigest, pending.bindingProofDigest);
  assert.equal(retained.idempotencyKeyDigest, pending.idempotencyKeyDigest);
  const restore = lifecycleJournal.getCommand(restoreId);
  const restoreAudit = lifecycleJournal.findAuditByCommand(restoreId);
  assert.ok(restore && restoreAudit);

  for (const candidate of [queued, restored]) {
    assert.equal(port.restoreColdPreflightRechecks([candidate], writeFixtureDescriptor.id), false);
    assert.equal(database.getMeta().authorityGeneration, generation + 1);
    assert.deepEqual(runs.get(WRITE_FIXTURE_RUN_ID), restored);
    assert.deepEqual(parkedIntent(database), retained);
    assert.deepEqual(lifecycleJournal.getCommand(restoreId), restore);
    assert.deepEqual(lifecycleJournal.findAuditByCommand(restoreId), restoreAudit);
  }
  assert.deepEqual(writeAttempts.listByIntent(intent.writeIntentId), attempts);
  assert.deepEqual(commandAudits.findByCommand(command.commandId), audit);
  assert.deepEqual(lifecycleJournal.getCommand(continuationId), continuation);
  assert.deepEqual(timelineEvents.page({ runId: WRITE_FIXTURE_RUN_ID }), timeline);
  assert.deepEqual(world.events, events);
});
