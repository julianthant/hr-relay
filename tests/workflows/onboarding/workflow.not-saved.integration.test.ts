import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, describe, it } from "vitest";
import type { RunRecord } from "../../../src/models/run/record.js";
import { UCPATH_HIRE_PROOF_EXAMPLE } from "../../../src/models/ui/ucpath-hire.js";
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

async function parkedSave(options: { crmReadFails?: boolean }, lose: (h: Harness) => void) {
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
  it("checks I-9 and keeps the remote record parked without another Submit", async () => {
    const { h, root, run, writeIntentId } = await parkedSave({}, loseRemoteRecord);
    const { writeIntents } = h.database.authority;
    assert.equal(writeIntents.get(writeIntentId)?.taskId, "i9/create-remote-record");
    const reads = () => h.i9.events.filter(event => event === "probe:remote").length;
    const before = reads();
    answerNotSaved(h, run);
    const held = (await h.rawExecution.execute(root, signal())).run;
    assert.ok(held?.lifecycle.state === "parked-write" && held.lifecycle.writeIntentId === writeIntentId);
    assert.ok(reads() > before);
    assert.deepEqual(commits(h), ["commit:profile", "commit:remote"]);
    const intent = writeIntents.get(writeIntentId);
    assert.ok(intent?.status === "parked" && intent.generation === 1);
    assert.equal(h.i9.profiles.length, 1);
    assert.equal(h.i9.records.length, 0);
    assert.equal(h.hire.rows.length, 0);
  });

  it("reads UCPath and keeps the new hire parked without a second Submit", async () => {
    const { h, root, run, writeIntentId } = await parkedSave({}, loseHire);
    const reads = () => h.hire.events.filter(event => event === "probe:hire").length;
    const before = reads();
    answerNotSaved(h, run);
    const held = (await h.rawExecution.execute(root, signal())).run;
    assert.equal(held?.lifecycle.state, "parked-write");
    assert.ok(reads() > before);
    const intent = h.database.authority.writeIntents.get(writeIntentId);
    assert.ok(intent?.status === "parked" && intent.generation === 1);
    assert.deepEqual(commits(h), ["commit:profile", "commit:remote", "commit:hire"]);
  });

  it("still reads UCPath for a parked hire while another hire of the person is parked", async () => {
    const { h, root, run, writeIntentId } = await parkedSave({}, loseHire);
    const { authority } = h.database;
    const parked = authority.writeIntents.get(writeIntentId);
    assert.ok(parked);
    const [scope, email, , position] = parked.idempotencyKey.split("|");
    const other = { ...parked, writeIntentId: randomUUID(), idempotencyKey: [scope, email, "10/02/2026", position].join("|") } as typeof parked;
    const listBySystem: typeof authority.writeIntents.listBySystem = (system, settlement) =>
      [...authority.writeIntents.listBySystem(system, settlement), ...settlement === "recorded" ? [other] : []];
    Object.defineProperty(h.database, "authority", { value: { ...authority, writeIntents: { ...authority.writeIntents, listBySystem } } });
    answerNotSaved(h, run);
    const held = (await h.rawExecution.execute(root, signal())).run;
    assert.equal(held?.lifecycle.state, "parked-write");
    const intent = authority.writeIntents.get(writeIntentId);
    assert.ok(intent?.status === "parked");
    assert.match(intent.message, /^Relay found no saved record in UCPath and will not submit it again/u);
    assert.deepEqual(commits(h), ["commit:profile", "commit:remote", "commit:hire"]);
  });

  it("names another transaction of the person when the read of a parked hire finds one", async () => {
    const { h, root, run, writeIntentId } = await parkedSave({}, loseHire);
    const email = h.database.authority.writeIntents.get(writeIntentId)?.idempotencyKey.split("|")[1];
    assert.ok(email);
    const { kind: _kind, source: _source, ...finding } = UCPATH_HIRE_PROOF_EXAMPLE;
    h.hire.rows.push({ ...finding, email, effectiveDate: "10/02/2026" });
    answerNotSaved(h, run);
    await h.rawExecution.execute(root, signal());
    const intent = h.database.authority.writeIntents.get(writeIntentId);
    assert.ok(intent?.status === "parked");
    assert.equal(intent.message, "UCPath shows another transaction for this person. Check it, then choose Mark as failed.");
  });

  it("asks to try again without a look-up while the CRM record cannot be read, and keeps the hire parked after it can", async () => {
    const options: { crmReadFails?: boolean } = {};
    const { h, root, run, writeIntentId } = await parkedSave(options, loseHire);
    const before = commits(h);
    const probes = h.hire.events.filter(event => event === "probe:hire").length;
    options.crmReadFails = true;
    answerNotSaved(h, run);
    const held = (await h.rawExecution.execute(root, signal())).run;
    assert.ok(held?.lifecycle.state === "parked-write", JSON.stringify(held?.lifecycle));
    assert.equal(held.lifecycle.writeIntentId, writeIntentId);
    const intent = h.database.authority.writeIntents.get(writeIntentId);
    assert.ok(intent?.status === "parked" && intent.recheck === undefined && intent.generation === 1);
    assert.equal(intent.message, "Relay could not check the earlier results of this run, so nothing was saved again in UCPath. Try again.");
    assert.deepEqual(commits(h), before);
    assert.equal(h.hire.events.filter(event => event === "probe:hire").length, probes);
    delete options.crmReadFails;
    answerNotSaved(h, held);
    const done = await h.rawExecution.execute(root, signal());
    assert.equal(done.run?.lifecycle.state, "parked-write");
    assert.ok(h.hire.events.filter(event => event === "probe:hire").length > probes);
    assert.deepEqual(commits(h), before);
  });
});
