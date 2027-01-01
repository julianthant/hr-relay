import assert from "node:assert/strict";
import { afterAll, afterEach, describe, it, vi } from "vitest";
import * as buildId from "../../../src/backend/runtime/build-id.js";
import type { RunStateFact } from "../../../src/backend/storage/sqlite/run-state-facts.js";
import { UcpathHireProofSchema } from "../../../src/models/ui/ucpath-hire.js";
import { FingerprintSchema, GateIdSchema, IsoInstantSchema } from "../../../src/rules/identity/ids.js";
import { evaluateWriteResolutionBinding } from "../../../src/backend/runtime/writes/write-resolution-binding.js";
import type { TimelineEventRecord } from "../../../src/models/events/timeline.js";
import { createOnboardingRunWorld, historicalConcurrentHire } from "../../support/helpers/backend/onboarding-run-world.js";
import { answerParkedSave, claimAnsweredRun, parkedSaveOf } from "../../support/helpers/backend/parked-save-answer.js";

const world = createOnboardingRunWorld();
afterAll(world.close);
afterEach(async () => {
  vi.restoreAllMocks();
  await world.cleanup();
});
const signal = () => new AbortController().signal;
const OTHER_FINGERPRINT = FingerprintSchema.parse("b".repeat(64));

const updateRelay = () => vi.spyOn(buildId, "currentBuildId").mockReturnValue(OTHER_FINGERPRINT);
type Harness = Awaited<ReturnType<typeof world.executionFixture>>;
const hireCommits = (h: Harness) => h.hire.events.filter(event => event === "commit:hire").length;

async function parkedHire(landed = true) {
  const { h, root } = await historicalConcurrentHire(world);
  if (!landed) h.hire.rows.length = 0;
  return retainedSave(h, root, "ucpath/create-hire", 0);
}

async function parkedNewHire() {
  const h = await world.executionFixture(false, { match: "unique", selectedRow: true, mode: "new-hire",
    hire: { submitFailure: new Error("Synthetic lost hire response") } });
  const root = h.start();
  await h.execution.execute(root, signal());
  return retainedSave(h, root, "ucpath/create-hire", 1);
}

async function parkedProfile() {
  const h = await world.executionFixture(false, { match: "unique", selectedRow: true });
  const save = h.i9.saveProfile.bind(h.i9);
  h.i9.saveProfile = async capability => {
    await save(capability);
    throw new Error("Synthetic lost I-9 response");
  };
  const root = h.start();
  await h.execution.execute(root, signal());
  return retainedSave(h, root, "i9/create-profile", 1);
}

function retainedSave(h: Harness, root: ReturnType<Harness["start"]>, taskId: string, reviews: number) {
  const { runId } = root.envelope;
  const { intent } = parkedSaveOf(h.database, runId);
  assert.equal(intent.taskId, taskId);
  assert.equal(h.database.authority.gateResults.listByRun(runId).filter(row => String(row.gateId) === "hire-review").length, reviews);
  const effects = () => ({ calls: h.calls.length, i9: [...h.i9.events], hire: [...h.hire.events] });
  const answer = (type: Parameters<typeof answerParkedSave>[2]) =>
    answerParkedSave({ database: h.database, clock: h.clock, kernel: h.rawExecution.kernel }, runId, type);
  const before = effects();
  return { h, root, runId, intent, answer, assertUntouched: () => assert.deepEqual(effects(), before) };
}

async function assertStaysParked({ h, root, runId, intent, answer, assertUntouched }: ReturnType<typeof retainedSave>, type: "Saved" | "recheck-write") {
  updateRelay();
  assert.equal(answer(type).state, "applied");
  await h.rawExecution.execute(root, signal());
  const held = parkedSaveOf(h.database, runId).intent;
  assert.equal(held.currentAttemptId, intent.currentAttemptId);
  assert.equal(held.generation, intent.generation);
  assert.equal(held.recheck, undefined);
  if (type === "Saved") assert.equal(held.message, "Saved cannot confirm a write parked by an earlier Relay build.");
  assertUntouched();
}

function openedReview(events: readonly TimelineEventRecord[]): TimelineEventRecord {
  for (const row of events) {
    if (row.payload.kind !== "span" || row.payload.event.t !== "run.queued") continue;
    const { ts, workflow, pid, runId, attempt, traceId, spanPath } = row.payload.event;
    return { ...row, payload: { ...row.payload,
      event: { t: "gate.opened", ts, workflow, pid, runId, attempt, traceId, spanPath, gate: GateIdSchema.parse("hire-review") } } };
  }
  throw new Error("Expected the queued run event");
}

it("settles the hire once on Saved after a matching read", async () => {
  const { h, root, runId, intent, answer } = await parkedNewHire();
  const priorI9 = h.i9.events.slice();
  const { authority } = h.database;
  const otherIntents = () => authority.writeIntents.listByRun(runId).filter(row => row.writeIntentId !== intent.writeIntentId);
  const priorWrites = otherIntents();
  assert.equal(priorWrites.length, 2);
  assert.ok(priorWrites.every(row => row.status === "committed"));
  assert.equal(h.hire.rows.length, 1);
  const expected = UcpathHireProofSchema.parse({ ...h.hire.rows[0], kind: "ucpath-hire", source: "ss-smart-hr-detail-read" });
  assert.equal(expected.action, "HIR");
  assert.ok(expected.profileId);
  const attempts = () => authority.writeAttempts.listByIntent(intent.writeIntentId);
  const originalAttempts = attempts();
  assert.equal(originalAttempts.length, 1);
  assert.equal(originalAttempts[0]?.outcome.state, "parked");
  const beforeCheck = h.hire.events.length;
  const check = answer("recheck-write");
  assert.equal(check.state, "applied");
  await h.rawExecution.execute(root, signal());

  const held = parkedSaveOf(h.database, runId).intent;
  assert.equal(held.writeIntentId, intent.writeIntentId);
  assert.equal(held.currentAttemptId, intent.currentAttemptId);
  assert.equal(held.generation, intent.generation);
  assert.equal(held.bindingProofDigest, intent.bindingProofDigest);
  assert.equal(held.recheck, undefined);
  assert.deepEqual(attempts(), originalAttempts);
  assert.equal(held.authorityReason.evidence.kind, "proof");
  assert.equal(held.message, "Relay found a matching record in UCPath but cannot tell if this run saved it. Check UCPath, then answer again.");
  assert.deepEqual(h.hire.events.slice(beforeCheck), ["probe:hire"]);
  assert.equal(hireCommits(h), 1);
  assert.equal(authority.writeIntents.getPublication(intent.writeIntentId), undefined);
  assert.deepEqual(h.repository.runOperations(runId), []);

  const priorHireEvents = h.hire.events.length;
  const saved = answer("Saved");
  assert.equal(saved.state, "applied");
  assert.notEqual(saved.commandId, check.commandId);

  const done = await h.rawExecution.execute(root, signal());
  assert.ok(done.run?.lifecycle.state === "terminal" && done.run.lifecycle.outcome === "done", JSON.stringify(done.run?.lifecycle));
  const settled = authority.writeIntents.get(intent.writeIntentId);
  assert.ok(settled?.status === "committed");
  assert.equal(settled.generation, intent.generation);
  assert.equal(settled.currentAttemptId, intent.currentAttemptId);
  assert.equal(authority.writeIntents.listByRun(runId).filter(row => row.taskId === "ucpath/create-hire").length, 1);
  assert.equal(authority.writeIntents.getPublication(intent.writeIntentId)?.ledger.proofSource, "operator-attestation");
  assert.deepEqual(settled.completionProof.value, expected);
  assert.deepEqual(h.hire.events.slice(priorHireEvents), ["probe:hire", "probe:hire"]);
  assert.equal(hireCommits(h), 1);
  assert.deepEqual(h.i9.events, priorI9);
  assert.deepEqual(otherIntents(), priorWrites);
  const receipt = authority.runCheckpoints.listByRunAttempt(root.envelope.workflow, root.envelope.itemId, runId, root.envelope.attempt)
    .find(checkpoint => checkpoint.nodeId === "hire-receipt");
  assert.deepEqual(receipt?.output.value, expected);
});

async function assertConcurrentHireHold(type: "Saved" | "recheck-write") {
  const { h, root, runId, intent, answer } = await parkedHire();
  const reads = () => h.hire.events.filter(event => event === "probe:hire").length;
  const before = reads();
  const roster = h.library.read(h.id);
  const { writeIntents, writeAttempts, runCheckpoints } = h.database.authority;
  const [attempt] = writeAttempts.listByIntent(intent.writeIntentId);
  assert.ok(attempt?.outcome.state === "parked");
  assert.equal(answer(type).state, "applied");
  await h.rawExecution.execute(root, signal());
  const held = parkedSaveOf(h.database, runId).intent;
  assert.equal(held.currentAttemptId, intent.currentAttemptId);
  assert.equal(held.generation, intent.generation);
  assert.equal(held.recheck, undefined);
  assert.equal(held.parkedCode, "unknown");
  assert.equal(held.authorityReason.code, "inline-recovery-unknown");
  assert.equal(held.message, "Relay could not read the result in UCPath. Try again.");
  assert.deepEqual(writeAttempts.listByIntent(intent.writeIntentId).map(row => row.writeAttemptId), [attempt.writeAttemptId]);
  assert.equal(writeIntents.listByRun(runId).length, 1);
  assert.equal(writeIntents.getPublication(intent.writeIntentId), undefined);
  assert.ok(reads() > before);
  assert.equal(hireCommits(h), 1);
  assert.deepEqual(h.i9.events, []);
  assert.equal(runCheckpoints.listByRunAttempt(root.envelope.workflow, root.envelope.itemId, runId, root.envelope.attempt)
    .some(checkpoint => checkpoint.nodeId === "concurrent-hire-receipt"), false);
  assert.deepEqual(h.repository.runOperations(runId), []);
  assert.deepEqual(h.library.read(h.id), roster);
}

describe("an answer to a parked concurrent hire on the same Relay build", () => {
  it("reads once more and keeps the hire parked on Check again", async () => {
    await assertConcurrentHireHold("recheck-write");
  });

  it("reads again on Saved and holds a concurrent hire whose mode is unproved", async () => {
    await assertConcurrentHireHold("Saved");
  });
});

it.each(["the same Relay build", "another Relay build"])("binds a parked concurrent hire to its own step on %s", async build => {
  const { h, runId } = await parkedHire();
  if (build === "another Relay build") updateRelay();
  const { run, intent } = parkedSaveOf(h.database, runId);
  const bind = (bound: typeof intent) =>
    evaluateWriteResolutionBinding({ arm: "recheck", descriptor: h.descriptor, run, intent: bound, repositories: h.database.authority });
  const binding = bind(intent);
  assert.ok(binding.state !== "incompatible", JSON.stringify(binding));
  assert.equal(binding.node.id, "concurrent-hire-create");
  const unmatched = bind({ ...intent, bindingProof: { ...intent.bindingProof, afterPrepareSpanPath: `${run.envelope.traceId}/other/prepare` } });
  assert.ok(unmatched.state === "incompatible");
  assert.equal(unmatched.moved, "transaction-node");
});

const HELD_HIRE = "Relay found no saved record in UCPath and will not submit it again. Check UCPath. If the record is not there, choose Mark as failed.";

function assertHeldHire({ h, runId, intent }: Awaited<ReturnType<typeof parkedHire>>) {
  const { authority } = h.database;
  const held = parkedSaveOf(h.database, runId).intent;
  assert.equal(held.writeIntentId, intent.writeIntentId);
  assert.equal(held.currentAttemptId, intent.currentAttemptId);
  assert.equal(held.generation, intent.generation);
  assert.equal(held.recheck, undefined);
  assert.equal(held.message, HELD_HIRE);
  assert.equal(authority.writeIntents.listByRun(runId).length, 1);
}

it.each(["the same Relay build", "another Relay build"])("never submits a concurrent hire again on Not saved with an empty list on %s", async build => {
  const parkedRun = await parkedHire(false);
  const { h, root, runId, answer } = parkedRun;
  if (build === "another Relay build") updateRelay();
  const reads = (hire: Harness["hire"]) => hire.events.filter(event => event === "probe:hire").length;
  for (const attempt of ["first", "repeated"]) {
    const before = reads(h.hire);
    assert.equal(answer("resolve-write-absent").state, "applied");
    await h.rawExecution.execute(root, signal());
    assert.ok(reads(h.hire) > before, attempt);
    assertHeldHire(parkedRun);
  }
  assert.equal(answer("resolve-write-absent").state, "applied");
  const restarted = await h.restart();
  await restarted.rawExecution.execute(root, signal());
  const afterRestart = reads(restarted.hire);
  assert.ok(afterRestart > 0);
  assertHeldHire(parkedRun);
  assert.equal(answerParkedSave({ database: h.database, clock: h.clock, kernel: restarted.rawExecution.kernel }, runId, "resolve-write-absent").state, "applied");
  await restarted.rawExecution.execute(root, signal());
  assert.ok(reads(restarted.hire) > afterRestart);
  assertHeldHire(parkedRun);
  assert.equal(hireCommits(h), 1);
  assert.deepEqual(restarted.hire.events.filter(event => event !== "probe:hire"), []);
  assert.deepEqual([...h.i9.events, ...restarted.i9.events], []);
});

type Finished = Extract<RunStateFact, { kind: "step-finished" }>;
const alteredRecords: { label: string; change: (fact: Finished) => Finished | undefined }[] = [
  { label: "is missing", change: () => undefined },
  { label: "belongs to another run", change: fact => ({ ...fact, execution: `other-trace/${fact.execution.split("/").at(-1)}` }) },
  { label: "belongs to another gate", change: fact => ({ ...fact, execution: fact.execution.replace("/hire-review#", "/roster-choice#") }) },
  { label: "was recorded after the save started", change: fact => ({ ...fact, at: IsoInstantSchema.parse("2099-01-01T00:00:00.000Z") }) },
  { label: "says the step finished", change: fact => ({ ...fact, outcome: "done", notRunReason: null }) },
  { label: "gives another reason", change: fact => ({ ...fact, notRunReason: "branch-not-selected" }) },
];

describe("an answer given after a Relay update", () => {
  it.each(["Saved", "recheck-write"] as const)("keeps Create Hire parked without a read on %s", async type => {
    await assertStaysParked(await parkedHire(), type);
  });

  it.each(["Saved", "recheck-write"] as const)("keeps the I-9 profile parked without a read on %s", async type => {
    await assertStaysParked(await parkedProfile(), type);
  });

  it.each([
    { save: "Create Hire", park: () => parkedHire() },
    { save: "the I-9 profile", park: parkedProfile },
  ])("ends the run of $save on Mark as failed", async ({ park }) => {
    const { h, runId, intent, answer, assertUntouched } = await park();
    updateRelay();
    assert.equal(answer("fail-read-back").state, "applied");
    assert.deepEqual(claimAnsweredRun({ database: h.database, lifecycle: h.rawExecution.lifecycle }, runId),
      { state: "refused", refusal: { reason: "none-eligible", cancellationSettled: true } });
    const lifecycle = h.database.authority.runs.get(runId)?.lifecycle;
    assert.ok(lifecycle?.state === "terminal" && lifecycle.outcome === "failed");
    const kept = h.database.authority.writeIntents.get(intent.writeIntentId);
    assert.ok(kept?.status === "parked");
    assert.equal(kept.currentAttemptId, intent.currentAttemptId);
    assert.equal(kept.generation, intent.generation);
    assertUntouched();
  });

  it.each(alteredRecords)("refuses in plain words when the skipped review record $label", async ({ change }) => {
    const { h, runId, answer, assertUntouched } = await parkedHire();
    updateRelay();
    const before = parkedSaveOf(h.database, runId);
    let changed = 0;
    h.setRepositoryView(repositories => ({ ...repositories, runStateFacts: { ...repositories.runStateFacts,
      list: id => repositories.runStateFacts.list(id).flatMap(row => {
        if (row.fact.kind !== "step-finished" || !row.fact.execution.includes("/hire-review#")) return [row];
        changed += 1;
        const fact = change(row.fact);
        return fact === undefined ? [] : [{ ...row, fact }];
      }) } }));
    const results = (["Saved", "recheck-write"] as const).map(answer);
    h.setRepositoryView(undefined);
    assert.ok(changed > 0);
    for (const result of results) {
      assert.ok(result.state === "rejected");
      assert.equal(result.code, "invalid-state");
      assert.equal(result.message, "Relay cannot prove what the review step of this run decided, so it cannot use this answer. "
        + "The write remains parked. Check UCPath, then choose Mark as failed.");
    }
    assert.deepEqual(parkedSaveOf(h.database, runId), before);
    assertUntouched();
  });

  it("refuses in plain words when the review was also opened", async () => {
    const { h, runId, answer, assertUntouched } = await parkedHire();
    updateRelay();
    const before = parkedSaveOf(h.database, runId);
    h.setRepositoryView(repositories => ({ ...repositories, timelineEvents: { ...repositories.timelineEvents,
      page: request => request.spanTypes?.includes("gate.opened") === true
        ? [openedReview(repositories.timelineEvents.page({ runId, after: 0, limit: 1000, spanTypes: ["run.queued"] }))]
        : repositories.timelineEvents.page(request) } }));
    const result = answer("Saved");
    h.setRepositoryView(undefined);
    assert.ok(result.state === "rejected" && result.code === "invalid-state");
    assert.match(result.message, /^Relay cannot prove what the review step of this run decided/u);
    assert.deepEqual(parkedSaveOf(h.database, runId), before);
    assertUntouched();
  });

  it("refuses in plain words when the workflow contract changed too", async () => {
    const { h, runId, answer, assertUntouched } = await parkedHire();
    updateRelay();
    const before = parkedSaveOf(h.database, runId);
    h.setRepositoryView(repositories => ({ ...repositories, runs: { ...repositories.runs, get: id => {
      const run = repositories.runs.get(id);
      return run === undefined ? undefined : { ...run, envelope: { ...run.envelope, contractFingerprint: OTHER_FINGERPRINT } };
    } } }));
    const result = answer("Saved");
    h.setRepositoryView(undefined);
    assert.ok(result.state === "rejected" && result.code === "invalid-state");
    assert.deepEqual(parkedSaveOf(h.database, runId), before);
    assertUntouched();
  });
});
