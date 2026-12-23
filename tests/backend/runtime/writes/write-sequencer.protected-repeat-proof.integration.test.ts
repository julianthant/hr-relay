import { PositiveIntSchema } from "../../../../src/rules/identity/ids.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, it, vi } from "vitest";
import { previewRerunWarnings, RerunRefusedError } from "../../../../src/backend/runs/start/rerun.js";
import { validateReviewCheckpoint, WriteParkedError } from "../../../../src/backend/runtime/writes/write-sequencer.js";
import { RunRecordSchema } from "../../../../src/models/run/record.js";
import { repeatEvidenceDigest } from "../../../../src/models/run/rerun.js";
import { ProtectedInputBindingsSchema } from "../../../../src/models/write-safety/protected-input.js";
import { TaskError } from "../../../../src/workflow-kit/errors.js";
import { absentProbeEvidence, WriteFixtureCommit, WRITE_FIXTURE_EID, WRITE_FIXTURE_KEY, WRITE_FIXTURE_NODE_ID, WRITE_FIXTURE_NOW } from "../../../support/fixtures/write-sequencer-contracts.js";
import { oneTimeWriteDescriptor, unprovableWriteFixture, writeFixtureDescriptor, writeFixtureQueuedRun } from "../../../support/fixtures/write-sequencer-descriptors.js";
import { createWriteSequencerTestWorld } from "../../../support/helpers/backend/write-sequencer-world.js";

const { harness, claimRunning, contextFor, intentByKey, attemptingIntentFixture, cleanup } = createWriteSequencerTestWorld();
afterEach(cleanup);

async function authorizedRepeat() {
  const h = await harness();
  const original = claimRunning(h.database, h.clock);
  const proof = { transactionId: "T123456", documentNumber: "12345678" };
  h.world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW));
  h.world.commitOutput = proof;
  await h.execute(contextFor(original.run, original.claim));
  const baseline = intentByKey(h.database);
  assert.ok(baseline?.status === "committed");
  const source = cancelRun(h, original);

  const protectedBindings = ProtectedInputBindingsSchema.parse([{ kind: "test-data-local", inputPath: "documentNumber",
    name: "separationsKualiFinalizationCanaryDocumentNumber", sourceId: randomUUID() }]);
  const warning = { nodeId: WRITE_FIXTURE_NODE_ID, taskId: baseline.taskId, system: baseline.system,
    businessKeyDigest: baseline.idempotencyKeyDigest, writeIntentId: baseline.writeIntentId,
    evidenceDigest: repeatEvidenceDigest(baseline, protectedBindings) };
  const queued = RunRecordSchema.parse(writeFixtureQueuedRun({ runId: randomUUID() }));
  const repeat = claimRunning(h.database, h.clock, { ...queued, envelope: { ...queued.envelope,
    attempt: 2, retryOf: original.run.envelope.runId, sourceBound: {
      source: { runId: original.run.envelope.runId, expectedVersion: source.run.version, intent: "rerun", selectedStepKeys: [WRITE_FIXTURE_NODE_ID] },
      warnings: [warning], acknowledgment: "a".repeat(64), warningDigest: "a".repeat(64),
      confirmationCommandId: randomUUID(), protectedBindings,
    } } });
  h.world.events.length = 0;
  h.world.probeResults.push({ state: "present", proof });
  return { h, baseline, repeat, proof };
}

async function releasedAbsence() {
  const h = await harness();
  const { run, claim } = claimRunning(h.database, h.clock);
  const initial = attemptingIntentFixture(run.envelope.runId);
  assert.equal(h.database.authority.writeIntents.fenceAttempt({ ...initial, claim }).state, "fenced");
  const { writeIntentId } = initial.intent;
  h.database.authority.writeIntents.settleRetryable({
    writeIntentId, generation: 1, expectedVersion: 1, now: WRITE_FIXTURE_NOW,
    settlement: { state: "operator-confirmed-absent", writeIntentId, generation: 1,
      operator: "local-operator", confirmedAt: WRITE_FIXTURE_NOW },
  });
  const before = intentByKey(h.database);
  assert.equal(before?.status, "retryable");
  return { h, run, claim, before };
}

it("refuses a prior absence release when the current contract cannot prove absence", async () => {
  const { h, run, claim, before } = await releasedAbsence();
  await assert.rejects(h.execute(contextFor(run, claim, unprovableWriteFixture().descriptor)), /empty form/u);
  assert.deepEqual(intentByKey(h.database), before);
  assert.deepEqual(h.world.events, []);
});

it("refuses a prior absence release when the step keeps an absent save parked", async () => {
  const { h, run, claim, before } = await releasedAbsence();
  const context = contextFor(run, claim);
  await assert.rejects(h.execute({ ...context, node: { ...context.node, onAbsence: "stay-parked" } }), /so Relay will not submit it again/u);
  assert.deepEqual(intentByKey(h.database), before);
  assert.deepEqual(h.world.events, []);
});

it("previews an empty form before prepare without settling an unprovable write", async () => {
  const h = await harness();
  const { run, claim } = claimRunning(h.database, h.clock, writeFixtureQueuedRun({ dryRun: true }));
  const absent = absentProbeEvidence(WRITE_FIXTURE_NOW);
  h.world.probeResults.push(absent);
  const preview = await h.executeDryRun(contextFor(run, claim, unprovableWriteFixture().descriptor, true));
  assert.deepEqual(preview.probe, absent);
  assert.ok(preview.outcome.state === "would-prepare" && preview.outcome.subject.state === "match");
  assert.ok(preview.outcome.prepare);
  assert.ok(!("disposition" in preview) && !("output" in preview));
  assert.deepEqual(h.world.events.slice(0, 2), ["probe", "prepare"]);
  assert.ok(!h.world.events.some(event => event.startsWith("commit-click:")));
  assert.equal(intentByKey(h.database), undefined);
});

it("refuses an enqueued dry run even when the caller requests a real write", async () => {
  const h = await harness();
  const { run, claim } = claimRunning(h.database, h.clock, writeFixtureQueuedRun({ dryRun: true }));
  const context = contextFor(run, claim, writeFixtureDescriptor, false);
  await assert.rejects(h.execute(context), /enqueued as a dry run/u);
  assert.deepEqual(h.world.events, []);
  assert.equal(intentByKey(h.database), undefined);
});

it.each(["commit", "prepare"] as const)("binds the %s input before probing or reusing a completed write", async arm => {
  const { h, repeat, baseline } = await authorizedRepeat();
  const context = contextFor(repeat.run, repeat.claim);
  const bind = () => { throw new Error("binding refused"); };
  const node = { ...context.node, [arm]: { ...context.node[arm], bind } };
  await assert.rejects(h.execute({ ...context, node }), /binding refused/u);
  assert.deepEqual(h.world.events, []);
  assert.deepEqual(intentByKey(h.database), baseline);
});

it("rejects an immutable retired key before probing a new one-time transaction", async () => {
  const { h, baseline, repeat } = await authorizedRepeat();
  const context = contextFor(repeat.run, repeat.claim, oneTimeWriteDescriptor());
  const { commit } = context.node;
  const { writeSafety } = commit.uses;
  const idempotency = { ...writeSafety.idempotency, key: () => "replacement-fixture-key",
    retiredKeys: [{ key: writeSafety.idempotency.key, reason: "The earlier target is incomplete." }] };
  const uses = { ...commit.uses, writeSafety: { ...writeSafety, idempotency } };
  const node = { ...context.node, commit: { ...commit, uses } };
  await assert.rejects(h.execute({ ...context, node }), /immutable retired-key intent/u);
  assert.deepEqual(h.world.events, []);
  assert.deepEqual(h.database.authority.writeIntents.listByRun(repeat.run.envelope.runId), []);
  assert.deepEqual(intentByKey(h.database), baseline);
});

async function parkedSave() {
  const h = await harness();
  const { run, claim } = claimRunning(h.database, h.clock);
  h.world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW));
  h.world.commitThrows = new Error("browser crashed mid-click");
  await assert.rejects(h.execute(contextFor(run, claim)), WriteParkedError);
  return { h, runId: run.envelope.runId };
}

async function parkedRepeat() {
  const { h, repeat, proof } = await authorizedRepeat();
  h.world.commitOutput = proof;
  await assert.rejects(h.execute(contextFor(repeat.run, repeat.claim)), WriteParkedError);
  return { h, runId: repeat.run.envelope.runId };
}

function withRetiredKey(context: ReturnType<typeof contextFor>) {
  const { commit } = context.node;
  const { writeSafety } = commit.uses;
  const idempotency = { ...writeSafety.idempotency, key: () => "replacement-fixture-key",
    retiredKeys: [{ key: writeSafety.idempotency.key, reason: "The earlier target is incomplete." }] };
  return { ...context, node: { ...context.node, commit: { ...commit, uses: { ...commit.uses, writeSafety: { ...writeSafety, idempotency } } } } };
}

const sameContext = (context: ReturnType<typeof contextFor>) => context;

it.each([
  { run: "real run", key: "the same key", dryRun: false, park: parkedSave, prepare: sameContext, message: /parked/u },
  { run: "dry run", key: "the same key", dryRun: true, park: parkedSave, prepare: sameContext, message: /parked/u },
  { run: "real run", key: "a retired key", dryRun: false, park: parkedSave, prepare: withRetiredKey, message: /immutable retired-key intent/u },
  { run: "dry run", key: "a retired key", dryRun: true, park: parkedSave, prepare: withRetiredKey, message: /immutable retired-key intent/u },
  { run: "real run", key: "a repeat of the record", dryRun: false, park: parkedRepeat, prepare: sameContext, message: /unresolved write occurrence/u },
  { run: "dry run", key: "a repeat of the record", dryRun: true, park: parkedRepeat, prepare: sameContext, message: /unresolved write occurrence/u },
] as const)("names the earlier save when a $run meets one that waits under $key", async ({ dryRun, park, prepare, message }) => {
  const { h, runId } = await park();
  const [earlier] = h.database.authority.writeIntents.listByRun(runId);
  assert.ok(earlier?.status === "parked");
  const { run, claim } = claimRunning(h.database, h.clock, writeFixtureQueuedRun({ runId: randomUUID(), itemId: randomUUID(), dryRun }));
  h.world.events.length = 0;
  await assert.rejects((dryRun ? h.executeDryRun : h.execute)(prepare(contextFor(run, claim, undefined, dryRun))), (error: unknown) => {
    assert.ok(error instanceof TaskError, String(error));
    assert.equal(error.code, "EARLIER_SAVE_UNRESOLVED");
    assert.equal(error.earlierWriteIntentId, earlier.writeIntentId);
    assert.match(error.message, message);
    return true;
  });
  assert.deepEqual(h.world.events, []);
  assert.deepEqual(h.database.authority.writeIntents.listByRun(run.envelope.runId), []);
  assert.deepEqual(h.database.authority.writeIntents.get(earlier.writeIntentId), earlier);
});

it("refuses a repeat of a one-time transaction while planning and before an acknowledged replay can prepare", async () => {
  const { h, baseline, repeat } = await authorizedRepeat();
  const descriptor = oneTimeWriteDescriptor();
  const { sourceBound } = repeat.run.envelope;
  assert.ok(sourceBound);
  assert.equal(previewRerunWarnings(h.database.authority, writeFixtureDescriptor, sourceBound.source).warnings.length, 1);
  assert.throws(() => previewRerunWarnings(h.database.authority, descriptor, sourceBound.source), (error: unknown) =>
    error instanceof RerunRefusedError && error.code === "invalid-state" && /one-time transaction/u.test(error.message));
  await assert.rejects(h.execute(contextFor(repeat.run, repeat.claim, descriptor)), /one-time transaction/u);
  assert.deepEqual(h.world.events, []);
  assert.deepEqual(h.database.authority.writeIntents.listByRun(repeat.run.envelope.runId), []);
  assert.deepEqual(intentByKey(h.database), baseline);
});

for (const repeatedReceipt of ["same", "new"] as const) {
  it(`checks a ${repeatedReceipt} receipt against the protected baseline of an authorized repeat`, async () => {
    const { h, baseline, repeat, proof } = await authorizedRepeat();
    h.world.commitOutput = repeatedReceipt === "same" ? proof : { ...proof, transactionId: "T234567" };

    const execution = h.execute(contextFor(repeat.run, repeat.claim));
    if (repeatedReceipt === "same") {
      await assert.rejects(execution, (error: unknown) => error instanceof WriteParkedError && error.parkCode === "unknown");
    } else {
      await execution;
    }
    const [intent] = h.database.authority.writeIntents.listByRun(repeat.run.envelope.runId);
    assert.equal(intent?.status, repeatedReceipt === "same" ? "parked" : "committed");
    assert.equal(h.world.events.filter(event => event.startsWith("commit-click:")).length, 1);
    assert.deepEqual(intentByKey(h.database), baseline);
  });
}

function matchingContext(context: ReturnType<typeof contextFor>, eid: string) {
  const { commit } = context.node;
  const { writeSafety, input } = commit.uses;
  const idempotency = { ...writeSafety.idempotency, repeat: "forbidden" as const, key: () => WRITE_FIXTURE_KEY };
  const matchesRetainedProof = (request: unknown, proof: unknown) =>
    WriteFixtureCommit.input.parse(request).eid === WriteFixtureCommit.output.parse(proof).documentNumber;
  const uses = { ...commit.uses, writeSafety: { ...writeSafety, idempotency, matchesRetainedProof } };
  return { ...context, node: { ...context.node, commit: { uses, bind: () => input.parse({ eid }) } } };
}

it.each(["admission", "preview"] as const)("checks a positive %s probe against the request before reporting presence", async path => {
  const h = await harness();
  const dry = path === "preview";
  const { run, claim } = claimRunning(h.database, h.clock, writeFixtureQueuedRun({ dryRun: dry }));
  const context = contextFor(run, claim, oneTimeWriteDescriptor(), dry);
  const execute = (eid: string) => (dry ? h.executeDryRun : h.execute)(matchingContext(context, eid));
  const proof = { transactionId: "T123456", documentNumber: WRITE_FIXTURE_EID };
  for (const [eid, observed] of [["10000002", proof], [WRITE_FIXTURE_EID, { transactionId: proof.transactionId }]] as const) {
    h.world.probeResults.push({ state: "present", proof: observed });
    await assert.rejects(execute(eid), /proof does not match/u);
    assert.equal(intentByKey(h.database), undefined);
    assert.deepEqual(h.database.authority.runCheckpoints.listByItem(run.envelope.workflow, run.envelope.itemId), []);
  }
  h.world.probeResults.push({ state: "present", proof });
  const matched = matchingContext(context, WRITE_FIXTURE_EID);
  if (dry) {
    assert.deepEqual((await h.executeDryRun(matched)).outcome, { state: "already-present", proofSource: "live-probe" });
    assert.equal(intentByKey(h.database), undefined);
  } else {
    assert.deepEqual(await h.execute(matched), { disposition: "already-present", proofSource: "live-probe", proof, output: proof });
    assert.equal(intentByKey(h.database)?.status, "observed-present");
  }
  assert.deepEqual(h.world.events, ["probe", "probe", "probe"]);
});

async function lostResponse(eid: string, proof: typeof WriteFixtureCommit.example) {
  const h = await harness();
  const { run, claim } = claimRunning(h.database, h.clock);
  const { intent, attempt } = attemptingIntentFixture(run.envelope.runId);
  assert.equal(h.database.authority.writeIntents.fenceAttempt({ intent, attempt, claim }).state, "fenced");
  h.world.probeResults.push({ state: "present", proof });
  return { h, run, intent, context: matchingContext(contextFor(run, claim), eid) };
}

it.each(["changed", "missing"] as const)("keeps a lost response parked with %s request details on the same key", async detail => {
  const proof = { transactionId: "T123456", ...(detail === "missing" ? {} : { documentNumber: WRITE_FIXTURE_EID }) };
  const { h, run, intent, context } = await lostResponse(detail === "changed" ? "10000002" : WRITE_FIXTURE_EID, proof);
  await assert.rejects(h.execute(context), (error: unknown) => error instanceof WriteParkedError && error.parkCode === "present-proof-invalid");
  const parked = intentByKey(h.database);
  assert.ok(parked?.status === "parked");
  assert.equal(parked.writeIntentId, intent.writeIntentId);
  assert.equal(parked.currentAttemptId, intent.currentAttemptId);
  assert.equal(parked.generation, intent.generation);
  assert.equal(h.database.authority.runs.get(run.envelope.runId)?.lifecycle.state, "parked-write");
  assert.deepEqual(h.database.authority.runCheckpoints.listByItem(run.envelope.workflow, run.envelope.itemId), []);
  assert.deepEqual(h.world.events, ["probe"]);
});

it("settles a lost response once when the request and recovery proof match", async () => {
  const proof = { transactionId: "T123456", documentNumber: WRITE_FIXTURE_EID };
  const { h, context } = await lostResponse(WRITE_FIXTURE_EID, proof);
  const recovered = await h.execute(context);
  assert.deepEqual(recovered, { disposition: "committed", proofSource: "recovery-probe", proof, output: proof });
  assert.equal(intentByKey(h.database)?.status, "committed");
  assert.deepEqual(await h.execute(context), recovered);
  assert.deepEqual(h.world.events, ["probe"]);
});

it("validates the saved repeat occurrence instead of its original receipt during reference review", async () => {
  const { h, repeat, proof, baseline } = await authorizedRepeat();
  const context = contextFor(repeat.run, repeat.claim);
  h.world.commitOutput = { ...proof, transactionId: "T234567" };
  await h.execute(context);
  const { workflow, itemId, runId } = repeat.run.envelope;
  const stored = h.database.authority.runCheckpoints.latest(workflow, itemId, context.node.id);
  assert.ok(stored?.runId === runId);
  h.world.events.length = 0;
  validateReviewCheckpoint(h.database, context, stored);
  assert.deepEqual(intentByKey(h.database), baseline);
  assert.deepEqual(h.world.events, []);
});

it("rejects a changed checkpoint generation or attempt despite identical proof", async () => {
  const h = await harness();
  const { run, claim } = claimRunning(h.database, h.clock);
  const context = contextFor(run, claim);
  h.world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW));
  await h.execute(context);
  const stored = h.database.authority.runCheckpoints.latest(run.envelope.workflow, run.envelope.itemId, context.node.id);
  assert.ok(stored);
  h.world.events.length = 0;
  for (const field of ["attempt", "claimGeneration"] as const) {
    const changed = { ...stored, [field]: PositiveIntSchema.parse(stored[field] + 1) };
    assert.throws(() => validateReviewCheckpoint(h.database, context, changed), /publication/u);
  }
  validateReviewCheckpoint(h.database, context, stored);
  assert.deepEqual(h.world.events, []);
});

it("checks saved request details before reference review can replay a one-time receipt", async () => {
  const h = await harness();
  const { run, claim } = claimRunning(h.database, h.clock);
  const context = contextFor(run, claim);
  h.world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW));
  h.world.commitOutput = { transactionId: "T123456", documentNumber: WRITE_FIXTURE_EID };
  await h.execute(context);
  const stored = h.database.authority.runCheckpoints.latest(run.envelope.workflow, run.envelope.itemId, context.node.id);
  assert.ok(stored);
  const retained = intentByKey(h.database);
  h.world.events.length = 0;
  const review = (eid: string) => validateReviewCheckpoint(h.database, matchingContext(context, eid), stored);
  assert.throws(() => review("10000002"), /retained proof does not match/u);
  review(WRITE_FIXTURE_EID);
  assert.deepEqual(intentByKey(h.database), retained);
  assert.deepEqual(h.world.events, []);
});

it.each(["committed", "observed-present"] as const)("checks the current request before reusing the %s receipt", async status => {
  const h = await harness();
  const descriptor = oneTimeWriteDescriptor();
  const original = claimRunning(h.database, h.clock);
  const context = contextFor(original.run, original.claim);
  const proof = { transactionId: "T123456", documentNumber: WRITE_FIXTURE_EID };
  h.world.probeResults.push(status === "committed" ? absentProbeEvidence(WRITE_FIXTURE_NOW) : { state: "present", proof });
  h.world.commitOutput = proof;
  const leases = vi.spyOn(h.manager, "withDriver");
  const first = await h.execute(context);
  assert.equal(leases.mock.calls[0]?.[0].access, "read");
  const retained = intentByKey(h.database);
  assert.equal(retained?.status, status);
  h.world.events.length = 0;
  const mismatch = /retained proof does not match/u;
  await assert.rejects(h.execute(matchingContext(context, "10000002")), mismatch);
  assert.deepEqual(await h.execute(matchingContext(context, WRITE_FIXTURE_EID)), first);
  cancelRun(h, original);
  const rehearsal = claimRunning(h.database, h.clock, writeFixtureQueuedRun({ runId: randomUUID(), itemId: randomUUID(), dryRun: true }));
  const dry = contextFor(rehearsal.run, rehearsal.claim, descriptor, true);
  await assert.rejects(h.executeDryRun(matchingContext(dry, "10000002")), mismatch);
  const preview = await h.executeDryRun(matchingContext(dry, WRITE_FIXTURE_EID));
  assert.deepEqual(preview.outcome, { state: "already-present", proofSource: "durable-intent" });
  cancelRun(h, rehearsal);
  const fresh = claimRunning(h.database, h.clock, writeFixtureQueuedRun({ runId: randomUUID(), itemId: randomUUID() }));
  const next = contextFor(fresh.run, fresh.claim, descriptor);
  const changed = matchingContext(next, "10000002");
  await assert.rejects(h.execute(changed), mismatch);
  assert.deepEqual(h.database.authority.runCheckpoints.listByItem(fresh.run.envelope.workflow, fresh.run.envelope.itemId), []);
  const matched = matchingContext(next, WRITE_FIXTURE_EID);
  assert.deepEqual(await h.execute(matched), { disposition: "already-present", proofSource: "durable-intent", proof, output: proof });
  assert.deepEqual(intentByKey(h.database), retained);
  assert.deepEqual(h.world.events, []);
});

function cancelRun(h: Awaited<ReturnType<typeof harness>>, original: ReturnType<typeof claimRunning>) {
  const current = h.database.authority.runs.get(original.run.envelope.runId);
  assert.ok(current);
  const source = h.database.authority.runs.transition({
    runId: current.envelope.runId, expectedVersion: current.version, claim: original.claim, now: WRITE_FIXTURE_NOW,
    lifecycle: { state: "terminal", outcome: "cancelled", endedAt: WRITE_FIXTURE_NOW },
  });
  assert.ok(source.state === "applied");
  return source;
}

it("refuses a source-bound preview of a one-time receipt even after acknowledgment", async () => {
  const { h, repeat, baseline } = await authorizedRepeat();
  const run = RunRecordSchema.parse({ ...repeat.run, envelope: { ...repeat.run.envelope, dryRun: true } });
  const dry = contextFor(run, repeat.claim, oneTimeWriteDescriptor(), true);
  await assert.rejects(h.executeDryRun(matchingContext(dry, "10000002")), /one-time transaction/u);
  assert.deepEqual(intentByKey(h.database), baseline);
  assert.deepEqual(h.world.events, []);
});
