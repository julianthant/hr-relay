import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, beforeAll, it } from "vitest";
import { workflowModuleOf } from "../../../src/backend/app/registries/workflow-registry.js";
import { projectStartSteps } from "../../../src/backend/runs/start/step-selection.js";
import { createReceiptService } from "../../../src/backend/runs/trust/receipt-service.js";
import { EmergencyContactResultSchema } from "../../../src/models/workflows/emergency-contact/result.js";
import { contactSaveMember, createEmergencyContactRetryWorld } from "../../support/helpers/backend/emergency-contact-retry-world.js";
import { answerParkedSave, claimAnsweredRun, parkedSaveOf } from "../../support/helpers/backend/parked-save-answer.js";
import { damageQueuedAnswer } from "../../support/helpers/backend/stored-proof-edit.js";

const world = createEmergencyContactRetryWorld();
beforeAll(() => world.prepareStartProfile());
afterEach(world.cleanup);
afterAll(world.releaseTemplates);
const selectedStepKeys = projectStartSteps(workflowModuleOf("emergency-contact").descriptor).map(({ key }) => key);

it("settles Saved on a batch member, files its page once and finishes the batch", async () => {
  const f = await world.startWithSteps({ selectedStepKeys });
  const { database, clock, parentRun, persistence } = f;
  const { runs, runResults, writeIntents, writeAttempts } = database.authority;
  const { signal } = new AbortController();
  const submissions = () => [...persistence.values()].flatMap(contact => contact.submissions).length;
  f.control.unknownAfterSave = true;
  await f.canonical.execute(parentRun, signal);
  f.control.unknownAfterSave = false;

  const parked = f.children().find(({ lifecycle }) => lifecycle.state === "parked-write");
  assert.ok(parked);
  const { runId } = parked.envelope;
  assert.equal(parked.envelope.parent?.runId, parentRun.envelope.runId);
  const { intent } = parkedSaveOf(database, runId);
  assert.equal(submissions(), 1);
  assert.deepEqual(runs.listChildren(runId), []);

  assert.equal(answerParkedSave({ database, clock, kernel: f.canonical.kernel }, runId, "Saved").state, "applied");
  const { run } = await f.canonical.execute(parentRun, signal);

  const { lifecycle } = f.current(runId);
  assert.ok(lifecycle.state === "terminal" && lifecycle.outcome === "done", JSON.stringify(lifecycle));
  assert.ok(run?.lifecycle.state === "terminal" && run.lifecycle.outcome === "done", JSON.stringify(run?.lifecycle));
  assert.partialDeepStrictEqual(writeIntents.get(intent.writeIntentId), { status: "committed", generation: intent.generation });
  assert.equal(writeIntents.getPublication(intent.writeIntentId)?.ledger.proofSource, "operator-attestation");
  assert.equal(writeAttempts.listByIntent(intent.writeIntentId).length, 1);
  const { members } = EmergencyContactResultSchema.parse(runResults.get(parentRun.envelope.runId)?.result.value);
  assert.deepEqual(members.map(member => member.state === "done" ? member.output.disposition : member.state), ["committed", "committed"]);
  assert.equal(submissions(), 2);
  assert.deepEqual(runs.listChildren(runId).map(({ envelope }) => envelope.workflow), ["onbase"]);
  assert.equal(f.filing.imports(), 2);
  const receipt = createReceiptService({ database, runReader: f.canonical.lifecycle, descriptors: [contactSaveMember.descriptor] }).ensureReceipt(runId);
  assert.equal(receipt.result, "operator-confirmed");
});

it("submits each batch contact once when the first save remains unclear after Mark as failed", async () => {
  const f = await world.startWithSteps({ selectedStepKeys });
  const { database, clock, parentRun, persistence, canonical } = f;
  const { writeIntents, writeAttempts } = database.authority;
  const { signal } = new AbortController();
  f.control.unknownAfterSave = true;
  await canonical.execute(parentRun, signal);
  f.control.unknownAfterSave = false;
  const first = f.children().find(child => child.lifecycle.state === "parked-write");
  assert.ok(first);
  const { runId } = first.envelope;
  assert.equal(answerParkedSave({ database, clock, kernel: canonical.kernel }, runId, "fail-read-back").state, "applied");
  assert.deepEqual(claimAnsweredRun({ database, lifecycle: canonical.lifecycle }, runId, parentRun.envelope.workflow),
    { state: "refused", refusal: { reason: "none-eligible", cancellationSettled: true } });
  await canonical.execute(parentRun, signal);
  const second = f.children().find(child => child.envelope.runId !== runId);
  assert.ok(second);
  for (const [owner, status] of [[runId, "parked"], [second.envelope.runId, "committed"]] as const) {
    const saves = writeIntents.listByRun(owner);
    assert.equal(saves.length, 1);
    const [save] = saves;
    assert.equal(save?.status, status);
    assert.ok(save);
    assert.equal(writeAttempts.listByIntent(save.writeIntentId).length, 1);
  }
  assert.deepEqual([...persistence.values()].map(contact => contact.submissions.length), [1, 1]);
});

it.each(["newer attempt", "unsettled transition"] as const)("holds a delegated Not saved claim with a %s", async damage => {
  const f = await world.startWithSteps({ selectedStepKeys }, { singleContact: true });
  const { database, clock, canonical, parentRun, persistence } = f;
  f.control.unknownAfterSave = true;
  await canonical.execute(parentRun, new AbortController().signal);
  const parked = f.children().find(child => child.lifecycle.state === "parked-write");
  assert.ok(parked?.lifecycle.state === "parked-write");
  const { runId } = parked.envelope;
  assert.equal(answerParkedSave({ database, clock, kernel: canonical.kernel }, runId, "resolve-write-absent").state, "applied");
  const queued = f.current(runId);
  const claim = () => claimAnsweredRun({ database, lifecycle: canonical.lifecycle }, runId, parentRun.envelope.workflow);
  assert.throws(() => database.withAuthorityTransaction(() => {
    const valid = claim();
    assert.ok(valid.state === "applied" && valid.run.envelope.runId === runId);
    throw new Error("restore delegated answer");
  }), /restore delegated answer/u);
  const retained = damageQueuedAnswer(DatabaseSync, { database, profile: f }, parked.lifecycle.writeIntentId, damage);
  assert.deepEqual(claim(),
    { state: "refused", refusal: { reason: "none-eligible" } });
  assert.deepEqual(f.current(runId), queued);
  assert.equal([...persistence.values()].flatMap(contact => contact.submissions).length, 1);
  assert.equal(f.filing.imports(), 0);
  assert.deepEqual(database.authority.runs.listChildren(runId), []);
  retained();
});
