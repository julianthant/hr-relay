import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import { settledOperatorSaveDecision } from "../../../../src/backend/runs/decisions/decision-answer.js";
import { requireLifecycleApplied } from "../../../../src/backend/runs/lifecycle/run-lifecycle-outcome.js";
import { defineTaskContract } from "../../../../src/models/task/task-contract.js";
import { deriveSchemaHash } from "../../../../src/models/validation/schema-bound-value.js";
import { deriveIdempotencyKeyDigest, WriteIntentRecordSchema } from "../../../../src/rules/write-safety/write-safety.js";
import { testRunService } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import {
  absentProbeEvidence, matchingWriteCommit, unknownProbeVerdict, WRITE_FIXTURE_EID, WRITE_FIXTURE_NOW, WRITE_FIXTURE_RUN_ID,
} from "../../../support/fixtures/write-sequencer-contracts.js";
import { prerequisiteWriteFixture } from "../../../support/fixtures/write-prerequisite-fixtures.js";
import { createTypedRecheckWorld, termination, TYPED_RECEIPT } from "../../../support/helpers/backend/typed-recheck-world.js";
import { createParkedWriteRoundTripTestWorld } from "../../../support/helpers/backend/parked-write-round-trip-world.js";

const { cleanup, roundTrip, parkedIntent, resolutionCommand } = createParkedWriteRoundTripTestWorld();
const receipt = { transactionId: "T123456", documentNumber: WRITE_FIXTURE_EID };
const OTHER_EID = "10000002";
const OTHER_KEY = "write-fixture:other-record";
const { typedRecheck, answerSaved, cleanup: disposeCompositions } = createTypedRecheckWorld();
afterEach(async () => {
  await disposeCompositions();
  await cleanup();
});

function unattributedCommit(afterRead: () => void = () => undefined) {
  const { id, title, effect, input, output, errorCodes, subject, scenarios, writeSafety, example } = matchingWriteCommit(false);
  const { completion, idempotency, matchesRetainedProof } = writeSafety;
  return defineTaskContract({ id, title, effect, input, output, errorCodes, subject, scenarios, example,
    writeSafety: { completion, idempotency, matchesRetainedProof: (request, proof) => {
      afterRead();
      return matchesRetainedProof?.(request, proof) === true;
    } } });
}

async function parkedWorld(afterRead?: () => void) {
  const source = { eid: String(WRITE_FIXTURE_EID) };
  const commit = unattributedCommit(afterRead);
  const { descriptor } = prerequisiteWriteFixture("always-rerun", () => source.eid, commit);
  const h = await roundTrip(descriptor, undefined, descriptor, commit);
  assert.equal((await h.park()).outcomes[0]?.state, "parked-write");
  const original = parkedIntent(h.database);
  assert.ok(original.status === "parked");
  const request = (saved = true) => {
    const run = h.database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
    assert.ok(run);
    const command = resolutionCommand("recheck-write", { runId: run.envelope.runId, expectedVersion: run.version,
      writeIntentId: original.writeIntentId, intentGeneration: original.generation }, {});
    const plain = { ...command, payload: { occurrenceKeyDigest: original.idempotencyKeyDigest } };
    assert.equal(h.kernel.execute(saved ? command : plain).state, "applied");
    h.world.events.length = 0;
  };
  const assertHeld = () => {
    const held = parkedIntent(h.database);
    assert.ok(held.status === "parked" && held.recheck === undefined);
    assert.equal(held.generation, original.generation);
    assert.equal(h.database.authority.writeAttempts.listByIntent(original.writeIntentId).length, 1);
    assert.equal(h.world.events.some(event => /prepare|stage|fence|commit-click/u.test(event)), false);
    return held;
  };
  return { h, source, original, request, assertHeld };
}

type World = Awaited<ReturnType<typeof parkedWorld>>;

function recordObserved({ h, original }: World) {
  const { completion } = unattributedCommit().writeSafety;
  assert.equal(h.database.authority.writeIntents.recordObservedPresent(WriteIntentRecordSchema.parse({
    writeIntentId: "90000000-0000-4000-8000-000000000001", workflowId: original.workflowId, itemId: original.itemId,
    taskId: original.taskId, system: original.system, idempotencyKey: OTHER_KEY,
    idempotencyKeyDigest: deriveIdempotencyKeyDigest(original.system, OTHER_KEY), generation: 1, status: "observed-present",
    observedProof: { schemaHash: deriveSchemaHash(completion.proofSchema, "output"), value: receipt },
    observedAt: WRITE_FIXTURE_NOW, version: 1, createdAt: WRITE_FIXTURE_NOW, updatedAt: WRITE_FIXTURE_NOW,
  })).state, "recorded-observed-present");
}

function requestStop({ h }: World) {
  const current = h.database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
  assert.ok(current);
  requireLifecycleApplied(testRunService(h.database, h.clock).transition({
    commandId: "90000000-0000-4000-8000-000000000002", runId: WRITE_FIXTURE_RUN_ID, expectedVersion: current.version,
    lifecycle: { state: "terminal", outcome: "cancelled", endedAt: h.clock.now().toISOString() },
  }));
}

describe("the operator's Saved answer", () => {
  it("settles one matching record as the operator's confirmation and submits nothing", async () => {
    const { h, original, request } = await parkedWorld();
    request();
    h.world.probeResults.push({ state: "present", proof: receipt });

    assert.equal((await h.resume()).outcomes[0]?.state, "done");

    const settled = parkedIntent(h.database);
    assert.ok(settled.status === "committed");
    assert.equal(settled.generation, original.generation);
    const { authority } = h.database;
    const publication = authority.writeIntents.getPublication(original.writeIntentId);
    assert.equal(publication?.ledger.proofSource, "operator-attestation");
    assert.ok(publication.checkpoint.provenance.every(({ source }) => source === "operator"));
    const command = authority.commands.get(settled.resolution?.commandId ?? "");
    assert.ok(command?.type === "recheck-write" && command.payload.operatorConfirmedSaved === true);
    assert.equal(authority.writeAttempts.listByIntent(original.writeIntentId)[0]?.outcome.state, "parked");
    assert.equal(h.world.events.some(event => event.startsWith("commit-click")), false);
  });

  it("never settles a match when the command carries no Saved answer", async () => {
    const { h, request, assertHeld } = await parkedWorld();
    request(false);
    h.world.probeResults.push({ state: "present", proof: receipt });
    assert.equal((await h.resume()).outcomes[0]?.state, "parked-write");
    assertHeld();
  });

  it.each([
    ["none", () => absentProbeEvidence(WRITE_FIXTURE_NOW)],
    ["several", () => ({ state: "ambiguous", matches: 2, observedAt: WRITE_FIXTURE_NOW, queryDigest: "a".repeat(64),
      evidence: ["observation:90000000-0000-4000-8000-000000000003", "observation:90000000-0000-4000-8000-000000000004"] })],
    ["an unclear read", () => unknownProbeVerdict(WRITE_FIXTURE_NOW)],
    ["a conflicting record", () => ({ state: "present", proof: { ...receipt, documentNumber: OTHER_EID } })],
    ["an unreadable record", () => ({ state: "present", proof: {} })],
  ] as const)("keeps the write parked when Relay finds %s", async (_case, verdict) => {
    const { h, request, assertHeld } = await parkedWorld();
    request();
    h.world.probeResults.push(verdict());
    assert.equal((await h.resume()).outcomes[0]?.state, "parked-write");
    assertHeld();
  });

  it("reads nothing when the original input cannot be confirmed", async () => {
    const { h, source, request, assertHeld } = await parkedWorld();
    source.eid = OTHER_EID;
    request();
    h.world.probeResults.push({ state: "present", proof: receipt });
    assert.equal((await h.resume()).outcomes[0]?.state, "parked-write");
    assert.equal(h.world.probeResults.length, 1);
    assert.equal(assertHeld().message, "Relay could not confirm what the original attempt tried to write, so it did not check. The write stays parked.");
  });

  it("keeps the write parked when the record already belongs to another write", async () => {
    const world = await parkedWorld();
    recordObserved(world);
    world.request();
    world.h.world.probeResults.push({ state: "present", proof: receipt });
    assert.equal((await world.h.resume()).outcomes[0]?.state, "parked-write");
    assert.equal(world.assertHeld().message, "Relay found a matching record, but it already belongs to another saved write. The write stays parked.");
  });

  it("keeps the write parked when an earlier step had already read the record", async () => {
    const { h, original, request, assertHeld } = await parkedWorld();
    const { runCheckpoints } = h.database.authority;
    const earlier = runCheckpoints.listByItem(original.workflowId, original.itemId).find(({ nodeId }) => nodeId === "confirmed");
    assert.ok(earlier);
    assert.equal(runCheckpoints.insert({ ...earlier, nodeId: "earlier-read",
      output: { ...earlier.output, value: { rows: [{ transactionId: receipt.transactionId }] } } }).state, "inserted");
    request();
    h.world.probeResults.push({ state: "present", proof: receipt });
    assert.equal((await h.resume()).outcomes[0]?.state, "parked-write");
    assert.equal(assertHeld().message, "Relay found a matching record, but it existed before this write was sent. The write stays parked.");
  });

  it("refuses a termination's Saved answer without its transaction ID", async () => {
    const { state, intent, original } = await answerSaved({ operatorConfirmedSaved: true });
    assert.equal(state, "rejected");
    assert.deepEqual(intent, original);
  });

  it("keeps a termination parked when an older command names the exact ID without the Saved answer", async () => {
    const { h, intent, settled } = await typedRecheck([termination()], { answer: { transactionId: TYPED_RECEIPT.transactionId } });
    assert.ok("error" in settled);
    assert.equal(h.database.authority.writeIntents.get(intent.writeIntentId)?.status, "parked");
  });

  it("parks when Stop lands after the read and before the answer is recorded", async () => {
    const world: World = await parkedWorld(() => { requestStop(world); });
    world.request();
    world.h.world.probeResults.push({ state: "present", proof: receipt });
    await world.h.resume();
    assert.notEqual(parkedIntent(world.h.database).status, "committed");
    assert.equal(world.h.world.events.some(event => event.startsWith("commit-click")), false);
  });

  it("serves the answer as the operator's confirmation", async () => {
    const { h, request } = await parkedWorld();
    request();
    h.world.probeResults.push({ state: "present", proof: receipt });
    await h.resume();
    const run = h.database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
    assert.ok(run);
    const decision = settledOperatorSaveDecision(h.database.authority, run, () => "Operator");
    assert.deepEqual(decision?.answer?.actor, { kind: "person", name: "Operator" });
    assert.equal(decision.options[0]?.hint, "Confirmed by the operator. Relay found one matching record but did not prove that this run made it.");
  });
});
