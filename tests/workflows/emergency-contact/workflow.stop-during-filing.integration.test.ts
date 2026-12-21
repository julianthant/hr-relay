import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, it } from "vitest";
import { availableSections } from "../../../src/backend/runs/queries/run-detail/availability.js";
import type { RunRecord } from "../../../src/models/run/record.js";
import { TransactionOutcomeSchema } from "../../../src/rules/write-safety/write-safety-primitives.js";
import { createEmergencyContactRetryWorld } from "../../support/helpers/backend/emergency-contact-retry-world.js";

const world = createEmergencyContactRetryWorld();
afterEach(world.cleanup);
afterAll(world.releaseTemplates);
type Fixture = Awaited<ReturnType<typeof world.fixture>>;
let f: Fixture;
beforeEach(async () => {
  f = await world.fixture({ failures: 0, filingFailures: 1 });
  const { filing } = people(f);
  assert.equal(f.canonical.kernel.execute(f.runCommand("retry", f.current(filing.envelope.runId))).state, "applied");
});
const signal = () => new AbortController().signal;

function people(fixture: Fixture) {
  const [waiting] = fixture.children(); assert.ok(waiting);
  const filings = fixture.database.authority.runs.listChildren(waiting.envelope.runId);
  const filing = filings.find(run => !filings.some(next => next.envelope.retryOf === run.envelope.runId)); assert.ok(filing);
  return { waiting, filing };
}
const stop = (fixture: Fixture) => fixture.canonical.kernel.execute({ ...fixture.runCommand("retry", fixture.current()), type: "cancel" });
const saves = (fixture: Fixture) => [...fixture.persistence.values()].map(value => value.submissions.length);
function confirmedContact(fixture: Fixture) {
  const { waiting } = people(fixture);
  const { authority } = fixture.database;
  const { workflow, itemId, runId } = waiting.envelope;
  const checkpoint = authority.runCheckpoints.listByItem(workflow, itemId)
    .find(row => row.runId === runId && row.nodeId === "contact-preview");
  assert.ok(checkpoint);
  const outcome = TransactionOutcomeSchema.parse(checkpoint.output.value);
  assert.ok(outcome.disposition === "committed");
  const intents = authority.writeIntents.listByRun(runId);
  assert.equal(intents.length, 1);
  const [intent] = intents;
  assert.ok(intent?.status === "committed");
  assert.equal(outcome.confirmedAt, intent.confirmedAt);
  assert.deepEqual(outcome.proof, intent.completionProof);
  const attempts = authority.writeAttempts.listByIntent(intent.writeIntentId);
  assert.deepEqual(attempts.map(attempt => attempt.outcome), [
    { state: "committed", confirmedAt: intent.confirmedAt, completionProof: intent.completionProof },
  ]);
  return { checkpoint, intent, attempts };
}
const tree = (fixture: Fixture) => {
  const runs: RunRecord[] = [];
  const walk = (run: RunRecord): void => { runs.push(run); for (const child of fixture.database.authority.runs.listChildren(run.envelope.runId)) walk(child); };
  walk(fixture.current());
  return runs;
};
function settle(fixture: Fixture, { claim: { workerId } }: Awaited<ReturnType<Fixture["raw"]["step"]>>) {
  const active = fixture.database.authority.runtimeConfig.get();
  assert.ok(active);
  const { generation, settingsRevision, settingsFingerprint, configFingerprint } = active;
  for (let steps = 0; fixture.current().lifecycle.state !== "terminal"; steps++) {
    assert.ok(steps < 8, "the run must settle");
    const next = fixture.canonical.lifecycle.claimNext({ commandId: randomUUID(), workflow: fixture.parentRun.envelope.workflow,
      workerId, runtimeConfig: { generation, settingsRevision, settingsFingerprint, configFingerprint } });
    assert.deepEqual(next, { state: "refused", refusal: { reason: "none-eligible", cancellationSettled: true } });
  }
}

it("an unavailable OnBase open fails before any page exists, then onOpen runs inside the running filing before any page action", async () => {
  assert.equal(f.filing.failedOpens(), 0);
  assert.equal(f.filing.pages.length, 0);
  let opened = false, shaped = 0;
  f.filing.next.page = { get queue() {
    shaped += 1;
    return 0;
  } };
  f.filing.next.onOpen = () => {
    opened = true;
    assert.equal(people(f).filing.lifecycle.state, "running");
    assert.equal(f.filing.pages.length, 0);
    assert.equal(shaped, 0);
    assert.equal(f.filing.imports(), 0);
    assert.equal(stop(f).state, "applied");
  };
  f.filing.next.unavailable = 1;
  const failed = await f.raw.step(f.parentRun, signal());
  assert.equal(failed.run.envelope.workflow, "onbase");
  assert.equal(failed.outcome.state, "failed");
  assert.equal(opened, false);
  assert.equal(shaped, 0);
  assert.equal(f.filing.failedOpens(), 1);
  assert.equal(f.filing.pages.length, 0);
  assert.equal(f.filing.imports(), 0);
  assert.match(f.database.authority.failures.listByRun(failed.run.envelope.runId)[0]?.summary ?? "", /fixture-onbase-unavailable/u);
  assert.equal(f.canonical.kernel.execute(f.runCommand("retry", f.current(people(f).filing.envelope.runId))).state, "applied");
  const stepped = await f.raw.step(f.parentRun, signal());
  assert.equal(opened, true);
  assert.ok(shaped > 0);
  assert.equal(f.filing.pages.length, 1);
  assert.equal(f.filing.imports(), 0);
  assert.deepEqual(stepped.outcome, { state: "abandoned", runId: people(f).filing.envelope.runId, reason: "cancelled" });
});

it("one Stop while the filing has not reached its Import cancels it, then the person and the run settle cancelled with nothing queued", async () => {
  const contact = confirmedContact(f);
  assert.deepEqual(saves(f), [1, 1]);
  f.filing.next.onOpen = () => { assert.equal(stop(f).state, "applied"); };
  const stepped = await f.raw.step(f.parentRun, signal());
  assert.deepEqual(stepped.outcome, { state: "abandoned", runId: people(f).filing.envelope.runId, reason: "cancelled" });
  settle(f, stepped);
  const { waiting, filing } = people(f);
  for (const run of [filing, waiting, f.current()]) assert.ok(run.lifecycle.state === "terminal" && run.lifecycle.outcome === "cancelled", `${run.envelope.workflow} ${JSON.stringify(run.lifecycle)}`);
  assert.deepEqual(tree(f).filter(run => run.lifecycle.state !== "terminal").map(run => run.envelope.workflow), [], "nothing is left queued");
  assert.deepEqual(f.database.authority.writeIntents.listByRun(filing.envelope.runId), []);
  assert.deepEqual(confirmedContact(f), contact);
  assert.equal(f.filing.imports(), 0);
  assert.deepEqual(saves(f), [1, 1]);
});

it("one Stop while the Import is fenced lets the Import finish once, then the person and the run settle cancelled", async () => {
  const contact = confirmedContact(f);
  let stopped: ReturnType<typeof stop> | undefined;
  f.filing.next.page = { get lostClick() { stopped = stop(f); return false; } };
  const stepped = await f.raw.step(f.parentRun, signal());
  assert.equal(stopped?.state, "applied");
  assert.deepEqual(stepped.outcome, { state: "abandoned", runId: people(f).filing.envelope.runId, reason: "cancelled" });
  settle(f, stepped);
  const { waiting, filing } = people(f);
  assert.deepEqual(f.database.authority.writeIntents.listByRun(filing.envelope.runId).map(intent => intent.status), ["committed"], "the Import settles once");
  assert.deepEqual(confirmedContact(f), contact);
  for (const run of [filing, waiting, f.current()]) assert.ok(run.lifecycle.state === "terminal" && run.lifecycle.outcome === "cancelled", `${run.envelope.workflow} ${JSON.stringify(run.lifecycle)}`);
  assert.deepEqual(tree(f).filter(run => run.lifecycle.state !== "terminal").map(run => run.envelope.workflow), [], "nothing is left queued");
  assert.equal(f.filing.imports(), 1);
  assert.deepEqual(saves(f), [1, 1]);
});

it("one Stop while the Import is fenced, then an unsure result, parks the filing for Saved / Not saved without another Import", async () => {
  const contact = confirmedContact(f);
  let stopped: ReturnType<typeof stop> | undefined;
  f.filing.next.page = { get lostClick() { stopped ??= stop(f); return true; } };
  const stepped = await f.raw.step(f.parentRun, signal());
  assert.equal(stopped?.state, "applied");
  const parked = f.current(stepped.run.envelope.runId);
  assert.equal(parked.envelope.workflow, "onbase");
  assert.equal(parked.lifecycle.state, "parked-write", JSON.stringify(stepped.outcome));
  const intents = f.database.authority.writeIntents.listByRun(parked.envelope.runId);
  assert.deepEqual(intents.map(intent => intent.status), ["parked"]);
  const attempts = intents.flatMap(intent => f.database.authority.writeAttempts.listByIntent(intent.writeIntentId));
  assert.deepEqual(attempts.map(attempt => attempt.outcome.state), ["parked"]);
  assert.ok(availableSections(true, parked).includes("parked-write"), "the filing serves its Saved / Not saved section");
  assert.equal(stop(f).state, "rejected", "Stop over the parked Import stays refused");
  const beforeRetry = tree(f).map(run => run.envelope.runId);
  assert.equal(f.canonical.kernel.execute(f.runCommand("retry", parked)).state, "rejected");
  await assert.rejects(f.raw.step(f.parentRun, signal()), "nothing is left to run while the decision is open");
  assert.deepEqual(tree(f).map(run => run.envelope.runId), beforeRetry);
  assert.equal(f.current(parked.envelope.runId).lifecycle.state, "parked-write");
  assert.deepEqual(f.database.authority.writeIntents.listByRun(parked.envelope.runId), intents);
  assert.deepEqual(intents.flatMap(intent => f.database.authority.writeAttempts.listByIntent(intent.writeIntentId)), attempts);
  assert.deepEqual(confirmedContact(f), contact);
  assert.equal(f.filing.imports(), 1);
  assert.deepEqual(saves(f), [1, 1]);
});

it("an Import with an unsure result keeps the Saved / Not saved decision; Stop is refused and the Import is not clicked again", async () => {
  f.filing.next.page.lostClick = true;
  const stepped = await f.raw.step(f.parentRun, signal());
  const parked = f.current(stepped.run.envelope.runId);
  assert.equal(parked.lifecycle.state, "parked-write", JSON.stringify(stepped.outcome));
  assert.equal(stop(f).state, "rejected");
  assert.equal(f.current(parked.envelope.runId).lifecycle.state, "parked-write");
  assert.deepEqual(f.database.authority.writeIntents.listByRun(parked.envelope.runId).map(intent => intent.status), ["parked"]);
  await assert.rejects(f.raw.step(f.parentRun, signal()), "nothing is left to run while the decision is open");
  assert.equal(f.filing.imports(), 1);
  assert.deepEqual(saves(f), [1, 1]);
});
