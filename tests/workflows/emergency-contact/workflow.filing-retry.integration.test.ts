import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, it } from "vitest";
import { readQueueRecordMembers } from "../../../src/backend/runs/queries/ocr-record-members.js";
import { aggregateMemberRetryAvailable } from "../../../src/backend/runs/queries/run-retry.js";
import { createReceiptService } from "../../../src/backend/runs/trust/receipt-service.js";
import type { RunRecord } from "../../../src/models/run/record.js";
import { readRunPreviewResult, type RunResultRecord } from "../../../src/models/run/result.js";
import { EmergencyContactMemberResultSchema, EmergencyContactResultSchema } from "../../../src/models/workflows/emergency-contact/result.js";
import { EmergencyContactMemberInputSchema } from "../../../src/models/workflows/emergency-contact-member/input.js";
import { canonicalJsonStringify } from "../../../src/rules/validation/canonical-json.js";
import { createEmergencyContactRetryWorld } from "../../support/helpers/backend/emergency-contact-retry-world.js";
import { emergencyContactMemberModule, emergencyContactModule } from "../../support/helpers/registered-workflows.js";

const world = createEmergencyContactRetryWorld();
afterEach(world.cleanup);
afterAll(() => world.releaseSources());
type Fixture = Awaited<ReturnType<typeof world.reopenTemplate>>;
const signal = () => new AbortController().signal;

it("ships the member definition allowed for post-finish filing Retry", () => {
  const { version, contractFingerprint } = emergencyContactMemberModule.descriptor;
  assert.equal(version, 2);
  assert.equal(contractFingerprint, "fb2b871aa3cfc741977ba5152dd663ebdb4a112521c16288b8744fad99ae6d42");
});

function people(fixture: Fixture) {
  const [waiting, other] = fixture.children();
  assert.ok(waiting); assert.ok(other);
  const filings = fixture.database.authority.runs.listChildren(waiting.envelope.runId);
  const filing = filings.find(run => !filings.some(next => next.envelope.retryOf === run.envelope.runId)); assert.ok(filing);
  return { waiting, other, filing, filings };
}
function rows(fixture: Fixture) {
  const parent = fixture.current(), children = fixture.database.authority.runs.listChildren(parent.envelope.runId);
  const members = readQueueRecordMembers({ repositories: fixture.database.authority, reader: fixture.canonical.lifecycle }, parent, children, fixture.resolve); assert.ok(members);
  return members.members.map(row => ({ status: row.status, statusLabel: row.statusLabel, runId: row.target.runId, workflowId: row.target.workflowId, section: row.target.section }));
}
function heldFilingLink(fixture: Fixture) {
  const parent = fixture.current(), children = fixture.database.authority.runs.listChildren(parent.envelope.runId);
  const held = readQueueRecordMembers({ repositories: fixture.database.authority, reader: fixture.canonical.lifecycle }, parent, children, fixture.resolve)?.members[0];
  assert.ok(held?.kind === "record" && held.filing);
  const { runId, workflowId, section } = held.filing.current;
  return { runId, workflowId, section };
}
const served = (fixture: Fixture, run: RunRecord) => aggregateMemberRetryAvailable(fixture.database.authority, fixture.canonical.lifecycle, fixture.current(run.envelope.runId), fixture.resolve);
const saves = (fixture: Fixture) => [...fixture.persistence.values()].map(value => value.submissions.length);
const retry = (fixture: Fixture, run: RunRecord) => fixture.canonical.kernel.execute(fixture.runCommand("retry", fixture.current(run.envelope.runId)));
async function settle(fixture: Fixture) {
  for (let steps = 0; fixture.current().lifecycle.state !== "terminal"; steps++) {
    assert.ok(steps < 8, "the run must settle");
    const stepped = await fixture.raw.step(fixture.parentRun, signal());
    assert.ok(stepped.outcome.state === "done" || stepped.outcome.state === "yielded-delegation", `${stepped.run.envelope.workflow} ${stepped.outcome.state}`);
  }
}
function assertComplete(fixture: Fixture, filingId: string) {
  const { waiting, other, filings } = people(fixture);
  assert.deepEqual([waiting, other].map(run => run.lifecycle.state === "terminal" && run.lifecycle.outcome), ["done", "done"]);
  const parent = fixture.current();
  assert.ok(parent.lifecycle.state === "terminal" && parent.lifecycle.outcome === "done");
  assert.deepEqual(filings.map(run => run.envelope.runId).filter(runId => runId !== filingId).length, 1, "Retry admits exactly one new filing");
  assert.equal(fixture.filing.imports(), 1);
  assert.deepEqual(saves(fixture), [1, 1]);
  assert.deepEqual(rows(fixture).map(row => [row.status, row.statusLabel, row.workflowId]), [["done", "Saved", "emergency-contact-member"], ["done", "Saved", "emergency-contact-member"]]);
}

function storedResult(fixture: Fixture, run: RunRecord) {
  const result = fixture.database.authority.runResults.getInitialSettlement(run.envelope.runId)?.result;
  assert.ok(result);
  return result;
}

function assertCites(fixture: Fixture, owner: RunResultRecord, nodeId: string, { run, lifecycle }: { run: RunRecord; lifecycle: "done" | "failed" }) {
  const child = storedResult(fixture, run);
  const evidence = owner.dependencies.find(entry => entry.nodeId === nodeId);
  assert.ok(evidence?.state === "delegation-resolved");
  const group = fixture.database.authority.dependencies.groups(owner.runId).find(entry => entry.group.invocation.nodeId === nodeId);
  assert.ok(group);
  const slot = group.group.children.find(entry => entry.child.envelope.runId === child.runId)?.dependency;
  assert.ok(slot);
  const { itemId } = run.envelope;
  const { runId, workflowId, attempt, descriptorVersion, contractFingerprint, resultSchemaHash, resultDigest, dependencyDigest } = child;
  assert.equal(evidence.parentRunId, owner.runId);
  assert.equal(evidence.invocationCommandId, group.group.invocation.commandId);
  assert.deepEqual(evidence.manifest, group.manifest);
  assert.deepEqual(evidence.members.find(member => member.runId === runId), {
    runId, itemId, workflowId, attempt, descriptorVersion, contractFingerprint, resultSchemaHash, resultDigest, dependencyDigest,
    dependencyId: slot.dependencyId, lifecycle,
  });
  return evidence;
}

describe("registered all-settled filing", () => {
  beforeAll(() => world.prepareStartProfile());
  const selectedStepKeys = emergencyContactModule.descriptor.timeline.map(({ key }) => key);

  async function begin(dryRun: boolean) {
    const fixture = await world.startWithSteps({ selectedStepKeys }, { dryRun });
    fixture.filing.next.unavailable = 1;
    for (let steps = 0; fixture.children().length < 2; steps++) {
      assert.ok(steps < 4, "both approved members must be admitted");
      await fixture.raw.step(fixture.parentRun, signal());
    }
    return fixture;
  }

  it("retains the failed filing and verified Save, then admits only a filing retry once the batch settles", async () => {
    const f = await begin(false);
    const [first, other] = f.children();
    assert.ok(first && other);
    assert.equal(f.canonical.kernel.execute(f.runCommand("pause", other)).state, "applied");
    const failed = await f.raw.execute(f.parentRun, signal());
    assert.equal(failed.outcomes.at(-1)?.state, "failed");
    const { filing, filings } = people(f);
    assert.equal(filings.length, 1);
    assert.equal(filing.lifecycle.state === "terminal" && filing.lifecycle.outcome, "failed");
    assert.match(f.database.authority.failures.listByRun(filing.envelope.runId)[0]?.summary ?? "", /fixture-onbase-unavailable/u);
    assert.deepEqual(f.database.authority.writeIntents.listByRun(filing.envelope.runId), []);
    assert.equal(f.filing.failedOpens(), 1);
    assert.equal(f.filing.imports(), 0);
    assert.deepEqual(saves(f), [1], "the contact has already been saved when the filing fails");
    assert.deepEqual(f.database.authority.writeIntents.listByRun(first.envelope.runId).map(intent => intent.status), ["committed"]);
    assert.equal(served(f, filing), false, "a newly failed filing cannot be retried");
    assert.equal((await f.raw.step(f.parentRun, signal())).outcome.state, "done");
    const member = f.current(first.envelope.runId);
    assert.equal(member.lifecycle.state === "terminal" && member.lifecycle.outcome, "done");
    assert.deepEqual(saves(f), [1], "the other member still needs to Save");
    assert.notEqual(f.current().lifecycle.state, "terminal");
    assert.equal(served(f, filing), false);
    assert.equal(retry(f, filing).state, "rejected");
    const memberResult = storedResult(f, member);
    const save = EmergencyContactMemberResultSchema.parse(memberResult.result.value);
    assert.ok(save.disposition === "committed");
    assert.equal(save.proof.contacts.observation, "persisted");
    const input = EmergencyContactMemberInputSchema.parse(member.input.parsed.value);
    assert.equal(save.proof.emplId, input.record.assertedEid);
    assert.equal(input.record.contactAddress?.kind, "explicit");
    assert.deepEqual(save.proof.effect.address, input.record.contactAddress);
    assert.deepEqual(filing.input.parsed.value, { ucpathId: input.record.assertedEid, referenceName: f.facts[0]?.employeeName,
      document: input.document, sourcePage: input.sourcePage });
    assert.equal(assertCites(f, memberResult, "onbase-filing", { run: filing, lifecycle: "failed" }).manifest.join, "all-settled");

    assert.equal(f.canonical.kernel.execute(f.runCommand("resume", f.current(other.envelope.runId))).state, "applied");
    await settle(f);
    const root = f.current();
    assert.equal(root.lifecycle.state === "terminal" && root.lifecycle.outcome, "done");
    const rootResult = storedResult(f, root);
    const result = EmergencyContactResultSchema.parse(rootResult.result.value);
    assert.deepEqual(result.members[0], { state: "done", runId: member.envelope.runId, itemId: member.envelope.itemId, output: save });
    for (const child of f.children()) assertCites(f, rootResult, "members", { run: child, lifecycle: "done" });

    const runIds = [member.envelope.runId, root.envelope.runId];
    const receipts = createReceiptService({ database: f.database, runReader: f.canonical.lifecycle,
      descriptors: [emergencyContactMemberModule.descriptor, emergencyContactModule.descriptor] });
    const receipt = receipts.ensureReceipt(member.envelope.runId);
    assert.equal(receipt.result, "partial");
    assert.equal(receipt.verification.find(row => row.obligation === "node.contact-preview")?.verdict, "verified");
    assert.equal(receipt.verification.find(row => row.obligation === "node.onbase-filing")?.verdict, "unknown");
    const snapshot = () => canonicalJsonStringify(runIds.map(id => [
      f.current(id), f.database.authority.runResults.getInitialSettlement(id), receipts.ensureReceipt(id),
    ]));
    const before = snapshot();
    assert.equal(f.filing.imports(), 1, "only the other member has filed");
    assert.deepEqual(saves(f), [1, 1]);
    assert.equal(served(f, filing), true);
    const ucpathOpens = f.sessionOpens("ucpath");
    const command = f.runCommand("retry", f.current(filing.envelope.runId));
    assert.equal(f.canonical.kernel.execute(command).state, "applied");
    assert.equal(f.canonical.kernel.execute(command).state, "already-applied");
    const successor = await f.raw.step(f.parentRun, signal());
    assert.equal(successor.run.envelope.retryOf, filing.envelope.runId);
    assert.deepEqual(successor.run.input.parsed, filing.input.parsed);
    assert.equal(successor.outcome.state, "done");
    assert.equal(people(f).filings.length, 2);
    assert.equal(served(f, f.current(successor.run.envelope.runId)), false);
    assert.equal(snapshot(), before);
    const intents = f.database.authority.writeIntents.listByRun(successor.run.envelope.runId);
    assert.deepEqual(intents.map(intent => intent.status), ["committed"]);
    assert.deepEqual(intents.flatMap(intent => f.database.authority.writeAttempts.listByIntent(intent.writeIntentId).map(attempt => attempt.outcome.state)), ["committed"]);
    assert.equal(f.filing.failedOpens(), 1);
    assert.equal(f.filing.imports(), 2);
    assert.equal(f.sessionOpens("ucpath"), ucpathOpens);
    assert.deepEqual(saves(f), [1, 1]);
  });

  async function parkThenAnswerNotSaved(f: Fixture) {
    f.filing.next.page.lostClick = true;
    const { run: { envelope: { runId } }, outcome } = await f.raw.step(f.parentRun, signal());
    assert.equal(outcome.state, "parked-write");
    f.filing.next.page = {};
    const [intent] = f.database.authority.writeIntents.listByRun(runId);
    assert.ok(intent?.status === "parked");
    const { writeIntentId, currentAttemptId, generation, bindingProofDigest, idempotencyKeyDigest } = intent;
    const imports = f.filing.imports();
    assert.equal(f.canonical.kernel.execute({ commandId: randomUUID(), family: "run", source: "run-detail", type: "resolve-write-absent",
      requestedBy: "local-operator", requestedAt: f.clock.now().toISOString(), payload: { occurrenceKeyDigest: idempotencyKeyDigest },
      target: { runId, expectedVersion: f.current(runId).version, writeIntentId, writeAttemptId: currentAttemptId,
        intentGeneration: generation, bindingProofDigest } }).state, "applied");
    const stepped = await f.raw.step(f.parentRun, signal());
    assert.deepEqual(stepped.outcome, { state: "done", runId }, JSON.stringify(f.database.authority.failures.listByRun(runId)));
    assert.equal(f.filing.imports(), imports + 1);
    assert.equal(f.database.authority.writeIntents.get(writeIntentId)?.status, "committed");
    return f.current(runId);
  }

  it("Not saved on a filing that was never retried imports the page once more", async () => {
    const f = await begin(false);
    f.filing.next.unavailable = 0;
    const [, other] = f.children();
    assert.ok(other);
    assert.equal(f.canonical.kernel.execute(f.runCommand("pause", other)).state, "applied");
    assert.equal((await f.raw.step(f.parentRun, signal())).outcome.state, "yielded-delegation");
    const filed = await parkThenAnswerNotSaved(f);
    assert.equal(filed.envelope.retryOf, undefined);
    assert.equal(f.filing.imports(), 2);
  });

  it("Not saved on a Retry after the batch finished imports the page once more", async () => {
    const f = await begin(false);
    assert.equal((await f.raw.execute(f.parentRun, signal())).outcomes.at(-1)?.state, "failed");
    await settle(f);
    const { filing } = people(f);
    assert.equal(retry(f, filing).state, "applied");
    const filed = await parkThenAnswerNotSaved(f);
    assert.equal(filed.envelope.retryOf, filing.envelope.runId);
    assert.deepEqual(saves(f), [1, 1]);
  });

  it("records a failed filing in dry-run evidence without a Save, Import or Retry", async () => {
    const f = await begin(true);
    assert.equal((await f.raw.execute(f.parentRun, signal())).outcomes.at(-1)?.state, "failed");
    await settle(f);
    const { waiting: member, other, filing } = people(f);
    const root = f.current();
    assert.equal(root.lifecycle.state === "terminal" && root.lifecycle.outcome, "done");
    assert.equal(member.lifecycle.state === "terminal" && member.lifecycle.outcome, "done");
    const result = storedResult(f, member);
    const preview = readRunPreviewResult(result);
    assert.ok(preview);
    assert.equal(preview.externalCommit, "none");
    assert.equal(preview.steps.find(step => step.nodeId === "contact-preview")?.state, "transaction-preview");
    assert.equal(assertCites(f, result, "onbase-filing", { run: filing, lifecycle: "failed" }).manifest.join, "all-settled");
    assertCites(f, storedResult(f, root), "members", { run: member, lifecycle: "done" });
    assert.equal(served(f, filing), false);
    assert.equal(retry(f, filing).state, "rejected");
    for (const run of [member, other, filing]) assert.deepEqual(f.database.authority.writeIntents.listByRun(run.envelope.runId), []);
    assert.deepEqual(saves(f), [0, 0]);
    assert.equal(f.filing.imports(), 0);
  });
});

describe("retained block-parent filing", () => {
  const options = { failures: 0, filingFailures: 1 };
  let template: Awaited<ReturnType<typeof world.prepareTemplate>>;
  let f: Fixture;
  beforeAll(async () => {
    template = await world.prepareTemplate(options);
    await world.cleanup();
  });
  beforeEach(async () => { f = await world.reopenTemplate(template, options); });

  it("a filing that fails before its Import leaves the person failed at the filing step and serves Retry on the filing alone", () => {
    const { waiting, other, filing, filings } = people(f);
    assert.equal(filings.length, 1);
    assert.ok(filing.lifecycle.state === "terminal" && filing.lifecycle.outcome === "failed");
    assert.match(f.database.authority.failures.listByRun(filing.envelope.runId)[0]?.summary ?? "", /fixture-onbase-unavailable/u, "the failure names its cause");
    assert.deepEqual(f.database.authority.writeIntents.listByRun(filing.envelope.runId), []);
    assert.deepEqual(f.database.authority.writeIntents.listByRun(waiting.envelope.runId).map(intent => intent.status), ["committed"]);
    assert.ok(other.lifecycle.state === "terminal" && other.lifecycle.outcome === "done", "the other person is unaffected");
    assert.notEqual(f.current().lifecycle.state, "terminal");
    assert.deepEqual(rows(f), [
      { status: "failed", statusLabel: "Failed", runId: waiting.envelope.runId, workflowId: "emergency-contact-member", section: "logs" },
      { status: "done", statusLabel: "Saved", runId: other.envelope.runId, workflowId: "emergency-contact-member", section: "logs" },
    ]);
    assert.deepEqual(heldFilingLink(f), { runId: filing.envelope.runId, workflowId: "onbase", section: "logs" });
    assert.equal(served(f, filing), true);
    assert.equal(served(f, waiting), false);
    const before = canonicalJsonStringify([f.children(), filings]);
    assert.equal(retry(f, waiting).state, "rejected", "a member whose Save was issued is never retried");
    assert.equal(canonicalJsonStringify([f.children(), f.database.authority.runs.listChildren(waiting.envelope.runId)]), before);
    assert.deepEqual(saves(f), [1, 1]);
  });

  it("Retry of the filing imports once without another Save, then the person and the run read complete", async () => {
    const { filing } = people(f);
    const command = f.runCommand("retry", f.current(filing.envelope.runId));
    assert.equal(f.canonical.kernel.execute(command).state, "applied");
    assert.equal(f.canonical.kernel.execute(command).state, "already-applied");
    assert.equal(served(f, filing), false);
    await settle(f);
    assertComplete(f, filing.envelope.runId);
  });

  it("Retry of the filing is accepted while the parent is paused and completes after Resume", async () => {
    const { filing } = people(f);
    assert.equal(f.canonical.kernel.execute(f.runCommand("pause", f.current())).state, "applied");
    assert.equal(served(f, filing), true);
    assert.equal(retry(f, filing).state, "applied");
    assert.equal(f.canonical.kernel.execute(f.runCommand("resume", f.current())).state, "applied");
    await settle(f);
    assertComplete(f, filing.envelope.runId);
  });

  it("an Import with an unsure result parks the filing for the Saved / Not saved decision, serves no Retry and never imports again", async () => {
    const { filing, waiting } = people(f);
    f.filing.next.page.lostClick = true;
    assert.equal(retry(f, filing).state, "applied");
    const stepped = await f.raw.step(f.parentRun, signal());
    assert.equal(stepped.run.envelope.workflow, "onbase");
    const parked = f.current(stepped.run.envelope.runId);
    assert.equal(parked.lifecycle.state, "parked-write", JSON.stringify(stepped.outcome));
    assert.deepEqual(f.database.authority.writeIntents.listByRun(parked.envelope.runId).map(intent => intent.status), ["parked"]);
    assert.equal(f.filing.imports(), 1);
    assert.equal(served(f, parked), false);
    assert.equal(retry(f, parked).state, "rejected");
    assert.equal(served(f, waiting), false);
    assert.equal(retry(f, waiting).state, "rejected");
    await assert.rejects(f.raw.step(f.parentRun, signal()), "nothing is left to run while the decision is open");
    assert.equal(f.filing.imports(), 1);
    assert.deepEqual(saves(f), [1, 1]);
    assert.deepEqual(rows(f)[0], { status: "blocked", statusLabel: "Blocked", runId: waiting.envelope.runId, workflowId: "emergency-contact-member", section: "logs" });
    assert.deepEqual(heldFilingLink(f), { runId: parked.envelope.runId, workflowId: "onbase", section: "logs" });
  });

  for (const state of ["retried and queued again", "still failed"] as const) it(`Stop on the parent cancels the person whose filing is ${state}`, () => {
    const { filing } = people(f);
    if (state === "retried and queued again") assert.equal(retry(f, filing).state, "applied");
    assert.equal(f.canonical.kernel.execute({ ...f.runCommand("retry", f.current()), type: "cancel" }).state, "applied");
    const { waiting, filing: current } = people(f);
    if (state === "retried and queued again") {
      assert.equal(current.envelope.retryOf, filing.envelope.runId);
      assert.ok(current.lifecycle.state === "terminal" && current.lifecycle.outcome === "cancelled", JSON.stringify(current.lifecycle));
    } else assert.equal(current.envelope.runId, filing.envelope.runId);
    for (const run of [waiting, f.current()]) assert.ok(run.lifecycle.state === "terminal" && run.lifecycle.outcome === "cancelled", `${run.envelope.workflow} ${JSON.stringify(run.lifecycle)}`);
    assert.equal(served(f, current), true);
    assert.equal(f.filing.imports(), 0);
    assert.deepEqual(saves(f), [1, 1]);
  });

  it("Stop on the parent while the retried filing is running cancels it before any Import or further Save", async () => {
    const { filing } = people(f);
    assert.equal(retry(f, filing).state, "applied");
    const stop = () => f.canonical.kernel.execute({ ...f.runCommand("retry", f.current()), type: "cancel" });
    let running: RunRecord | undefined;
    f.filing.next.onOpen = () => { running = people(f).filing; assert.equal(stop().state, "applied"); };
    const stepped = await f.raw.step(f.parentRun, signal());
    assert.ok(running);
    assert.equal(running.envelope.retryOf, filing.envelope.runId);
    assert.equal(running.lifecycle.state, "running");
    assert.equal(stepped.run.envelope.runId, running.envelope.runId);
    assert.deepEqual(stepped.outcome, { state: "abandoned", runId: running.envelope.runId, reason: "cancelled" });
    const stopped = people(f);
    assert.equal(stopped.filing.envelope.runId, running.envelope.runId, "no further filing is admitted");
    assert.ok(stopped.filing.lifecycle.state === "terminal" && stopped.filing.lifecycle.outcome === "cancelled");
    assert.deepEqual(f.database.authority.writeIntents.listByRun(running.envelope.runId), []);
    assert.deepEqual([stopped.waiting, f.current()].map(run => [run.lifecycle.state, run.cancelRequested]), [["queued", true], ["queued", true]]);
    const active = f.database.authority.runtimeConfig.get();
    assert.ok(active);
    const { generation, settingsRevision, settingsFingerprint, configFingerprint } = active;
    for (let steps = 0; f.current().lifecycle.state !== "terminal"; steps++) {
      assert.ok(steps < 4, "the run must settle");
      const next = f.canonical.lifecycle.claimNext({ commandId: randomUUID(), workflow: f.parentRun.envelope.workflow,
        workerId: stepped.claim.workerId, runtimeConfig: { generation, settingsRevision, settingsFingerprint, configFingerprint } });
      assert.deepEqual(next, { state: "refused", refusal: { reason: "none-eligible", cancellationSettled: true } });
    }
    for (const run of [people(f).waiting, f.current()]) assert.ok(run.lifecycle.state === "terminal" && run.lifecycle.outcome === "cancelled", `${run.envelope.workflow} ${JSON.stringify(run.lifecycle)}`);
    assert.equal(served(f, people(f).filing), true);
    assert.equal(f.filing.imports(), 0);
    assert.deepEqual(saves(f), [1, 1]);
  });
});
