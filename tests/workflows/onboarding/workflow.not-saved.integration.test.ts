import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, describe, it } from "vitest";
import type { RunRecord } from "../../../src/models/run/record.js";
import { createOnboardingRunWorld } from "../../support/helpers/backend/onboarding-run-world.js";

const world = createOnboardingRunWorld();
afterAll(world.close);
afterEach(world.cleanup);
type Harness = Awaited<ReturnType<typeof world.executionFixture>>;
const signal = () => new AbortController().signal;
const commits = (h: Harness) => [...h.i9.events, ...h.hire.events].filter(event => event.startsWith("commit:"));

function loseHire({ hire }: Harness) {
  const submit = hire.submitHire.bind(hire);
  hire.submitHire = async capability => {
    hire.submitHire = submit;
    await submit(capability);
    hire.rows.length = 0;
    throw new Error("Synthetic lost hire submission");
  };
}

function loseRemoteRecord({ i9 }: Harness) {
  const create = i9.createRemote.bind(i9);
  i9.createRemote = async capability => {
    i9.createRemote = create;
    await create(capability);
    i9.records.length = 0;
    throw new Error("Synthetic lost I-9 submission");
  };
}

async function parkedSave(options: { crmEmail?: string }, lose: (h: Harness) => void) {
  const h = await world.executionFixture(false, Object.assign(options, { match: "unique" as const, selectedRow: true as const }));
  lose(h);
  const root = h.start();
  const { run } = await h.execution.execute(root, signal());
  assert.ok(run?.lifecycle.state === "parked-write", JSON.stringify(run?.lifecycle));
  return { h, root, run, writeIntentId: run.lifecycle.writeIntentId };
}

function answerNotSaved(h: Harness, run: RunRecord) {
  assert.ok(run.lifecycle.state === "parked-write");
  const intent = h.database.authority.writeIntents.get(run.lifecycle.writeIntentId);
  assert.ok(intent?.status === "parked");
  assert.equal(h.rawExecution.kernel.execute({ commandId: randomUUID(), requestedAt: h.clock.now().toISOString(), requestedBy: "local-operator",
    source: "dashboard", family: "run", type: "resolve-write-absent",
    target: { runId: run.envelope.runId, expectedVersion: run.version, writeIntentId: intent.writeIntentId, intentGeneration: intent.generation,
      writeAttemptId: intent.currentAttemptId, bindingProofDigest: intent.bindingProofDigest },
    payload: { occurrenceKeyDigest: intent.idempotencyKeyDigest },
  }).state, "applied");
}

describe("Not saved on an Onboarding save behind earlier saves", () => {
  it.each([
    { save: "remote I-9 record", taskId: "i9/create-remote-record", lose: loseRemoteRecord,
      expected: ["commit:profile", "commit:remote", "commit:remote", "commit:hire"] },
    { save: "hire", taskId: "ucpath/create-hire", lose: loseHire,
      expected: ["commit:profile", "commit:remote", "commit:hire", "commit:hire"] },
  ])("saves the $save once more and never repeats an earlier save", async ({ taskId, lose, expected }) => {
    const { h, root, run, writeIntentId } = await parkedSave({}, lose);
    const { writeIntents } = h.database.authority;
    assert.equal(writeIntents.get(writeIntentId)?.taskId, taskId);
    answerNotSaved(h, run);
    const done = await h.rawExecution.execute(root, signal());
    assert.ok(done.run?.lifecycle.state === "terminal" && done.run.lifecycle.outcome === "done", JSON.stringify(done.run?.lifecycle));
    assert.deepEqual(commits(h), expected);
    const settled = writeIntents.get(writeIntentId);
    assert.ok(settled?.status === "committed");
    assert.equal(settled.generation, 2);
    assert.equal(h.i9.profiles.length, 1);
    assert.equal(h.i9.records.length, 1);
    assert.equal(h.hire.rows.length, 1);
  });

  it("keeps the hire waiting without a look-up while CRM shows another email, and saves once after it is back", async () => {
    const options: { crmEmail?: string } = {};
    const { h, root, run, writeIntentId } = await parkedSave(options, loseHire);
    const before = commits(h);
    const probes = h.hire.events.filter(event => event === "probe:hire").length;
    options.crmEmail = "changed@example.test";
    answerNotSaved(h, run);
    const held = (await h.rawExecution.execute(root, signal())).run;
    assert.ok(held?.lifecycle.state === "parked-write", JSON.stringify(held?.lifecycle));
    assert.equal(held.lifecycle.writeIntentId, writeIntentId);
    const intent = h.database.authority.writeIntents.get(writeIntentId);
    assert.ok(intent?.status === "parked" && intent.recheck === undefined && intent.generation === 1);
    assert.equal(intent.message, "Relay cannot confirm the earlier results of this run, so nothing was saved again. Finish this record in UCPath.");
    assert.deepEqual(commits(h), before);
    assert.equal(h.hire.events.filter(event => event === "probe:hire").length, probes);
    delete options.crmEmail;
    answerNotSaved(h, held);
    const done = await h.rawExecution.execute(root, signal());
    assert.ok(done.run?.lifecycle.state === "terminal" && done.run.lifecycle.outcome === "done", JSON.stringify(done.run?.lifecycle));
    assert.deepEqual(commits(h), [...before, "commit:hire"]);
  });
});
