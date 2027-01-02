import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it, vi } from "vitest";
import * as buildId from "../../../../src/backend/runtime/build-id.js";
import { runClaim } from "../../../../src/models/run/record.js";
import { settledSaveDecisions } from "../../../../src/backend/runs/decisions/decision-answer.js";
import { requireLifecycleApplied } from "../../../../src/backend/runs/lifecycle/run-lifecycle-outcome.js";
import { reconcileStartupCrash } from "../../../../src/backend/runs/lifecycle/startup-crash-recovery.js";
import { composeProfileActivity } from "../../../../src/backend/profiles/profile-runtime.js";
import { savedObservationSource, type SavedRecordIdentity } from "../../../../src/models/task/write-safety.js";
import { defineTaskContract } from "../../../../src/models/task/task-contract.js";
import { observationLeafPaths } from "../../../../src/models/events/data-observation-origin.js";
import { deriveSchemaHash } from "../../../../src/models/validation/schema-bound-value.js";
import { FingerprintSchema, LOCAL_OPERATOR_ACTOR_ID, PositiveIntSchema } from "../../../../src/rules/identity/ids.js";
import { deriveIdempotencyKeyDigest, WriteIntentRecordSchema } from "../../../../src/rules/write-safety/write-safety.js";
import { savedAnswerFenceRefusal } from "../../../../src/rules/write-safety/parked-resolution.js";
import { testRunService } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import {
  absentProbeEvidence, matchingWriteCommit, WriteFixtureProofSchema, unknownProbeVerdict, WRITE_FIXTURE_EID, WRITE_FIXTURE_NOW, WRITE_FIXTURE_RUN_ID, WRITE_FIXTURE_WORKER_ID,
} from "../../../support/fixtures/write-sequencer-contracts.js";
import { prerequisiteWriteFixture } from "../../../support/fixtures/write-prerequisite-fixtures.js";
import { writeFixtureSaveDescriptor } from "../../../support/fixtures/write-sequencer-descriptors.js";
import { createTypedRecheckWorld, termination, TYPED_RECEIPT } from "../../../support/helpers/backend/typed-recheck-world.js";
import { reachedHooks } from "../../../support/helpers/backend/reached-hooks.js";
import { editOpenStore, editStoredProof } from "../../../support/helpers/backend/stored-proof-edit.js";
import { createParkedWriteRoundTripTestWorld } from "../../../support/helpers/backend/parked-write-round-trip-world.js";

const { cleanup, roundTrip, parkedIntent, resolutionCommand } = createParkedWriteRoundTripTestWorld();
const receipt = { transactionId: "T123456", documentNumber: WRITE_FIXTURE_EID };
const OTHER_EID = "10000002";
const OTHER_KEY = "write-fixture:other-record";
const { typedRecheck, answerSaved, cleanup: disposeCompositions } = createTypedRecheckWorld();
const { hook, assertReached } = reachedHooks();
afterEach(async () => {
  try {
    await disposeCompositions();
    await cleanup();
  } finally {
    assertReached();
  }
});

function identifyReceipt(proof: ReturnType<typeof WriteFixtureProofSchema.parse>): SavedRecordIdentity {
  return ["ucpath", "synthetic-write", proof.documentNumber ?? "", proof.transactionId];
}

function unattributedCommit(afterRead: () => void = () => undefined, optedIn = true) {
  const { id, title, effect, input, output, errorCodes, subject, scenarios, writeSafety, example } = matchingWriteCommit(false);
  const { completion, idempotency, matchesRetainedProof } = writeSafety;
  return defineTaskContract({ id, title, effect, launch: { state: "live" }, input, output, errorCodes, subject, scenarios, example,
    writeSafety: { completion, idempotency, ...(optedIn ? { savedRecovery: {
      membership: "complete-and-stable", identify: identifyReceipt, observations: [
        savedObservationSource(WriteFixtureProofSchema, proof => [identifyReceipt(proof)]),
      ],
    } } : {}), matchesRetainedProof: (request, proof) => {
      afterRead();
      return matchesRetainedProof?.(request, proof) === true;
    } } });
}

async function parkedWorld(afterRead?: () => void, optedIn = true, replay: "checkpoint" | "always-rerun" = "always-rerun",
  park = (h: Awaited<ReturnType<typeof roundTrip>>) => h.park()) {
  const commit = unattributedCommit(afterRead, optedIn);
  const { descriptor } = prerequisiteWriteFixture(replay, () => String(WRITE_FIXTURE_EID), commit);
  const h = await roundTrip(descriptor, undefined, descriptor, commit);
  assert.equal((await park(h)).outcomes[0]?.state, "parked-write");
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
  return { h, original, request, assertHeld };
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

  it("keeps a write from an earlier build parked and records why Saved cannot confirm it", async () => {
    const { h, request, assertHeld } = await parkedWorld();
    request();
    const updatedBuild = vi.spyOn(buildId, "currentBuildId").mockReturnValue(FingerprintSchema.parse("b".repeat(64)));
    try {
      assert.equal((await h.resume()).outcomes[0]?.state, "parked-write");
      const held = assertHeld();
      assert.deepEqual(h.world.events, []);
      assert.equal(held.message, "Saved cannot confirm a write parked by an earlier Relay build.");
    } finally {
      updatedBuild.mockRestore();
    }
  });

  it.each(["Saved", "Not saved"] as const)("settles %s when the worker renews its claim during the read", async answer => {
    const { h, original, request } = await parkedWorld();
    if (answer === "Saved") request();
    else {
      const run = h.database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
      assert.ok(run);
      assert.equal(h.kernel.execute(resolutionCommand("resolve-write-absent", { runId: run.envelope.runId,
        expectedVersion: run.version, writeIntentId: original.writeIntentId, intentGeneration: original.generation }, {})).state, "applied");
      delete h.world.commitThrows;
      h.world.commitOutput = receipt;
    }
    h.world.events.length = 0;
    h.world.onProbe = hook("the renewed claim", () => {
      const run = h.database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
      assert.ok(run);
      const claim = runClaim(run);
      assert.ok(claim);
      const { workerId, claimGeneration } = claim;
      const renewal = h.database.authority.runs.renewClaim({ runId: run.envelope.runId, claim: { workerId, claimGeneration }, now: h.clock.now().toISOString() });
      assert.equal(renewal.state, "renewed");
    });
    h.world.probeResults.push(answer === "Saved" ? { state: "present", proof: receipt } : absentProbeEvidence(WRITE_FIXTURE_NOW));
    assert.equal((await h.resume()).outcomes[0]?.state, "done");
    const settled = parkedIntent(h.database);
    assert.equal(settled.status, "committed");
    assert.equal(settled.generation, answer === "Saved" ? 1 : 2);
    assert.equal(h.world.events.filter(event => event.startsWith("commit-click:")).length, answer === "Saved" ? 0 : 1);
  });

  it("refuses an unproved retry settlement without changing the parked intent", async () => {
    const { h, original } = await parkedWorld();
    const request = { writeIntentId: original.writeIntentId, generation: original.generation, expectedVersion: original.version, now: WRITE_FIXTURE_NOW };
    const intents = h.database.authority.writeIntents;
    for (const state of ["unknown", "safe-to-retry", "operator-confirmed-absent"]) {
      assert.throws(() => intents.settleRetryable({ ...request, settlement: { state, writeIntentId: original.writeIntentId, generation: original.generation } }));
      assert.deepEqual(intents.get(original.writeIntentId), original);
    }
  });

  it("keeps a contract without the staff-check opt-in parked when its Saved answer has no present read", async () => {
    const { h, request, assertHeld } = await parkedWorld();
    request();
    h.world.probeResults.push(unknownProbeVerdict(WRITE_FIXTURE_NOW));
    assert.equal((await h.resume()).outcomes[0]?.state, "parked-write");
    assertHeld();
    assert.equal(h.database.authority.writeIntents.getPublication(parkedIntent(h.database).writeIntentId), undefined);
  });

  it("leaves a contract without Saved opt-in parked before a fresh read", async () => {
    const { h, request, assertHeld } = await parkedWorld(undefined, false);
    request();
    h.world.probeResults.push({ state: "present", proof: receipt });
    assert.equal((await h.resume()).outcomes[0]?.state, "parked-write");
    assert.equal(h.world.probeResults.length, 1);
    assert.match(assertHeld().message, /cannot confirm this write from its read/u);
  });

  it.each([
    [2, "always", false, /fenced again/u],
    [1, "always", true, /source-bound repeat/u],
    [1, "on-retry", false, /without a complete pre-write read/u],
  ] as const)("refuses fence generation %s, policy %s, source-bound %s when absence is unproved", async (generation, probePolicy, sourceBound, reason) => {
    const { original } = await parkedWorld();
    const refusal = savedAnswerFenceRefusal({ writeSafety: unattributedCommit().writeSafety,
      intent: { ...original, generation: PositiveIntSchema.parse(generation) }, probePolicy, sourceBound });
    assert.ok(refusal !== undefined);
    assert.match(refusal, reason);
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
    const { h, request, assertHeld } = await parkedWorld(undefined, true, "checkpoint", owner => {
      const lose = hook("the substituted earlier result", () => {
        const original = parkedIntent(owner.database);
        const checkpoints = owner.database.authority.runCheckpoints;
        const earlier = checkpoints.listByItem(original.workflowId, original.itemId).find(({ nodeId }) => nodeId === "eligible");
        assert.ok(earlier);
        assert.equal(checkpoints.insert({ ...earlier, claimGeneration: earlier.claimGeneration + 1,
          output: { ...earlier.output, value: { eid: OTHER_EID } } }).state, "inserted");
      }, "Save response lost");
      owner.world.afterCommitClickBeforeTaskSettlement = async () => { lose(); };
      return owner.park(false);
    });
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
    const origin = earlier.observationOrigins?.[0]?.origin;
    assert.ok(origin);
    assert.equal(runCheckpoints.insert({ ...earlier, nodeId: "earlier-read",
      output: { schemaHash: deriveSchemaHash(WriteFixtureProofSchema, "output"), value: receipt },
      observationOrigins: observationLeafPaths(receipt).map(path => ({
        path, origin: { ...origin, nodeId: "earlier-read", field: String(path[0]), path: [] },
      })),
    }).state, "inserted");
    request();
    h.world.probeResults.push({ state: "present", proof: receipt });
    assert.equal((await h.resume()).outcomes[0]?.state, "parked-write");
    assert.equal(assertHeld().message, "Relay found a record indistinguishable from one it read before this write was sent. The write stays parked.");
  });

  it("admits six digits but never records or schedules a five-digit termination recheck", async () => {
    const short = await answerSaved({ operatorConfirmedSaved: true, transactionId: "T12345" });
    assert.equal(short.state, "rejected");
    assert.equal(short.recorded, undefined);
    assert.deepEqual(short.intent, short.original);
    const valid = await answerSaved({ operatorConfirmedSaved: true, transactionId: "T123456" });
    assert.equal(valid.state, "applied");
    assert.ok(valid.intent?.status === "parked");
    assert.equal(valid.intent.recheck?.transactionId, "T123456");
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
    const decision = settledSaveDecisions(h.database.authority, run, () => "Operator")[0]?.decision;
    assert.ok(decision);
    assert.deepEqual(decision.answer?.actor, { kind: "person", name: "Operator" });
    assert.equal(decision.options[0]?.hint, "Confirmed by the operator. Relay found one matching record but did not prove that this run made it.");
  });
});

function stopWrite(h: World["h"], commandId: string = randomUUID()): void {
  const run = h.database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
  assert.ok(run);
  const stop = h.kernel.execute({ commandId, requestedAt: WRITE_FIXTURE_NOW, requestedBy: "local-operator", source: "dashboard",
    family: "run", type: "cancel", target: { runId: run.envelope.runId, expectedVersion: run.version } });
  assert.equal(stop.state, "applied");
}

function parkWithStop(stopId: string) {
  return (h: World["h"]) => {
    const lose = hook("Stop during the original save", () => { stopWrite(h, stopId); }, "Save response lost");
    h.world.afterCommitClickBeforeTaskSettlement = async () => { lose(); };
    return h.park(false);
  };
}

describe("an unresolved write after a stop", () => {
  it.each(["Check again", "Saved", "Not saved"] as const)("claims and acts on %s after the original save was stopped", async answer => {
    const stopId = randomUUID();
    const { h, original } = await parkedWorld(undefined, true, "always-rerun", parkWithStop(stopId));
    assert.equal(h.world.events.filter(event => event.startsWith("commit-click:")).length, 1);
    const run = h.database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
    assert.ok(run?.lifecycle.state === "parked-write" && run.cancelRequested === true);
    const command = resolutionCommand(answer === "Not saved" ? "resolve-write-absent" : "recheck-write", {
      runId: run.envelope.runId, expectedVersion: run.version, writeIntentId: original.writeIntentId, intentGeneration: original.generation,
    }, {});
    const request = answer === "Check again" ? { ...command, payload: { occurrenceKeyDigest: original.idempotencyKeyDigest } } : command;
    assert.equal(h.kernel.execute(request).state, "applied");
    h.world.events.length = 0;
    h.world.probeResults.push({ state: "present", proof: receipt });

    const report = await h.resume();

    assert.equal(report.outcomes[0]?.state, answer === "Saved" ? "done" : "parked-write");
    assert.equal(h.database.authority.runs.get(run.envelope.runId)?.cancelRequested, undefined);
    assert.equal(h.database.authority.runs.get(run.envelope.runId)?.cancelSummary, undefined);
    assert.equal(h.database.authority.commands.get(stopId)?.type, "cancel");
    assert.equal(h.world.events.filter(event => event === "probe").length, 1);
    assert.equal(h.world.events.some(event => event.startsWith("commit-click:")), false);
    assert.equal(h.database.authority.writeAttempts.listByIntent(original.writeIntentId).length, 1);
    const result = parkedIntent(h.database);
    assert.equal(result.status, answer === "Saved" ? "committed" : "parked");
    if (result.status === "parked") assert.equal(result.recheck, undefined);
  });

  it("records the failed read-back after Stop without another probe or click", async () => {
    const h = await roundTrip(writeFixtureSaveDescriptor, undefined, writeFixtureSaveDescriptor);
    const stopId = randomUUID();
    const stop = hook("Stop during the save", () => { stopWrite(h, stopId); });
    h.world.afterCommitClickBeforeTaskSettlement = async () => { stop(); };
    h.world.verifyResults.push(unknownProbeVerdict(WRITE_FIXTURE_NOW));
    assert.equal((await h.park(false)).outcomes[0]?.state, "parked-write");
    const run = h.database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
    const intent = parkedIntent(h.database);
    assert.ok(run?.lifecycle.state === "parked-write" && run.cancelRequested === true && intent.status === "parked");
    const command = resolutionCommand("fail-read-back", { runId: intent.runId, expectedVersion: run.version,
      writeIntentId: intent.writeIntentId, intentGeneration: intent.generation }, {});
    assert.equal(h.kernel.execute(command).state, "applied");
    h.world.events.length = 0;

    assert.deepEqual((await h.resume()).outcomes, []);
    assert.equal(h.database.authority.failures.listByRun(intent.runId)[0]?.code, "RUN_READ_BACK_FAILED");
    const retained = parkedIntent(h.database);
    assert.ok(retained.status === "parked" && retained.recheck === undefined);
    assert.equal(retained.currentAttemptId, intent.currentAttemptId);
    assert.equal(h.database.authority.writeAttempts.listByIntent(intent.writeIntentId).length, 1);
    assert.equal(h.database.authority.commands.get(stopId)?.type, "cancel");
    assert.deepEqual(h.world.events, []);
  });

  it("keeps Not saved waiting when Stop comes again before the new fence", async () => {
    const stopId = randomUUID();
    const { h, original } = await parkedWorld(undefined, true, "always-rerun", parkWithStop(stopId));
    const run = h.database.authority.runs.get(original.runId);
    assert.ok(run?.lifecycle.state === "parked-write" && run.cancelRequested === true);
    const command = resolutionCommand("resolve-write-absent", { runId: original.runId, expectedVersion: run.version,
      writeIntentId: original.writeIntentId, intentGeneration: original.generation }, {});
    assert.equal(h.kernel.execute(command).state, "applied");
    assert.equal(h.database.authority.runs.get(original.runId)?.cancelRequested, undefined);
    h.world.events.length = 0;
    h.world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW));
    h.world.onPrepare = hook("Stop before the new save", () => { stopWrite(h); });

    assert.equal((await h.resume()).outcomes[0]?.state, "parked-write");
    const held = parkedIntent(h.database);
    assert.ok(held.status === "parked" && held.recheck === undefined);
    assert.equal(held.currentAttemptId, original.currentAttemptId);
    assert.equal(held.generation, original.generation);
    assert.equal(h.database.authority.runs.get(original.runId)?.cancelRequested, true);
    assert.equal(h.database.authority.writeAttempts.listByIntent(original.writeIntentId).length, 1);
    assert.equal(h.world.events.some(event => event.startsWith("commit-click:")), false);
  });

  it("returns a recheck to waiting for an answer when sign-out interrupts validation", async () => {
    const { h, original, request, assertHeld } = await parkedWorld();
    const profileId = h.profile.admission.profileBinding.profileId;
    const activity = composeProfileActivity({ admission: h.profile.admission, database: h.database, clock: h.clock,
      lifecycle: testRunService(h.database, h.clock), supervisor: { snapshot: () => [], stopAll: async () => [] } });
    let draining: Promise<void> | undefined;
    let cancellation: ReturnType<ReturnType<typeof testRunService>["terminalize"]> | undefined;
    const signOut = hook("the sign-out during validation", () => {
      const run = h.database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
      if (draining !== undefined || run?.lifecycle.state !== "validating") return;
      activity.requestCancellation(profileId);
      draining = activity.awaitCancellation();
      const stopping = h.database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
      const claim = stopping === undefined ? undefined : runClaim(stopping);
      assert.ok(stopping && claim && stopping.cancelRequested);
      cancellation = testRunService(h.database, h.clock).terminalize({ kind: "cancelled", commandId: randomUUID(),
        runId: original.runId, expectedVersion: stopping.version, endedAt: WRITE_FIXTURE_NOW,
        claim: { workerId: claim.workerId, claimGeneration: claim.claimGeneration } }, prerequisiteWriteFixture("always-rerun").descriptor);
    });
    request();
    h.world.probeResults.push({ state: "present", proof: receipt });

    const report = await h.resume(undefined, async () => { signOut(); });

    assert.ok(draining);
    await draining;
    assert.ok(cancellation?.state === "refused" && cancellation.refusal.reason === "illegal-transition");
    const held = h.database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
    assert.equal(held?.lifecycle.state, "parked-write");
    assert.match(held?.cancelSummary ?? "", /RUN_LOGOUT_CANCELLED/u);
    assert.equal(report.outcomes[0]?.state, "parked-write");
    assert.equal(h.world.probeResults.length, 1);
    assert.equal(assertHeld().writeIntentId, original.writeIntentId);
    request();
    assert.equal((await h.resume()).outcomes[0]?.state, "done");
    assert.equal(h.database.authority.runs.get(WRITE_FIXTURE_RUN_ID)?.cancelSummary, undefined);
    assert.equal(h.world.events.some(event => event.startsWith("commit-click:")), false);
  });
});

it("refuses a generic terminal transition for a parked write", async () => {
  const { h, original } = await parkedWorld();
  const { runs } = h.database.authority;
  const run = runs.get(original.runId);
  assert.ok(run?.lifecycle.state === "parked-write");
  const result = testRunService(h.database, h.clock).transition({ commandId: randomUUID(), runId: original.runId, expectedVersion: run.version,
    lifecycle: { state: "terminal", outcome: "cancelled", endedAt: WRITE_FIXTURE_NOW } });
  assert.deepEqual(result, { state: "refused", refusal: { reason: "policy-refused" } });
  assert.deepEqual(runs.get(original.runId), run);
});

it("reserves queued to parked-write for startup repair", async () => {
  const { h, original, request } = await parkedWorld();
  const { runs } = h.database.authority;
  const parked = runs.get(original.runId);
  assert.ok(parked?.lifecycle.state === "parked-write");
  request();
  const queued = runs.get(original.runId);
  assert.ok(queued?.lifecycle.state === "queued");
  const service = testRunService(h.database, h.clock);
  const transition = { commandId: randomUUID(), runId: original.runId, expectedVersion: queued.version, lifecycle: parked.lifecycle };
  const claim = { workerId: WRITE_FIXTURE_WORKER_ID, claimGeneration: queued.claimGeneration };
  assert.deepEqual(service.workerTransition({ ...transition, claim }), { state: "refused", refusal: { reason: "lost" } });
  const ordinary = service.transition(transition);
  assert.ok(ordinary.state === "refused" && ordinary.refusal.reason === "illegal-transition");
  assert.deepEqual(runs.get(original.runId), queued);
});

function restoreFormerStop({ profile }: World["h"], runId: string): void {
  using seed = new DatabaseSync(profile.path);
  const stopped = seed.prepare("UPDATE runs SET lifecycle_json=json_set(lifecycle_json,'$.cancelRequested',json('true')) WHERE id=?");
  assert.equal(stopped.run(runId).changes, 1);
}

it("skips a queued cancellation blocked by a parked write and runs the next item", async () => {
  const { h, original, request } = await parkedWorld();
  request();
  restoreFormerStop(h, original.runId);
  const next = "f0000000-0000-4000-8000-000000000001";
  h.enqueue(next, 2, undefined, true);

  const report = await h.resume();

  assert.deepEqual(report.outcomes.map(outcome => outcome.runId), [next]);
  assert.equal(h.database.authority.runs.get(next)?.lifecycle.state, "terminal");
  assert.equal(h.database.authority.runs.get(original.runId)?.lifecycle.state, "queued");
  assert.equal(parkedIntent(h.database).status, "parked");
  assert.equal(h.world.events.some(event => event.startsWith("commit-click:")), false);
});

it.each(["proved", "unproved", "audit mismatch", "already cancelled"] as const)("reconciles a previously stopped answer at startup with %s records", async proof => {
  const { h, original, request, assertHeld } = await parkedWorld();
  request();
  restoreFormerStop(h, original.runId);
  const { database, profile: { machine, admission, lifetime: lock }, clock } = h;
  const run = database.authority.runs.get(original.runId);
  assert.ok(run?.lifecycle.state === "queued" && run.cancelRequested === true);
  if (proof === "unproved") {
    assert.equal(database.authority.runs.advanceRevision({ runId: original.runId, expectedVersion: run.version, now: WRITE_FIXTURE_NOW }).state, "applied");
  } else if (proof === "audit mismatch") {
    const requested = parkedIntent(database);
    assert.ok(requested.status === "parked" && requested.recheck !== undefined);
    using seed = new DatabaseSync(h.profile.path);
    const trigger = seed.prepare("SELECT sql FROM sqlite_schema WHERE name='command_audits_immutable'").get();
    assert.ok(typeof trigger?.sql === "string");
    seed.exec("BEGIN IMMEDIATE");
    seed.exec("DROP TRIGGER command_audits_immutable");
    const mismatch = seed.prepare("UPDATE command_audits SET payload_json=json_set(payload_json,'$.versionChanges[0].before',?) WHERE id=?");
    assert.equal(mismatch.run(requested.recheck.expectedRunVersion - 1, requested.recheck.auditId).changes, 1);
    seed.exec(trigger.sql);
    seed.exec("COMMIT");
  } else if (proof === "already cancelled") {
    assert.equal(database.authority.runs.transition({ runId: original.runId, expectedVersion: run.version, now: WRITE_FIXTURE_NOW,
      lifecycle: { state: "terminal", outcome: "cancelled", endedAt: WRITE_FIXTURE_NOW } }).state, "applied");
  }
  const lifecycle = testRunService(database, clock);
  const recover = () => reconcileStartupCrash({ database, machine, admission, lock, clock, lifecycle });
  recover();
  const state = database.authority.runs.get(original.runId);
  const notices = database.authority.notifications.listByActor(LOCAL_OPERATOR_ACTOR_ID);
  recover();
  assert.deepEqual(database.authority.runs.get(original.runId), state);
  assert.deepEqual(database.authority.notifications.listByActor(LOCAL_OPERATOR_ACTOR_ID), notices);
  if (proof !== "proved") {
    assert.equal(state?.lifecycle.state, proof === "already cancelled" ? "terminal" : "queued");
    assert.equal(parkedIntent(database).status, "parked");
    assert.ok(notices.some(note => note.title === "RUN_STOPPED_WRITE_RECOVERY_UNPROVED"
      && note.links.some(link => link.kind === "run" && link.runId === original.runId)));
    return;
  }
  assert.equal(state?.lifecycle.state, "parked-write");
  assert.equal(assertHeld().writeIntentId, original.writeIntentId);
  request();
  h.world.probeResults.push({ state: "present", proof: receipt });
  assert.equal((await h.resume()).outcomes[0]?.state, "done");
  assert.equal(h.world.events.some(event => event.startsWith("commit-click:")), false);
});

it.each(["manual Resume", "restart before pause"] as const)("holds a restored Not saved after Saved on %s", async path => {
  const { h, original, request } = await parkedWorld();
  const { database, clock, world } = h;
  const { runId, writeIntentId, generation } = original;
  const parked = database.authority.runs.get(runId);
  assert.ok(parked?.lifecycle.state === "parked-write");
  assert.equal(h.kernel.execute(resolutionCommand("resolve-write-absent", { runId, expectedVersion: parked.version,
    writeIntentId, intentGeneration: generation }, {})).state, "applied");
  const older = parkedIntent(database);
  assert.ok(older.status === "parked" && older.recheck !== undefined);
  world.probeResults.push(unknownProbeVerdict(WRITE_FIXTURE_NOW));
  assert.equal((await h.resume()).outcomes[0]?.state, "parked-write");
  request();
  const lifecycle = testRunService(database, clock);
  const queued = database.authority.runs.get(runId);
  assert.ok(queued?.lifecycle.state === "queued");
  if (path === "manual Resume") assert.equal(lifecycle.pause({ commandId: randomUUID(), runId,
    expectedVersion: queued.version, origin: "shutdown" }).state, "applied");
  const before = database.authority.runs.get(runId);
  assert.ok(before);
  const attempts = database.authority.writeAttempts.listByIntent(writeIntentId);
  editOpenStore(DatabaseSync, h, raw => editStoredProof(raw, undefined,
    "UPDATE write_intents SET payload_json=?, updated_at=? WHERE id=?", [JSON.stringify(older), older.updatedAt, writeIntentId]));
  delete world.commitThrows;
  world.commitOutput = receipt;
  world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW));
  const restarted = path === "manual Resume" ? h : h.restart();
  const { machine, admission, lifetime: lock } = h.profile;
  reconcileStartupCrash({ database: restarted.database, machine, admission, lock, clock, lifecycle: testRunService(restarted.database, clock) });
  if (path === "manual Resume") {
    const result = h.kernel.execute({ commandId: randomUUID(), requestedAt: clock.now().toISOString(), requestedBy: "local-operator",
      source: "dashboard", family: "run", type: "resume", target: { runId, expectedVersion: before.version } });
    assert.ok(result.state === "rejected");
    assert.match(result.message, /do not save again/iu);
  }
  assert.deepEqual((await restarted.resume()).outcomes, []);
  assert.deepEqual(world.events, []);
  assert.deepEqual(restarted.database.authority.runs.get(runId), before);
  assert.deepEqual(parkedIntent(restarted.database), older);
  assert.deepEqual(restarted.database.authority.writeAttempts.listByIntent(writeIntentId), attempts);
  assert.equal(restarted.database.authority.commands.listRunWriteAnswers(runId).length, 2);
});
