import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, describe, it } from "vitest";
import { deriveSchemaHash } from "../../../../src/models/validation/schema-bound-value.js";
import { deriveIdempotencyKeyDigest } from "../../../../src/rules/write-safety/write-safety.js";
import { descriptorRuntimeNodes } from "../../../../src/workflow-kit/workflow.js";
import { absentProbeEvidence, WRITE_FIXTURE_EID, WRITE_FIXTURE_NOW, WRITE_FIXTURE_RUN_ID } from "../../../support/fixtures/write-sequencer-contracts.js";
import { phasedWriteFixture } from "../../../support/fixtures/write-sequencer-descriptors.js";
import { createParkedWriteRoundTripTestWorld } from "../../../support/helpers/backend/parked-write-round-trip-world.js";

const { cleanup, roundTrip, resolutionCommand } = createParkedWriteRoundTripTestWorld();
afterEach(cleanup);
const OTHER_EID = "10899999";
const UNPROVED = "Relay could not verify the earlier results of this run, so it did not check or save again. The write stays parked.";
const UNCONFIRMED = "Relay could not confirm what the original attempt tried to write, so it did not check. The write stays parked.";

function submitAbsence() {
  const absent = absentProbeEvidence(WRITE_FIXTURE_NOW);
  return { ...absent, evidence: { ...absent.evidence,
    idempotencyKeyDigest: deriveIdempotencyKeyDigest("ucpath", `${WRITE_FIXTURE_EID}|fixture-submit`) } };
}

async function secondSaveWorld(review: false | "bound" = false) {
  const eids = { draft: String(WRITE_FIXTURE_EID), submit: String(WRITE_FIXTURE_EID) };
  const { descriptor, commit } = phasedWriteFixture(review, () => eids.draft, () => eids.submit);
  const h = await roundTrip(descriptor, undefined, descriptor, commit);
  const { runs, writeIntents } = h.database.authority;
  const clicks = () => h.world.events.filter(event => event.startsWith("commit-click:")).length;
  const probes = () => h.world.events.filter(event => event === "probe").length;
  if (review === false) h.world.verifyResults.push({ state: "present", proof: h.world.commitOutput });
  h.world.afterCommitClickBeforeTaskSettlement = async () => {
    if (clicks() === 2 || review === "bound" && clicks() === 1) throw new Error("Synthetic lost submission");
  };
  const command = (type: string, target: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
    const run = runs.get(WRITE_FIXTURE_RUN_ID);
    assert.ok(run);
    return h.kernel.execute({ commandId: randomUUID(), requestedAt: WRITE_FIXTURE_NOW, requestedBy: "local-operator", source: "dashboard",
      type, target: { runId: WRITE_FIXTURE_RUN_ID, expectedVersion: run.version, ...target }, ...extra });
  };
  const approve = () => {
    const gate = descriptorRuntimeNodes(descriptor).find(node => node.id === "approval");
    assert.ok(gate?.kind === "gate");
    assert.equal(command("resolve-gate", { gateId: "approval" }, { family: "gate",
      payload: { result: { schemaHash: deriveSchemaHash(gate.result, "output"), value: { approved: true } } } }).state, "applied");
  };
  const stop = () => assert.equal(command("cancel", {}, { family: "run" }).state, "applied");
  const parked = () => {
    const run = runs.get(WRITE_FIXTURE_RUN_ID);
    assert.ok(run?.lifecycle.state === "parked-write", JSON.stringify(run?.lifecycle));
    const intent = writeIntents.get(run.lifecycle.writeIntentId);
    assert.ok(intent?.status === "parked");
    return { run, intent };
  };
  const answer = (type: "resolve-write-absent" | "recheck-write") => {
    const { run, intent } = parked();
    assert.equal(h.kernel.execute(resolutionCommand(type, { runId: WRITE_FIXTURE_RUN_ID, expectedVersion: run.version,
      writeIntentId: intent.writeIntentId, intentGeneration: intent.generation }, {})).state, "applied");
  };
  return { h, eids, clicks, probes, approve, stop, parked, answerSaved: () => answer("recheck-write"), answerNotSaved: () => answer("resolve-write-absent") };
}

async function parkedSecondSave() {
  const w = await secondSaveWorld();
  w.h.world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW), submitAbsence());
  w.h.enqueue();
  await w.h.resume();
  assert.equal(w.clicks(), 2);
  return { ...w, original: w.parked().intent };
}

describe("Not saved on a save behind an earlier save", () => {
  it("saves once more after the look-up finds the record absent", async () => {
    const { h, original, clicks, answerNotSaved } = await parkedSecondSave();
    answerNotSaved();
    h.world.probeResults.push(submitAbsence());
    assert.equal((await h.resume()).outcomes[0]?.state, "done");
    assert.equal(clicks(), 3);
    const settled = h.database.authority.writeIntents.get(original.writeIntentId);
    assert.ok(settled?.status === "committed" && settled.generation === 2);
    assert.equal(h.database.authority.writeAttempts.listByIntent(original.writeIntentId).length, 2);
  });

  it.each([
    { changed: "draft", what: "the earlier save no longer matches its recorded input", message: UNPROVED },
    { changed: "submit", what: "the save itself would now carry another input", message: UNCONFIRMED },
  ] as const)("keeps the save waiting when $what", async ({ changed, message }) => {
    const { h, original, eids, clicks, probes, parked, answerNotSaved } = await parkedSecondSave();
    answerNotSaved();
    eids[changed] = OTHER_EID;
    const before = probes();
    assert.equal((await h.resume()).outcomes[0]?.state, "parked-write");
    const held = parked().intent;
    assert.equal(held.message, message);
    assert.equal(held.recheck, undefined);
    assert.equal(held.currentAttemptId, original.currentAttemptId);
    assert.equal(probes(), before);
    assert.equal(clicks(), 2);
    eids[changed] = String(WRITE_FIXTURE_EID);
    answerNotSaved();
    h.world.probeResults.push(submitAbsence());
    assert.equal((await h.resume()).outcomes[0]?.state, "done");
    assert.equal(clicks(), 3);
  });

  it("keeps the save waiting when Stop arrives during the look-up", async () => {
    const { h, original, clicks, stop, parked, answerNotSaved } = await parkedSecondSave();
    answerNotSaved();
    h.world.probeResults.push(submitAbsence());
    h.world.onProbe = stop;
    assert.equal((await h.resume()).outcomes[0]?.state, "parked-write");
    const held = parked().intent;
    assert.equal(held.recheck, undefined);
    assert.equal(held.currentAttemptId, original.currentAttemptId);
    assert.equal(clicks(), 2);
  });

  it("submits nothing when Stop arrives between the look-up and the fresh save", async () => {
    const { h, original, clicks, stop, answerNotSaved } = await parkedSecondSave();
    answerNotSaved();
    h.world.probeResults.push(submitAbsence());
    h.world.onPrepare = stop;
    assert.equal((await h.resume()).outcomes[0]?.state, "abandoned");
    const settled = h.database.authority.writeIntents.get(original.writeIntentId);
    assert.ok(settled?.status === "retryable" && settled.settlement.state === "operator-confirmed-absent");
    assert.equal(clicks(), 2);
  });

  it("keeps a save that depends on a branch waiting without a look-up", async () => {
    const { h, approve, clicks, probes, parked, answerSaved, answerNotSaved } = await secondSaveWorld("bound");
    h.world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW));
    h.enqueue();
    await h.resume();
    answerSaved();
    h.world.probeResults.push({ state: "present", proof: h.world.commitOutput });
    assert.equal((await h.resume()).outcomes[0]?.state, "parked-gate");
    approve();
    h.world.probeResults.push(submitAbsence());
    await h.resume();
    assert.equal(clicks(), 2);
    parked();
    answerNotSaved();
    const before = probes();
    assert.equal((await h.resume()).outcomes[0]?.state, "parked-write");
    assert.equal(parked().intent.message, UNCONFIRMED);
    assert.equal(probes(), before);
    assert.equal(clicks(), 2);
  });
});
