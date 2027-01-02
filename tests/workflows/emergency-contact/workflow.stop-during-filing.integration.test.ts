import assert from "node:assert/strict";
import { PDFDocument } from "@cantoo/pdf-lib";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, it, vi } from "vitest";
import { availableSections } from "../../../src/backend/runs/queries/run-detail/availability.js";
import { readDelegationEvidence } from "../../../src/backend/storage/sqlite/delegation-authority.js";
import type { AuthorityRepositories } from "../../../src/backend/storage/sqlite/authority-repositories.js";
import { z } from "zod";
import { extractOnbasePage } from "../../../src/backend/systems/onbase/tasks/read-source-page.js";
import { OnbaseTargetSchema, type OnbaseTarget } from "../../../src/models/systems/onbase/import-document.js";
import type { RunRecord } from "../../../src/models/run/record.js";
import { NodeIdSchema, type RunId } from "../../../src/rules/identity/ids.js";
import { TransactionOutcomeSchema } from "../../../src/rules/write-safety/write-safety-primitives.js";
import { createEmergencyContactRetryWorld } from "../../support/helpers/backend/emergency-contact-retry-world.js";
import { replaceOcrAuditRead } from "../../support/helpers/backend/ocr-proof-reads.js";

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

async function parkedFiling(stopped: boolean) {
  let stopResult: ReturnType<typeof stop> | undefined;
  f.filing.next.page = {
    get lostClick() {
      if (stopped) stopResult ??= stop(f);
      return true;
    },
  };
  const { run: { envelope: { runId } } } = await f.raw.step(f.parentRun, signal());
  assert.equal(stopResult?.state, stopped ? "applied" : undefined);
  assert.notEqual(f.current(runId).envelope.retryOf, undefined, "the filing is a Retry replacement");
  f.filing.next.page = {};
  return runId;
}

function parkedIntent(runId: RunId) {
  const [intent, ...others] = f.database.authority.writeIntents.listByRun(runId);
  assert.deepEqual(others, []);
  assert.ok(f.current(runId).lifecycle.state === "parked-write" && intent?.status === "parked");
  return intent;
}

function answer(runId: RunId, choice: "Saved" | "Not saved" | "Check again", expectedVersion: number = f.current(runId).version) {
  const intent = parkedIntent(runId);
  const payload = { occurrenceKeyDigest: intent.idempotencyKeyDigest };
  const commandId = randomUUID();
  const { state } = f.canonical.kernel.execute({ commandId, family: "run", source: "run-detail",
    requestedBy: "local-operator", requestedAt: f.clock.now().toISOString(),
    target: { runId, expectedVersion, writeIntentId: intent.writeIntentId, writeAttemptId: intent.currentAttemptId,
      intentGeneration: intent.generation, bindingProofDigest: intent.bindingProofDigest },
    ...(choice === "Not saved" ? { type: "resolve-write-absent", payload }
      : { type: "recheck-write", payload: choice === "Saved" ? { ...payload, operatorConfirmedSaved: true } : payload }) });
  return { commandId, state };
}

async function finish(stepped: Awaited<ReturnType<Fixture["raw"]["step"]>>, stopped: boolean) {
  if (stopped) settle(f, stepped);
  for (let steps = 0; f.current().lifecycle.state !== "terminal"; steps++) {
    assert.ok(steps < 8, "the run must settle");
    assert.equal((await f.raw.step(f.parentRun, signal())).outcome.state, "done");
  }
  const { waiting } = people(f);
  for (const run of [waiting, f.current()]) {
    assert.equal(run.lifecycle.state === "terminal" && run.lifecycle.outcome, stopped ? "cancelled" : "done", run.envelope.workflow);
  }
  assert.deepEqual(saves(f), [1, 1]);
}

function assertFiledOnce(runId: RunId) {
  const { writeIntents, writeAttempts } = f.database.authority;
  const intents = writeIntents.listByRun(runId);
  assert.deepEqual(intents.map(intent => intent.status), ["committed"]);
  assert.deepEqual(intents.map(intent => writeAttempts.listByIntent(intent.writeIntentId).length), [1]);
  assert.equal(f.filing.imports(), 1);
}

it.each([["without a Stop", false], ["under a stopped batch", true]] as const)(
  "Saved on a Retry replacement %s keeps the one Import and settles the run", async (_name, stopped) => {
    const runId = await parkedFiling(stopped);
    f.filing.next.page = { saved: f.filing.saved() };
    assert.equal(answer(runId, "Saved").state, "applied");
    const stepped = await f.raw.step(f.parentRun, signal());
    assert.deepEqual(stepped.outcome, { state: "done", runId });
    await finish(stepped, stopped);
    assertFiledOnce(runId);
  });

it.each([["without a Stop", false], ["under a stopped batch", true]] as const)(
  "Check again on a Retry replacement %s reads once more, then Saved keeps the one Import", async (_name, stopped) => {
    const runId = await parkedFiling(stopped);
    f.filing.next.page = { saved: f.filing.saved() };
    assert.equal(answer(runId, "Check again").state, "applied");
    assert.equal((await f.raw.step(f.parentRun, signal())).outcome.state, "parked-write");
    parkedIntent(runId);
    assert.equal(f.filing.imports(), 1);
    assert.equal(answer(runId, "Saved").state, "applied");
    const stepped = await f.raw.step(f.parentRun, signal());
    assert.deepEqual(stepped.outcome, { state: "done", runId });
    await finish(stepped, stopped);
    assertFiledOnce(runId);
  });

async function retryAfterLookupFailure(offset: number) {
  const admittedAt = f.clock.nowMs();
  if (offset < 0) f.clock.advanceWall(1 - offset);
  f.filing.next.page = { noMatch: true };
  const failed = await f.raw.step(f.parentRun, signal());
  assert.equal(failed.outcome.state, "failed");
  const { workflow, itemId, runId, attempt } = failed.run.envelope;
  const { runCheckpoints, writeIntents } = f.database.authority;
  const [source] = runCheckpoints.listByAttempt(workflow, itemId, "source-page", attempt);
  assert.ok(source && source.runId === runId);
  assert.ok(f.filing.pages[0]?.actions.includes("upload"));
  assert.deepEqual(writeIntents.listByRun(runId), []);
  assert.equal(f.filing.imports(), 0);
  f.filing.next.page = {};
  const retryAt = Date.parse(source.writtenAt) + offset;
  assert.ok(retryAt >= admittedAt, "the clock reversal must keep Retry after existing delegation admission");
  f.clock.setWall(new Date(retryAt));
  assert.equal(f.canonical.kernel.execute(f.runCommand("retry", f.current(runId))).state, "applied");
  const { filing } = people(f);
  assert.equal(filing.envelope.retryOf, runId);
  assert.equal(filing.envelope.continuation?.checkpoints.find(row => row.nodeId === "source-page")?.runId, runId);
  return { source, filing };
}

it.each([0, -1000])("held Retry reloads the approved page at a clock offset of %i ms", async offset => {
  const contact = confirmedContact(f);
  const { source, filing } = await retryAfterLookupFailure(offset);
  const target = OnbaseTargetSchema.parse(source.output.value);
  const stepped = await f.raw.step(f.parentRun, signal());
  assert.deepEqual(stepped.outcome, { state: "done", runId: filing.envelope.runId });
  assert.equal(f.filing.pages.length, 2);
  const { workflow, itemId, runId, attempt } = filing.envelope;
  const [reloaded, ...extra] = f.database.authority.runCheckpoints.listByRunNodeAttempt({ workflowId: workflow, itemId, runId, attempt, nodeId: source.nodeId });
  assert.ok(reloaded);
  assert.deepEqual(extra, []);
  assert.equal(Date.parse(reloaded.writtenAt) - Date.parse(source.writtenAt), offset);
  assert.deepEqual(reloaded.output.value, target);
  const [saved] = f.filing.saved();
  assert.ok(saved);
  assert.equal(saved.eid, target.ucpathId);
  assert.equal(createHash("sha256").update(saved.bytes).digest("hex"), target.pageSha256);
  await finish(stepped, false);
  assertFiledOnce(filing.envelope.runId);
  assert.deepEqual(confirmedContact(f), contact);
});

async function stepWithPageFault(condition: "changed" | "unreadable", target: OnbaseTarget) {
  const otherPage = await extractOnbasePage(f.filing.bytes, target.sourcePage === 1 ? 2 : 1);
  assert.notEqual(createHash("sha256").update(otherPage).digest("hex"), target.pageSha256);
  const extraction = vi.spyOn(PDFDocument.prototype, "save");
  try {
    if (condition === "changed") extraction.mockResolvedValueOnce(Uint8Array.from(otherPage));
    else extraction.mockRejectedValueOnce(new Error("fixture-page-unreadable"));
    const { outcome } = await f.raw.step(f.parentRun, signal());
    assert.equal(extraction.mock.calls.length, 1);
    return outcome;
  } finally {
    extraction.mockRestore();
  }
}

it.each(["changed", "unreadable"] as const)("held Retry refuses a %s page before replacing retained evidence", async condition => {
  const { source, filing } = await retryAfterLookupFailure(0);
  const { runId, workflow, itemId } = filing.envelope;
  const { runCheckpoints, writeIntents, failures } = f.database.authority;
  const outcome = await stepWithPageFault(condition, OnbaseTargetSchema.parse(source.output.value));
  assert.equal(outcome.state, "failed");
  assert.match(failures.listByRun(runId)[0]?.summary ?? "", /page|PDF/iu);
  assert.deepEqual(runCheckpoints.listByItem(workflow, itemId).filter(row => row.nodeId === "source-page"), [source]);
  assert.deepEqual(writeIntents.listByRun(runId), []);
  assert.equal(f.filing.imports(), 0);
  assert.deepEqual(saves(f), [1, 1]);
});

it.each(["missing", "altered at the same length"] as const)("held Retry refuses when the original PDF file is %s", async problem => {
  const { source, filing } = await retryAfterLookupFailure(0);
  const { runId, workflow, itemId } = filing.envelope;
  const { runCheckpoints, writeIntents, failures } = f.database.authority;
  const target = OnbaseTargetSchema.parse(source.output.value);
  const file = join(f.admission.artifactRoot, `${target.document.sha256}.artifact`);
  const original = readFileSync(file);
  const actions = () => f.filing.pages.flatMap(page => page.actions);
  const before = actions();
  if (problem === "missing") rmSync(file);
  else {
    const stored = z.looseObject({ payloadBase64: z.string() }).parse(JSON.parse(original.toString("utf8")));
    const altered = Buffer.from(stored.payloadBase64, "base64");
    assert.equal(altered.length, target.document.bytes);
    altered.writeUInt8(altered.readUInt8(0) ^ 1, 0);
    assert.notEqual(createHash("sha256").update(altered).digest("hex"), target.document.sha256);
    writeFileSync(file, JSON.stringify({ ...stored, payloadBase64: altered.toString("base64") }));
  }
  try {
    using load = vi.spyOn(PDFDocument, "load");
    const { outcome } = await f.raw.step(f.parentRun, signal());
    assert.equal(outcome.state, "failed");
    assert.equal(load.mock.calls.length, 0);
    const failure = failures.listByRun(runId).find(row => row.nodeId === "source-page");
    assert.equal(failure?.code, "ONBASE_IMPORT_UNPROVED");
    assert.match(failure.summary, /restore access to the original PDF/iu);
    assert.deepEqual(runCheckpoints.listByItem(workflow, itemId).filter(row => row.nodeId === "source-page"), [source]);
    assert.deepEqual(writeIntents.listByRun(runId), []);
    assert.deepEqual(actions(), before);
    assert.equal(f.filing.imports(), 0);
    assert.deepEqual(saves(f), [1, 1]);
  } finally {
    writeFileSync(file, original, { mode: 0o600 });
  }
  assert.equal(f.canonical.kernel.execute(f.runCommand("retry", f.current(runId))).state, "applied");
  const recovered = await f.raw.step(f.parentRun, signal());
  assert.equal(recovered.outcome.state, "done");
  const { runId: recoveredId, attempt } = recovered.run.envelope;
  const [reloaded] = runCheckpoints.listByRunNodeAttempt({ workflowId: workflow, itemId, runId: recoveredId, attempt, nodeId: "source-page" });
  assert.deepEqual(reloaded?.output.value, target);
  await finish(recovered, false);
  assertFiledOnce(recoveredId);
  assert.deepEqual(f.filing.saved().map(page => Buffer.from(page.bytes)), [Buffer.from(await extractOnbasePage(f.filing.bytes, target.sourcePage))]);
});

it("Not saved on a held Retry replacement without a Stop keeps the filing waiting while its new Import cannot start", async () => {
  const runId = await parkedFiling(false);
  const original = parkedIntent(runId);
  const { authority } = f.database;
  for (const _answer of ["first", "second"]) {
    assert.equal(answer(runId, "Not saved").state, "applied");
    assert.equal((await f.raw.step(f.parentRun, signal())).outcome.state, "parked-write");
    const held = parkedIntent(runId);
    assert.equal(held.message, "Relay found no saved record in OnBase, but it could not start the new save. Nothing was saved again. Try again.");
    assert.equal(held.currentAttemptId, original.currentAttemptId);
    assert.deepEqual(authority.failures.listByRun(runId), []);
    assert.equal(authority.writeAttempts.listByIntent(original.writeIntentId).length, 1);
    assert.equal(f.filing.imports(), 1);
  }
  assert.equal(f.canonical.kernel.execute(f.runCommand("retry", f.current(runId))).state, "rejected");
  assert.deepEqual(saves(f), [1, 1]);
});

it("Not saved on a filing under a stopped batch imports nothing again, then the person and the run settle cancelled", async () => {
  const runId = await parkedFiling(true);
  const { writeIntentId } = parkedIntent(runId);
  assert.equal(answer(runId, "Not saved").state, "applied");
  const stepped = await f.raw.step(f.parentRun, signal());
  assert.deepEqual(stepped.outcome, { state: "abandoned", runId, reason: "cancelled" });
  await finish(stepped, true);
  const { lifecycle } = f.current(runId);
  assert.equal(lifecycle.state === "terminal" && lifecycle.outcome, "cancelled");
  const { writeIntents, writeAttempts } = f.database.authority;
  assert.equal(writeIntents.get(writeIntentId)?.status, "retryable");
  assert.equal(writeAttempts.listByIntent(writeIntentId).length, 1);
  assert.equal(f.filing.imports(), 1);
});

const filingEvidence = (repositories: AuthorityRepositories) =>
  readDelegationEvidence(repositories, people(f).waiting.envelope.runId, "onbase-filing");

it.each([["no answer", false], ["an answer that was not applied", true]] as const)(
  "refuses a Retry replacement whose start has %s", async (_name, answered) => {
    const runId = await parkedFiling(false);
    const { authority } = f.database;
    if (answered) {
      const { commandId, state } = answer(runId, "Saved", f.current(runId).version - 1);
      assert.equal(state, "conflict");
      assert.equal(authority.commandAudits.findByCommand(commandId)?.result.state, "conflict");
      assert.deepEqual(authority.commands.listRunWriteAnswers(runId).map(command => command.commandId), [commandId]);
    }
    const parked = f.current(runId);
    const started = { ...parked, envelope: { ...parked.envelope, startAt: NodeIdSchema.parse("import-document") } };
    assert.throws(() => filingEvidence({ ...authority, runs: { ...authority.runs, get: id => id === runId ? started : authority.runs.get(id) } }),
      /delegation-retry-options-mismatch/u);
    assert.equal(f.filing.imports(), 1);
  });

it("refuses a Retry replacement whose start is proved only by another run's answer", async () => {
  const runId = await parkedFiling(false);
  const { commandId, state } = answer(runId, "Saved");
  assert.equal(state, "applied");
  const { authority } = f.database;
  assert.throws(() => filingEvidence(authority), /delegation-outcome-not-terminal/u);
  const audit = authority.commandAudits.findByCommand(commandId);
  assert.ok(audit?.writeResolution?.status === "parked");
  const { writeResolution } = audit;
  const foreign = { ...audit, writeResolution: { ...writeResolution, runId: people(f).waiting.envelope.runId } };
  assert.throws(() => filingEvidence(replaceOcrAuditRead(authority, commandId, foreign)), /delegation-retry-options-mismatch/u);
  assert.equal(f.filing.imports(), 1);
});
