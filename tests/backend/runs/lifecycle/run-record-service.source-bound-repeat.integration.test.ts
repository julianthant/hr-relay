import { afterAll, afterEach, describe, it } from "vitest";
import { createProfileFixtureSet } from "../../../support/helpers/admission-fixture.js";
import assert from "node:assert/strict";
import { createStartCommandResultQuery } from "../../../../src/backend/runs/queries/start-command-result.js";
import { CreateRunRequestSchema } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { startCommandFingerprint } from "../../../../src/models/dashboard/start-command-result.js";
import { StartCommandRequestSchema } from "../../../../src/rules/commands/commands.js";
import { LOCAL_OPERATOR_ACTOR_ID, PositiveIntSchema } from "../../../../src/rules/identity/ids.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { defineTaskStoreRegistry } from "../../../../src/workflow-kit/task-registry.js";
import { sourceBoundHarness } from "../../../support/fixtures/integration/source-bound-fixtures.js";
import { singleAppliedRunId } from "../../../support/fixtures/operator-command-fixtures.js";
import { sourceBoundReadDescriptor,sourceBoundReadStores } from "../../../support/fixtures/source-bound-read-fixtures.js";
import { absentProbeEvidence } from "../../../support/fixtures/write-sequencer-contracts.js";
import { buildWriteFixtureRegistry } from "../../../support/fixtures/write-sequencer-fixtures.js";
import {
  writeFixtureDescriptor, writeFixtureDocumentDescriptor, writeFixtureMemoDescriptor,
  writeFixtureOmittableDescriptor, writeFixtureParallelDescriptor,
} from "../../../support/fixtures/write-sequencer-descriptors.js";

const profileFixtures = createProfileFixtureSet();
afterAll(() => profileFixtures.close());

const disposers: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const dispose of disposers.splice(0)) await dispose(); });
async function harness(parallel = false) {
  const h = await sourceBoundHarness(parallel ? writeFixtureParallelDescriptor : writeFixtureDescriptor, undefined, undefined, { profileFixture: profileFixtures.create });
  disposers.push(h.dispose);
  return h;
}
async function completed(h: Awaited<ReturnType<typeof harness>>) {
  const run = h.start(h.proposal());
  h.world.probeResults.push(absentProbeEvidence(h.clock.now().toISOString()));
  const outcome = await h.execute(run);
  assert.equal(outcome.state, "done", JSON.stringify(outcome.state === "failed" ? h.database.authority.failures.get(outcome.failureId) : outcome));
  return h.fresh(run);
}
function effects(h: Awaited<ReturnType<typeof harness>>) {
  return { runs: h.database.authority.runs.listByWorkflow(h.descriptor.id).length,
    identities: h.lifecycleIds.minted().length, queueRoots: h.queueRoots.length,
    intents: h.database.authority.writeIntents.listByBusinessKey("ucpath",
      h.database.authority.writeIntents.listByRun(h.database.authority.runs.listByWorkflow(h.descriptor.id)[0].envelope.runId)[0].idempotencyKeyDigest) };
}

describe("source-bound repeat through planner, kernel, service and interpreter", () => {
  it("keeps protected source proof and key digests out of serialized rerun warnings", async () => {
    const documentHarness = async () => {
      const h = await sourceBoundHarness(writeFixtureDocumentDescriptor, undefined, undefined, { profileFixture: profileFixtures.create });
      disposers.push(h.dispose);
      return h;
    };
    const original = await documentHarness(); const completedSource = await completed(original);
    const { sessionId: _sessionId, completion: _completion, ...sourceWithoutSession } = completedSource;
    const originalIntent = original.database.authority.writeIntents.listByRun(completedSource.envelope.runId)[0];
    assert.ok(originalIntent.status === "committed");
    const proposal = async (documentNumber: string) => {
      const h = await documentHarness();
      const source = { ...sourceWithoutSession, envelope: { ...sourceWithoutSession.envelope,
        runId: "eeeeeeee-0001-4000-8000-000100000000" }, input: { ...completedSource.input,
        raw: { eid: "10812345", documentNumber }, parsed: { ...completedSource.input.parsed,
          value: { eid: "10812345", documentNumber }, protectedBindings: [{ kind: "test-data-local",
            inputPath: "documentNumber", name: "separationsKualiFinalizationCanaryDocumentNumber",
            sourceId: "10000000-0000-4000-8000-000000000001" }] } } };
      assert.equal(h.database.authority.runs.enqueue({ ...source, lifecycle: { state: "queued" } }).state, "inserted");
      const claimed = h.database.authority.runs.claimNext({ workflow: source.envelope.workflow,
        workerId: h.database.authority.workerSlots.list(h.descriptor.id)[0].workerId, now: h.clock.now().toISOString() });
      assert.ok(claimed.state === "claimed");
      assert.equal(h.database.authority.runs.transition({ runId: source.envelope.runId, expectedVersion: claimed.run.version,
        claim: { workerId: h.database.authority.workerSlots.list(h.descriptor.id)[0].workerId, claimGeneration: claimed.run.claimGeneration },
        lifecycle: { state: "terminal", outcome: "cancelled", endedAt: h.clock.now().toISOString() },
        now: h.clock.now().toISOString() }).state, "applied");
      const { runId: _runId, runAttempt: _attempt, currentAttemptId: _attemptId, bindingProof: _binding,
        bindingProofDigest: _bindingDigest, fencedAt: _fenced, confirmedAt: _confirmed,
        completionProof, ...identity } = originalIntent;
      h.database.authority.writeIntents.recordObservedPresent({ ...identity, status: "observed-present",
        observedAt: originalIntent.confirmedAt,
        observedProof: { ...completionProof, value: { transactionId: "T123456", documentNumber } } });
      const storedSource = h.database.authority.runs.get(source.envelope.runId); assert.ok(storedSource);
      const selectedStepKeys = h.descriptor.timeline.map((step) => step.key);
      const wire = h.planner.plan({ workflowId: h.descriptor.id, submissions: [{ eid: "10812345", documentNumber }],
        dryRun: true, selectedStepKeys, rerunSource: { runId: storedSource.envelope.runId,
          expectedVersion: storedSource.version, intent: "rerun", selectedStepKeys } });
      const stored = h.database.authority.startPlans.get(wire.startPlanId); assert.ok(stored);
      assert.ok(wire.rerun);
      assert.equal(wire.rerun.warnings[0].businessKeyDigest, "withheld-protected-input");
      assert.ok(!JSON.stringify(wire.rerun).includes(documentNumber));
      assert.ok(!JSON.stringify(wire.rerun).includes(originalIntent.idempotencyKeyDigest));
      assert.equal(stored.rerun?.warnings[0].businessKeyDigest, originalIntent.idempotencyKeyDigest);
      const accepted = h.planner.plan({ workflowId: h.descriptor.id, submissions: [{ eid: "10812345", documentNumber }],
        dryRun: true, selectedStepKeys, warningAcknowledgment: wire.rerun.warningDigest,
        rerunSource: { runId: storedSource.envelope.runId, expectedVersion: storedSource.version, intent: "rerun", selectedStepKeys } });
      const command = StartCommandRequestSchema.parse(h.command(accepted));
      const acceptedResult = h.kernel.execute(command);
      const previewId = singleAppliedRunId(acceptedResult);
      const preview = h.database.authority.runs.get(previewId);
      assert.ok(preview);
      h.world.probeResults.push({ state: "present", proof: { transactionId: "T123456", documentNumber } });
      const result = await h.execute(preview);
      assert.equal(result.state, "done", JSON.stringify(result.state === "failed" ? h.database.authority.failures.get(result.failureId) : result));
      assert.equal(h.world.events.filter((event) => event.startsWith("commit-click")).length, 0);
      assert.deepEqual(h.database.authority.writeIntents.listByRun(preview.envelope.runId), []);
      const origin = h.database.authority.lifecycleJournal.findRunOrigin(previewId);
      assert.equal(origin?.operation, "create");
      assert.partialDeepStrictEqual(origin?.request, { sourceBound: { warnings: [{ businessKeyDigest: "withheld-protected-input" }] } });
      const position = h.database.changes.capturedChangeKey();
      const commandFingerprint = startCommandFingerprint(command);
      const receipt = createStartCommandResultQuery(h.database)({ commandId: command.commandId, actorId: LOCAL_OPERATOR_ACTOR_ID,
        commandFingerprint, dryRun: true });
      assert.deepEqual(receipt, { state: "recorded", commandFingerprint, dryRun: true, result: acceptedResult });
      assert.deepEqual(h.database.changes.capturedChangeKey(), position);
      const livePlan = h.planner.plan({ workflowId: h.descriptor.id, submissions: [{ eid: "10812345", documentNumber }],
        dryRun: false, selectedStepKeys, warningAcknowledgment: wire.rerun.warningDigest,
        rerunSource: { runId: storedSource.envelope.runId, expectedVersion: storedSource.version, intent: "rerun", selectedStepKeys } });
      const repeat = h.start(livePlan);
      h.world.probeResults.push({ state: "present", proof: { transactionId: "T123456", documentNumber } });
      h.world.commitOutput = { transactionId: "T234567", documentNumber };
      const committed = await h.execute(repeat);
      assert.equal(committed.state, "done", JSON.stringify(committed.state === "failed" ? h.database.authority.failures.get(committed.failureId) : committed));
      const newIntent = h.database.authority.writeIntents.listByRun(repeat.envelope.runId)[0];
      assert.ok(newIntent.status === "committed" && newIntent.occurrence);
      assert.equal(newIntent.occurrence.businessKeyDigest, originalIntent.idempotencyKeyDigest);
      assert.equal(h.world.events.filter((event) => event.startsWith("commit-click")).length, 1);
      return wire.rerun;
    };
    assert.deepEqual(await proposal("12345678"), await proposal("87654321"));
  });
  it("warning acknowledgment spends no lifecycle identity; final submission commits afresh and exact replay publishes once", async () => {
    const h = await harness(); const source = await completed(h);
    const original = canonicalJsonStringify({ run: source,
      intents: h.database.authority.writeIntents.listByRun(source.envelope.runId),
      checkpoints: h.database.authority.runCheckpoints.listByItem(h.descriptor.id, source.envelope.itemId) });
    const before = effects(h);
    const warning = h.proposal(source);
    assert.ok(warning.rerun); assert.equal(warning.rerun.warnings.length, 1);
    assert.ok(warning.planned.every((entry) => !Object.hasOwn(entry, "runId") && !Object.hasOwn(entry, "traceId")));
    const unacknowledged = h.command(warning);
    const confirmation = h.kernel.execute(unacknowledged);
    assert.equal(confirmation.state, "confirmation-required");
    assert.equal(h.database.authority.startPlans.get(warning.startPlanId)?.consumedBy, undefined);
    assert.deepEqual(h.database.authority.commands.get(unacknowledged.commandId), unacknowledged);
    assert.deepEqual(h.database.authority.commandAudits.findByCommand(unacknowledged.commandId)?.result, confirmation);
    assert.deepEqual(effects(h), before);
    const accepted = h.proposal(source, warning.rerun.warningDigest);
    assert.deepEqual(effects(h), before, "warning Confirm only acknowledges a plan");
    const command = h.command(accepted);
    const result = h.kernel.execute(command); assert.equal(result.state, "applied");
    assert.equal(h.kernel.execute(command).state, "already-applied");
    assert.equal(h.queueRoots.length, before.queueRoots + 1);
    const repeat = h.database.authority.runs.listByWorkflow(h.descriptor.id).find((run) => run.envelope.runId !== source.envelope.runId);
    assert.ok(repeat); assert.equal(repeat.envelope.retryOf, source.envelope.runId);
    h.world.events.length = 0;
    h.world.probeResults.push({ state: "present", proof: { transactionId: "T123456" } });
    h.world.commitOutput = { transactionId: "T234567" };
    assert.equal((await h.execute(repeat)).state, "done");
    assert.ok(h.world.events.some((event) => event.startsWith("prepare")));
    assert.equal(h.world.events.filter((event) => event.startsWith("commit-click")).length, 1);
    const intent = h.database.authority.writeIntents.listByRun(repeat.envelope.runId)[0];
    assert.equal(intent.status, "committed");
    assert.ok(intent.occurrence);
    assert.notEqual(intent.idempotencyKeyDigest, before.intents[0].idempotencyKeyDigest);
    assert.equal(canonicalJsonStringify({ run: h.fresh(source),
      intents: h.database.authority.writeIntents.listByRun(source.envelope.runId),
      checkpoints: h.database.authority.runCheckpoints.listByItem(h.descriptor.id, source.envelope.itemId).filter((row) => row.runId === source.envelope.runId) }), original);
  });

  it("refuses stale source and stale consent before consuming a plan or minting work", async () => {
    const h = await harness(); const source = await completed(h);
    const warning = h.proposal(source); assert.ok(warning.rerun);
    const wrong = h.proposal(source, "f".repeat(64)); const before = effects(h);
    assert.equal(h.kernel.execute(h.command(wrong)).state, "confirmation-required");
    assert.deepEqual(effects(h), before);
    assert.throws(() => h.proposal({ ...source, version: PositiveIntSchema.parse(source.version + 1) }), /revision changed/);
    assert.deepEqual(effects(h), before);
  });

  it("dry-run repeats prepare against the acknowledged baseline with zero write effects", async () => {
    const h = await harness(); const source = await completed(h);
    const warning = h.proposal(source); assert.ok(warning.rerun);
    const preview = h.start(h.proposal(source, warning.rerun.warningDigest, true));
    const intents = effects(h).intents;
    h.world.events.length = 0;
    h.world.probeResults.push({ state: "present", proof: { transactionId: "T123456" } });
    const outcome = await h.execute(preview);
    assert.equal(outcome.state, "done", JSON.stringify(outcome));
    assert.ok(h.world.events.some((event) => event.startsWith("prepare")));
    assert.equal(h.world.events.filter((event) => event.startsWith("commit-click")).length, 0);
    assert.deepEqual(effects(h).intents, intents);
    assert.deepEqual(h.database.authority.writeIntents.listByRun(preview.envelope.runId), []);
  });

  it("old-only post-click receipt parks the new occurrence without changing the source", async () => {
    const h = await harness(); const source = await completed(h);
    const warning = h.proposal(source); assert.ok(warning.rerun);
    const repeat = h.start(h.proposal(source, warning.rerun.warningDigest));
    h.world.probeResults.push({ state: "present", proof: { transactionId: "T123456" } });
    await h.execute(repeat);
    assert.equal(h.fresh(repeat).lifecycle.state, "parked-write");
    const intent = h.database.authority.writeIntents.listByRun(repeat.envelope.runId)[0];
    assert.equal(intent.status, "parked");
    assert.deepEqual(h.fresh(source), source);
    assert.equal(h.database.authority.runCheckpoints.listByItem(h.descriptor.id, source.envelope.itemId)
      .filter((row) => row.runId === repeat.envelope.runId).length, 0);
  });
  it("rechecks repeat proof and rejects an earlier receipt without another click", async () => {
    const h = await harness(); const source = await completed(h);
    const warning = h.proposal(source); assert.ok(warning.rerun);
    const repeat = h.start(h.proposal(source, warning.rerun.warningDigest));
    h.world.probeResults.push({ state: "present", proof: { transactionId: "T123456" } });
    await h.execute(repeat);
    let parked = h.fresh(repeat);
    const request = () => {
      const intent = h.database.authority.writeIntents.listByRun(repeat.envelope.runId)[0];
      assert.ok(intent.status === "parked");
      return { commandId: h.ids.uuid(), requestedAt: h.clock.now().toISOString(), requestedBy: "local-operator", source: "dashboard",
        family: "run", type: "recheck-write", target: { runId: repeat.envelope.runId, expectedVersion: parked.version,
          writeIntentId: intent.writeIntentId, intentGeneration: intent.generation, writeAttemptId: intent.currentAttemptId,
          bindingProofDigest: intent.bindingProofDigest }, payload: { occurrenceKeyDigest: intent.idempotencyKeyDigest } };
    };
    const clicks = h.world.events.filter(event => event.startsWith("commit-click")).length;
    assert.equal(h.kernel.execute(request()).state, "applied");
    h.world.probeResults.push({ state: "present", proof: { transactionId: "T123456" } });
    assert.equal((await h.execute(h.fresh(repeat))).state, "parked-write");
    parked = h.fresh(repeat);
    const command = request();
    assert.equal(h.kernel.execute(command).state, "applied");
    assert.equal(h.kernel.execute(command).state, "already-applied");
    h.world.probeResults.push({ state: "present", proof: { transactionId: "T345678" } });
    assert.equal((await h.execute(h.fresh(repeat))).state, "done");
    assert.equal(h.world.events.filter(event => event.startsWith("commit-click")).length, clicks);
    assert.deepEqual(h.fresh(source), source);
  });

  it("keeps a parked repeat fenced on business-key absence and refences on occurrence absence", async () => {
    const h = await harness(); const source = await completed(h);
    const warning = h.proposal(source); assert.ok(warning.rerun);
    const repeat = h.start(h.proposal(source, warning.rerun.warningDigest));
    h.world.probeResults.push({ state: "present", proof: { transactionId: "T123456" } });
    assert.equal((await h.execute(repeat)).state, "parked-write");
    const [intent] = h.database.authority.writeIntents.listByRun(repeat.envelope.runId);
    assert.ok(intent?.status === "parked" && intent.occurrence);
    const attempts = h.database.authority.writeAttempts.listByIntent(intent.writeIntentId);
    assert.equal(attempts.length, 1);
    const now = h.clock.now().toISOString();
    const absent = absentProbeEvidence(now);
    assert.equal(absent.evidence.idempotencyKeyDigest, intent.occurrence.businessKeyDigest);
    assert.notEqual(absent.evidence.idempotencyKeyDigest, intent.idempotencyKeyDigest);

    const requestRead = () => h.kernel.execute({ commandId: h.ids.uuid(), requestedAt: now, requestedBy: "local-operator", source: "dashboard",
      family: "run", type: "resolve-write-absent", target: { runId: repeat.envelope.runId, expectedVersion: h.fresh(repeat).version,
        writeIntentId: intent.writeIntentId, intentGeneration: intent.generation, writeAttemptId: intent.currentAttemptId,
        bindingProofDigest: intent.bindingProofDigest }, payload: { occurrenceKeyDigest: intent.idempotencyKeyDigest } });
    assert.equal(requestRead().state, "applied");
    h.world.events.length = 0;
    h.world.commitOutput = { transactionId: "T345678" };
    h.world.probeResults.push(absent);
    const result = await h.execute(h.fresh(repeat));

    assert.deepEqual(h.world.events, ["probe"]);
    assert.equal(result.state, "parked-write");
    const held = h.database.authority.writeIntents.get(intent.writeIntentId);
    assert.ok(held?.status === "parked");
    assert.equal(held.generation, intent.generation);
    assert.deepEqual(h.database.authority.writeAttempts.listByIntent(intent.writeIntentId), attempts);

    assert.equal(requestRead().state, "applied");
    h.world.events.length = 0;
    h.world.probeResults.push({ ...absent, evidence: { ...absent.evidence, idempotencyKeyDigest: intent.idempotencyKeyDigest } });
    assert.equal((await h.execute(h.fresh(repeat))).state, "done");
    assert.equal(h.world.events.filter(event => event.startsWith("commit-click")).length, 1);
    const saved = h.database.authority.writeIntents.get(intent.writeIntentId);
    assert.equal(saved?.status, "committed");
    assert.equal(saved?.generation, intent.generation + 1);
    assert.equal(h.database.authority.writeAttempts.listByIntent(intent.writeIntentId).length, 2);
  });

  it("retains acknowledgment across changed/cleared non-key values while keeping submitted input authoritative", async () => {
    const h = await sourceBoundHarness(writeFixtureMemoDescriptor, undefined, undefined, { profileFixture: profileFixtures.create });
    disposers.push(h.dispose);
    const sourceRun = h.start(h.proposal(undefined, undefined, false, { memo: "old memo" }));
    h.world.probeResults.push(absentProbeEvidence(h.clock.now().toISOString()));
    assert.equal((await h.execute(sourceRun)).state, "done");
    const source = h.fresh(sourceRun);
    const warning = h.proposal(source, undefined, false, { memo: "old memo" });
    assert.ok(warning.rerun);
    const changed = h.proposal(source, warning.rerun.warningDigest, false, { memo: "new memo" });
    const cleared = h.proposal(source, warning.rerun.warningDigest, false, { memo: "" });
    assert.equal(changed.rerun?.warningDigest, warning.rerun.warningDigest);
    assert.equal(cleared.rerun?.warningDigest, warning.rerun.warningDigest);
    assert.notEqual(changed.fingerprints.inputFingerprint, cleared.fingerprints.inputFingerprint);
    const run = h.start(cleared);
    assert.deepEqual(run.input.raw, { eid: "10812345", memo: "" });
    assert.deepEqual(run.input.parsed.value, { eid: "10812345", memo: "" });
    assert.deepEqual(h.fresh(source), source);
  });

  it("requires renewed consent after a competing confirmation creates fresh completion evidence", async () => {
    const h = await harness(true); const source = await completed(h);
    const warning = h.proposal(source); assert.ok(warning.rerun);
    const one = h.start(h.proposal(source, warning.rerun.warningDigest));
    const two = h.start(h.proposal(source, warning.rerun.warningDigest));
    h.world.probeResults.push({ state: "present", proof: { transactionId: "T123456" } });
    h.world.commitOutput = { transactionId: "T234567" };
    assert.equal((await h.execute(one)).state, "done");
    const clicks = h.world.events.filter(event => event.startsWith("commit-click")).length;
    const second = await h.execute(two); assert.equal(second.state, "failed");
    assert.equal(h.world.events.filter(event => event.startsWith("commit-click")).length, clicks);
    assert.deepEqual(h.database.authority.writeIntents.listByRun(two.envelope.runId), []);
    const stale = h.proposal(source, warning.rerun.warningDigest);
    assert.notEqual(stale.rerun?.warningDigest, warning.rerun.warningDigest);
    const before = effects(h); assert.equal(h.kernel.execute(h.command(stale)).state, "confirmation-required");
    assert.deepEqual(effects(h), before);
  });

  it("deletion between planning and final submission refuses before consumption or new identities", async () => {
    const h = await harness(); const source = await completed(h);
    const warning = h.proposal(source); assert.ok(warning.rerun);
    const accepted = h.proposal(source, warning.rerun.warningDigest);
    const deleted=h.lifecycle.delete({ commandId: h.ids.uuid(), runId: source.envelope.runId, expectedVersion: source.version });
    assert.equal(deleted.state,"deleted",JSON.stringify(deleted));
    const minted = h.lifecycleIds.minted().length; const roots = h.queueRoots.length;
    const result = h.kernel.execute(h.command(accepted));
    assert.equal(result.state, "rejected"); if (result.state === "rejected") assert.equal(result.code, "target-deleted");
    assert.equal(h.lifecycleIds.minted().length, minted); assert.equal(h.queueRoots.length, roots);
    assert.equal(h.database.authority.startPlans.get(accepted.startPlanId)?.consumedBy, undefined);
  });


  it("rolls back the plan, session, first creation and publication when the second real service create refuses", async () => {
    const h = await harness(true);
    const plan = h.planner.plan({ workflowId: h.descriptor.id, submissions: [{ eid: "10812345" }, { eid: "10812346" }], dryRun: false });
    const create = h.lifecycle.create.bind(h.lifecycle); let calls = 0;
    h.lifecycle.create = (input, publication) => {
      calls++;
      const request = CreateRunRequestSchema.parse(input);
      return create(calls === 2 ? { ...request, configFingerprint: "f".repeat(64) } : request, publication);
    };
    const result = h.kernel.execute(h.command(plan)); assert.equal(result.state, "rejected");
    assert.equal(calls, 2);
    assert.deepEqual(h.database.authority.runs.listByWorkflow(h.descriptor.id), []);
    assert.deepEqual(h.database.authority.runSessions.listByWorkflow(h.descriptor.id), []);
    assert.equal(h.database.authority.startPlans.get(plan.startPlanId)?.consumedBy, undefined);
    assert.deepEqual(h.queueRoots, []);
  });

  it("executes selected reads from submitted cleared values and preserves source checkpoints", async () => {
    const h = await sourceBoundHarness(sourceBoundReadDescriptor, sourceBoundReadStores, undefined, { profileFixture: profileFixtures.create });
    disposers.push(h.dispose);
    const first = h.start(h.proposal(undefined, undefined, false, { memo: "old memo" }));
    const outcome = await h.execute(first);
    assert.equal(outcome.state, "done", JSON.stringify(outcome.state === "failed" ? h.database.authority.failures.get(outcome.failureId) : outcome)); const source = h.fresh(first);
    const sourceRows = h.database.authority.runCheckpoints.listByItem(h.descriptor.id, source.envelope.itemId);
    const plan = h.proposal(source, undefined, false, { memo: "" });
    const repeat = h.start(plan); assert.equal((await h.execute(repeat)).state, "done");
    assert.deepEqual(h.world.events, ["read:old memo", "read:"]);
    const rows = h.database.authority.runCheckpoints.listByItem(h.descriptor.id, source.envelope.itemId);
    assert.deepEqual(rows.filter((row) => row.runId === source.envelope.runId), sourceRows);
    assert.deepEqual(rows.find((row) => row.runId === repeat.envelope.runId)?.output.value, { eid: "10812345" });
    assert.deepEqual(h.fresh(source), source);
  });

  it("derives a fresh item without false retry lineage when submitted match key changes", async () => {
    const h = await sourceBoundHarness(sourceBoundReadDescriptor, sourceBoundReadStores, undefined, { profileFixture: profileFixtures.create });
    disposers.push(h.dispose);
    const first = h.start(h.proposal()); assert.equal((await h.execute(first)).state, "done");
    const source = h.fresh(first);
    const repeat = h.start(h.proposal(source, undefined, false, { eid: "10812346" }));
    assert.notEqual(repeat.envelope.itemId, source.envelope.itemId);
    assert.equal(repeat.envelope.retryOf, undefined);
    assert.deepEqual(repeat.input.parsed.value, { eid: "10812346" });
    assert.equal((await h.execute(repeat)).state, "done");
    assert.deepEqual(h.fresh(source), source);
  });

  it("omits a selected-out transaction with submitted facts and no new write evidence", async () => {
    const h = await sourceBoundHarness(writeFixtureOmittableDescriptor, (world) => {
      const write = buildWriteFixtureRegistry(world); const read = sourceBoundReadStores(world);
      return defineTaskStoreRegistry([...write.stores, ...read.stores], { scenarioIds: [...write.corpus.scenarioIds, ...read.corpus.scenarioIds], tasks: [...write.corpus.tasks, ...read.corpus.tasks] });
    }, undefined, { profileFixture: profileFixtures.create });
    disposers.push(h.dispose);
    const source = await completed(h); const before = effects(h); h.world.events.length = 0;
    const plan = h.planner.plan({ workflowId: h.descriptor.id, submissions: [{ eid: "10812345" }], dryRun: false,
      selectedStepKeys: ["reading"], stepOmissions: [{ step: "write", facts: { reason: "operator omission" } }],
      rerunSource: { runId: source.envelope.runId, expectedVersion: source.version, intent: "rerun", selectedStepKeys: ["reading"] } });
    const repeat = h.start(plan); assert.equal((await h.execute(repeat)).state, "done");
    assert.deepEqual(h.world.events, ["read:absent"]);
    assert.deepEqual(h.database.authority.writeIntents.listByRun(repeat.envelope.runId), []);
    assert.deepEqual(h.database.authority.runCheckpoints.listByItem(h.descriptor.id, repeat.envelope.itemId).filter(row => row.runId === repeat.envelope.runId && row.nodeId !== "read"), []);
    assert.deepEqual(effects(h).intents, before.intents); assert.deepEqual(h.fresh(source), source);
  });



});
