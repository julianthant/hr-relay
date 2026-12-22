import { reconcileStartupCrash } from "../../../../src/backend/runs/lifecycle/startup-crash-recovery.js";
import { RunRecordService, lifecycleCommandId, runContinuationPort } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { testWorkerLifetime } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { sequentialIdFactory } from "../../../support/fixtures/phase1f-run-fixtures.js";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import { createParkedWriteRoundTripTestWorld } from "../../../support/helpers/backend/parked-write-round-trip-world.js";
import {
  WRITE_FIXTURE_FOREIGN_RECEIPT, matchingWriteCommit, WRITE_FIXTURE_EID, absentProbeEvidence, ambiguousProbeVerdict, unknownProbeVerdict, WRITE_FIXTURE_RUN_ID, WRITE_FIXTURE_NODE_ID,
} from "../../../support/fixtures/write-sequencer-contracts.js";
import { oneTimeWriteDescriptor } from "../../../support/fixtures/write-sequencer-descriptors.js";
import { createTrustRunReader } from "../../../../src/backend/runs/trust/canonical-reader.js";
import { reconstructConfirmedOperation } from "../../../../src/models/events/confirmed-operation.js";

const { cleanup, roundTrip, parkedIntent, resolutionCommand } = createParkedWriteRoundTripTestWorld();
afterEach(cleanup);

async function parked() {
  const h = await roundTrip(); await h.park();
  const intent = parkedIntent(h.database);
  assert.equal(intent.status, "parked"); if (intent.status !== "parked") throw new Error("park required");
  const run = h.database.authority.runs.get(WRITE_FIXTURE_RUN_ID); assert.ok(run);
  const command = resolutionCommand("recheck-write", { runId: run.envelope.runId, expectedVersion: run.version,
    writeIntentId: intent.writeIntentId, intentGeneration: intent.generation }, {});
  return { h, intent, run, command };
}

it.each(["receipt", "callback", "readback"] as const)("parks a mismatched %s and requires matching proof on recheck", async path => {
  const commit = matchingWriteCommit(path !== "receipt");
  const descriptor = oneTimeWriteDescriptor(commit);
  const h = await roundTrip(descriptor, undefined, descriptor, commit);
  const matched = { transactionId: "T123456", documentNumber: WRITE_FIXTURE_EID };
  const changed = { ...matched, documentNumber: "10000002" };
  h.world.commitOutput = path === "readback" ? matched : changed;
  if (path !== "receipt") h.world.verifyResults.push({ state: "present", proof: path === "callback" ? matched : changed });
  assert.equal((await h.park(false)).outcomes[0]?.state, "parked-write");
  assert.equal(h.world.events.filter(event => event.startsWith("commit-click:")).length, 1);
  assert.equal(h.world.events.includes("verify"), path !== "receipt");
  const intent = parkedIntent(h.database);
  assert.ok(intent.status === "parked");
  const attempt = h.database.authority.writeAttempts.get(intent.currentAttemptId);
  assert.ok(attempt?.outcome.state === "parked");
  for (const [type, proof] of [
    ["recheck-write", changed],
    ["resolve-write-absent", { transactionId: matched.transactionId }],
    ["recheck-write", matched],
  ] as const) {
    const run = h.database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
    assert.ok(run?.lifecycle.state === "parked-write");
    const command = resolutionCommand(type, { runId: run.envelope.runId, expectedVersion: run.version,
      writeIntentId: intent.writeIntentId, intentGeneration: intent.generation }, {});
    assert.equal(h.kernel.execute(command).state, "applied");
    h.world.events.length = 0;
    h.world.probeResults.push({ state: "present", proof });
    const report = await h.resume();
    assert.deepEqual(h.world.events, ["probe"]);
    assert.deepEqual(h.database.authority.writeAttempts.listByIntent(intent.writeIntentId), [attempt]);
    const after = h.database.authority.writeIntents.get(intent.writeIntentId);
    assert.equal(after?.generation, intent.generation);
    if (proof === matched) {
      assert.equal(report.outcomes[0]?.state, "done");
      assert.ok(after?.status === "committed");
      assert.deepEqual(after.completionProof.value, matched);
    } else {
      assert.equal(report.outcomes[0]?.state, "parked-write");
      assert.ok(after?.status === "parked" && after.recheck === undefined);
      assert.deepEqual(h.database.authority.runCheckpoints.listByItem(run.envelope.workflow, run.envelope.itemId), []);
    }
  }
});

it.each([false, true])("settles a matching receipt with readback=%s", async readback => {
  const commit = matchingWriteCommit(readback);
  const descriptor = oneTimeWriteDescriptor(commit);
  const h = await roundTrip(descriptor, undefined, descriptor, commit);
  const proof = { transactionId: "T123456", documentNumber: WRITE_FIXTURE_EID };
  h.world.commitOutput = proof;
  if (readback) h.world.verifyResults.push({ state: "present", proof });
  assert.equal((await h.park(false)).outcomes[0]?.state, "done");
  const intent = parkedIntent(h.database);
  assert.ok(intent.status === "committed");
  assert.deepEqual(intent.completionProof.value, proof);
  assert.equal(h.world.events.filter(event => event.startsWith("commit-click:")).length, 1);
  assert.equal(h.world.events.includes("verify"), readback);
});

describe("parked write read-only recheck", () => {
  it("queues the audited request, then settles read proof and continues without another write", async () => {
    const { h, intent, run, command } = await parked();
    const attempt = h.database.authority.writeAttempts.get(intent.currentAttemptId);
    assert.equal(h.kernel.execute(command).state, "applied");
    assert.equal(h.database.authority.runs.get(run.envelope.runId)?.envelope.startAt, WRITE_FIXTURE_NODE_ID);
    const requested = h.database.authority.writeIntents.get(intent.writeIntentId);
    assert.ok(requested?.status === "parked" && requested.recheck?.commandId === command.commandId);
    h.world.events.length = 0;
    h.world.probeResults.push({ state: "present", proof: { transactionId: "T998877" } });
    const report = await h.resume();
    assert.equal(report.outcomes[0]?.state, "done");
    const settled = h.database.authority.writeIntents.get(intent.writeIntentId);
    assert.ok(settled?.status === "committed");
    assert.deepEqual(settled.completionProof.value, { transactionId: "T998877" });
    assert.deepEqual(h.database.authority.writeAttempts.get(intent.currentAttemptId), attempt);
    assert.equal(h.database.authority.writeAttempts.listByIntent(intent.writeIntentId).length, 1);
    assert.equal(h.world.events.some(event => /prepare|stage|fence|commit-click/u.test(event)), false);
    const canonical = createTrustRunReader(h.database, h.clock).read(run.envelope.runId);
    assert.equal(canonical.state, "present");
    const confirmed = h.database.authority.timelineEvents.page({ runId: run.envelope.runId, limit: 100 })
      .find(event => event.payload.kind === "operation-confirmed");
    assert.ok(confirmed);
    const restored = reconstructConfirmedOperation(h.database.authority, confirmed);
    assert.equal(restored.ledger.proofSource, "recovery-probe");
    assert.throws(() => reconstructConfirmedOperation({
      ...h.database.authority, runCheckpoints: { get: () => undefined },
    }, confirmed), /confirmed-history-checkpoint-missing/u);
    assert.equal(h.kernel.execute(command).state, "already-applied");
  });

  it.each(["absent", "ambiguous", "unknown", "throws"] as const)("re-parks %s without granting retry authority", async state => {
    const { h, intent, command } = await parked();
    assert.equal(h.kernel.execute(command).state, "applied");
    h.world.events.length = 0;
    if (state === "throws") h.world.probeResults.push(new Error("read failed"));
    else h.world.probeResults.push(state === "absent" ? absentProbeEvidence(h.clock.now().toISOString())
      : state === "ambiguous" ? ambiguousProbeVerdict(h.clock.now().toISOString()) : unknownProbeVerdict(h.clock.now().toISOString()));
    const report = await h.resume();
    assert.equal(report.outcomes[0]?.state, "parked-write");
    const after = h.database.authority.writeIntents.get(intent.writeIntentId);
    assert.ok(after?.status === "parked"); assert.equal(after.recheck, undefined);
    assert.equal(after.generation, intent.generation); assert.ok(after.version > intent.version);
    assert.equal(h.database.authority.writeAttempts.listByIntent(intent.writeIntentId).length, 1);
    assert.equal(h.world.events.some(event => /prepare|stage|fence|commit-click/u.test(event)), false);
    assert.equal(h.database.authority.runs.get(WRITE_FIXTURE_RUN_ID)?.lifecycle.state, "parked-write");
  });

  it.each(["recheck-write", "resolve-write-absent"] as const)("keeps the write parked when %s finds a record the attempt did not make", async type => {
    const { h, intent, run } = await parked();
    const command = resolutionCommand(type, { runId: run.envelope.runId, expectedVersion: run.version,
      writeIntentId: intent.writeIntentId, intentGeneration: intent.generation }, {});
    assert.equal(h.kernel.execute(command).state, "applied");
    h.world.events.length = 0;
    h.world.probeResults.push({ state: "present", proof: { transactionId: WRITE_FIXTURE_FOREIGN_RECEIPT } });
    assert.equal((await h.resume()).outcomes[0]?.state, "parked-write");
    const after = h.database.authority.writeIntents.get(intent.writeIntentId);
    assert.ok(after?.status === "parked" && after.recheck === undefined);
    assert.equal(after.generation, intent.generation);
    assert.deepEqual(h.world.events, ["probe"]);
  });

  it("refuses a parked continuation without the exact admitted recheck", async () => {
    const { h, intent, run, command } = await parked();
    const service = new RunRecordService({ database: h.database, clock: h.clock, ids: sequentialIdFactory("f"), publishQueued: () => {} });
    const port = runContinuationPort(service);
    const generation = h.database.getMeta().authorityGeneration;
    assert.throws(() => port.transition({ commandId: lifecycleCommandId("write-recheck", command.commandId), runId: run.envelope.runId,
      expectedVersion: run.version, lifecycle: { state: "queued" }, startAt: WRITE_FIXTURE_NODE_ID,
      writeResolution: { kind: "recheck", commandId: command.commandId, writeIntentId: intent.writeIntentId,
        generation: intent.generation, writeAttemptId: intent.currentAttemptId, bindingProofDigest: intent.bindingProofDigest } }), /binding-mismatch/u);
    assert.equal(h.database.getMeta().authorityGeneration, generation);
  });

  for (const mode of ["canonical", "startup"] as const) {
    it.each(["claimed", "validating", "running"] as const)(`${mode} crash recovery permits a fresh Saved answer after a lost %s recheck`, async state => {
      const { h, intent, run, command } = await parked();
      assert.equal(h.kernel.execute(command).state, "applied");
      const worker = testWorkerLifetime(h.database, run.envelope.workflow, 1);
      const claimed = h.database.authority.runs.claimNext({ workflow: run.envelope.workflow, workerId: worker.workerId,
        now: h.clock.now().toISOString() });
      assert.equal(claimed.state, "claimed"); if (claimed.state !== "claimed") throw new Error("claim required");
      const claim = { workerId: worker.workerId, claimGeneration: claimed.run.claimGeneration };
      let current = claimed.run;
      for (const phase of state === "claimed" ? [] : state === "validating" ? ["validating"] as const : ["validating", "running"] as const) {
        const next = h.database.authority.runs.transition({ runId: run.envelope.runId, expectedVersion: current.version,
          claim, lifecycle: { ...claimed.run.lifecycle, state: phase }, now: h.clock.now().toISOString() });
        assert.equal(next.state, "applied"); if (next.state !== "applied") throw new Error("transition required");
        current = next.run;
      }
      const attempt = h.database.authority.writeAttempts.get(intent.currentAttemptId);
      const interruptedIntent = h.database.authority.writeIntents.get(intent.writeIntentId);
      assert.ok(interruptedIntent?.status === "parked" && interruptedIntent.recheck?.commandId === command.commandId);
      const lock = h.profile.lifetime;
      const service = new RunRecordService({ database: h.database, clock: h.clock, ids: sequentialIdFactory("f"), publishQueued: () => {} });
      if (mode === "canonical") {
        const outcome = service.recoverCrash({ commandId: lifecycleCommandId("lost-recheck", { runId: run.envelope.runId, version: current.version }),
          runId: run.envelope.runId, expectedVersion: current.version, claim,
          now: h.clock.now().toISOString() }, lock);
        assert.equal(outcome.state, "applied");
      } else reconcileStartupCrash({ machine: h.profile.machine, admission: h.profile.admission, database: h.database,
        clock: h.clock, lifecycle: service, lock });
      const recovered = h.database.authority.writeIntents.get(intent.writeIntentId);
      assert.ok(recovered?.status === "parked" && recovered.recheck === undefined);
      const { recheck: _request, version, updatedAt: _updated, message: _message, authorityReason: _reason, ...original } = interruptedIntent;
      const { version: recoveredVersion, updatedAt: _recoveredAt, message: _recoveredMessage, authorityReason: _recoveredReason, ...retained } = recovered;
      assert.equal(recoveredVersion, version + 1);
      assert.deepEqual(retained, original);
      assert.deepEqual(h.database.authority.writeAttempts.get(intent.currentAttemptId), attempt);
      const parkedRun = h.database.authority.runs.get(run.envelope.runId);
      assert.ok(parkedRun?.lifecycle.state === "parked-write");
      const fresh = resolutionCommand("recheck-write", { ...command.target, expectedVersion: parkedRun.version }, {});
      assert.equal(h.kernel.execute(fresh).state, "applied");
      h.world.events.length = 0;
      h.world.probeResults.push({ state: "present", proof: { transactionId: "T998877" } });
      assert.equal((await h.resume()).outcomes[0]?.state, "done");
      assert.deepEqual(h.world.events, ["probe"]);
      assert.equal(h.database.authority.writeIntents.get(intent.writeIntentId)?.status, "committed");
    });
  }

  it("refuses stale versions, generations, unsupported transaction IDs and operator proof", async () => {
    const { h, intent, run, command } = await parked();
    assert.equal(h.kernel.execute({ ...command, commandId: "eeeeeeee-0013-4000-8000-001300000001", target: { ...command.target, expectedVersion: run.version + 1 } }).state, "conflict");
    assert.equal(h.kernel.execute({ ...command, commandId: "eeeeeeee-0013-4000-8000-001300000002", target: { ...command.target, intentGeneration: intent.generation + 1 } }).state, "rejected");
    assert.equal(h.kernel.execute({ ...command, commandId: "eeeeeeee-0013-4000-8000-001300000003", payload: { ...command.payload, transactionId: "T998877" } }).state, "rejected");
    assert.throws(() => h.kernel.execute({ ...command, commandId: "eeeeeeee-0013-4000-8000-001300000004", payload: { ...command.payload, proof: { schemaHash: "a".repeat(64), value: {} } } }));
    assert.equal(h.database.authority.writeIntents.get(intent.writeIntentId)?.status, "parked");
    assert.equal(h.kernel.execute(command).state, "applied");
    assert.equal(h.kernel.execute({ ...command, commandId: "dddddddd-1234-4000-8000-123400000000", target: { ...command.target, expectedVersion: run.version + 1 } }).state, "rejected");
  });
});
