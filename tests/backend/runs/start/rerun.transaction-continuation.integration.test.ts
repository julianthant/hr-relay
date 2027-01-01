import { recordHistoricalRecover } from "../../../support/helpers/backend/record-historical-recover.js";
import { validateCompletedTransactionContinuations } from "../../../../src/backend/runs/start/recovery-plan.js";
import { failureDecision } from "../../../../src/backend/runs/queries/run-detail/receipts-failures.js";
import { FailureDetailWireSchema } from "../../../../src/models/dashboard/run-detail.js";
import { failureDetailWireFixture } from "../../../support/helpers/trust/trust-wire-fixtures.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, it } from "vitest";
import { z } from "zod";
import { defineTaskContract } from "../../../../src/models/task/task-contract.js";
import { defineWorkflowDescriptor, type AnyWorkflowDescriptor } from "../../../../src/workflow-kit/workflow.js";
import { flow } from "../../../../src/workflow-kit/flow.js";
import { defineServiceStore, defineTaskStoreRegistry } from "../../../../src/workflow-kit/task-registry.js";
import { defineTask } from "../../../../src/workflow-kit/task.js";
import { DelegationEdgeIdSchema, EidSchema, RunIdSchema } from "../../../../src/rules/identity/ids.js";
import { requireLifecycleApplied } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { CommandAuditRecordSchema, type CommandAuditRecord } from "../../../../src/rules/commands/commands.js";
import { createStartCommandResultQuery } from "../../../../src/backend/runs/queries/start-command-result.js";
import { readRerunValues } from "../../../../src/backend/runs/start/rerun-values.js";
import { selectRunRuntime } from "../../../../src/backend/runs/settings/run-settings.js";
import { RerunSourceSchema } from "../../../../src/models/run/rerun.js";
import { captureRunContinuation } from "../../../../src/backend/storage/sqlite/run-continuation.js";
import { AuthenticatedRunContinuation } from "../../../../src/backend/storage/sqlite/run-continuation-delegation.js";
import { previewRerunWarnings, RerunRefusedError } from "../../../../src/backend/runs/start/rerun.js";
import { sourceBoundHarness } from "../../../support/fixtures/integration/source-bound-fixtures.js";
import { testWorkerLifetime } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { sourceBoundReadContract, sourceBoundReadDescriptor, sourceBoundReadStores } from "../../../support/fixtures/source-bound-read-fixtures.js";
import {
  absentProbeEvidence, WriteFixtureCommit, WriteFixturePrepare, WriteFixtureProofSchema, WRITE_FIXTURE_EID,
  WRITE_FIXTURE_KEY_DIGEST, WRITE_FIXTURE_NODE_ID,
} from "../../../support/fixtures/write-sequencer-contracts.js";
import { buildWriteFixtureRegistry } from "../../../support/fixtures/write-sequencer-fixtures.js";
import { ContinuationInput as Input, continuationMetadata as metadata, operatorRecover, runOwnedTransactionEffects, staleChildDescriptor, staleRead } from "../../../support/helpers/backend/rerun-continuation-fixture.js";

const transactionFlow = () => flow(Input).step("before", sourceBoundReadContract, { dependsOn: [], replay: "checkpoint", bind: ({ input }) => ({ eid: input.eid }) })
    .transaction(WRITE_FIXTURE_NODE_ID, { dependsOn: [], prepare: { uses: WriteFixturePrepare, bind: ({ input }) => ({ eid: EidSchema.parse(input.memo ?? input.eid) }) },
      commit: { uses: WriteFixtureCommit, bind: ({ input }) => ({ eid: input.eid }) }, dryRun: "stop-after-prepare", probePolicy: "always", probeToFenceMaxMs: 30_000 });
const graph = transactionFlow()
    .step("finish", sourceBoundReadContract, { dependsOn: [WRITE_FIXTURE_NODE_ID], replay: "checkpoint", bind: ({ input }) => input })
    .build({ schema: WriteFixtureCommit.output, dependsOn: [WRITE_FIXTURE_NODE_ID], derive: ({ outputs }) => outputs[WRITE_FIXTURE_NODE_ID].output });
const descriptor = defineWorkflowDescriptor({ ...metadata, flow: graph });
const memoCommit = defineTaskContract({ id: WriteFixtureCommit.id, title: WriteFixtureCommit.title,
  effect: WriteFixtureCommit.effect, launch: WriteFixtureCommit.launch, input: Input, output: WriteFixtureCommit.output,
  errorCodes: WriteFixtureCommit.errorCodes, subject: WriteFixtureCommit.subject,
  scenarios: WriteFixtureCommit.scenarios, writeSafety: WriteFixtureCommit.writeSafety, example: WriteFixtureCommit.example });
const commitMemoDescriptor = defineWorkflowDescriptor({ ...metadata, flow: flow(Input)
  .transaction(WRITE_FIXTURE_NODE_ID, { dependsOn: [], prepare: { uses: WriteFixturePrepare, bind: ({ input }) => ({ eid: input.eid }) },
    commit: { uses: memoCommit, bind: ({ input }) => ({ eid: input.eid, ...(input.memo === undefined ? {} : { memo: input.memo }) }) },
    dryRun: "stop-after-prepare", probePolicy: "always", probeToFenceMaxMs: 30_000 })
  .step("finish", sourceBoundReadContract, { dependsOn: [WRITE_FIXTURE_NODE_ID], replay: "checkpoint", bind: ({ input }) => input })
  .build({ schema: WriteFixtureCommit.output, dependsOn: [WRITE_FIXTURE_NODE_ID], derive: ({ outputs }) => outputs[WRITE_FIXTURE_NODE_ID].output }) });
const receiptDescriptor = defineWorkflowDescriptor({ ...metadata, flow: transactionFlow()
  .step("receipt", sourceBoundReadContract, { dependsOn: [WRITE_FIXTURE_NODE_ID], replay: "checkpoint",
    bind: ({ input, outputs }) => ({ eid: input.eid, memo: outputs[WRITE_FIXTURE_NODE_ID].output.transactionId }) })
  .step("finish", sourceBoundReadContract, { dependsOn: ["receipt"], replay: "checkpoint", bind: ({ input }) => input })
  .build({ schema: WriteFixtureCommit.output, dependsOn: [WRITE_FIXTURE_NODE_ID], derive: ({ outputs }) => outputs[WRITE_FIXTURE_NODE_ID].output }) });
const childReceiptDescriptor = defineWorkflowDescriptor({ ...metadata, flow: flow(Input)
  .childRun("child", { id: sourceBoundReadDescriptor.id, input: Input, result: sourceBoundReadContract.output }, {
    dependsOn: [], edgeId: DelegationEdgeIdSchema.parse("child"), cardinality: "one", await: "terminal", join: "one",
    policy: { onChildFailed: "fail-parent", cascadeCancel: "cascade", afterChildRetry: "resume-parent", visibility: "inline" },
    bind: ({ input }) => ({ eid: input.eid }), deriveChildItemId: (_input, identity) => identity.canonicalItemId })
  .transaction(WRITE_FIXTURE_NODE_ID, { dependsOn: ["child"],
    prepare: { uses: WriteFixturePrepare, bind: ({ outputs }) => { if (outputs.child.state !== "done") throw new Error("child not done"); return { eid: outputs.child.output.eid }; } },
    commit: { uses: WriteFixtureCommit, bind: ({ outputs }) => { if (outputs.child.state !== "done") throw new Error("child not done"); return { eid: outputs.child.output.eid }; } },
    dryRun: "stop-after-prepare", probePolicy: "always", probeToFenceMaxMs: 30_000 })
  .step("receipt", sourceBoundReadContract, { dependsOn: [WRITE_FIXTURE_NODE_ID], replay: "checkpoint",
    bind: ({ input, outputs }) => ({ eid: input.eid, memo: outputs[WRITE_FIXTURE_NODE_ID].output.transactionId }) })
  .step("finish", sourceBoundReadContract, { dependsOn: ["receipt"], replay: "checkpoint", bind: ({ input }) => input })
  .build({ schema: WriteFixtureCommit.output, dependsOn: [WRITE_FIXTURE_NODE_ID], derive: ({ outputs }) => outputs[WRITE_FIXTURE_NODE_ID].output }) });

function partialChildDescriptor(mapFailedMember: boolean, afterChildRetry: "resume-parent" | "manual-parent-resume" = "resume-parent") {
  return defineWorkflowDescriptor({ ...metadata, flow: flow(Input)
    .childRun("child", { id: sourceBoundReadDescriptor.id, input: Input, result: sourceBoundReadContract.output }, {
      dependsOn: [], edgeId: DelegationEdgeIdSchema.parse("child"), cardinality: "many", await: "terminal", join: "all-settled",
      policy: { onChildFailed: "allow-partial", cascadeCancel: "cascade", afterChildRetry, visibility: "inline" },
      bind: ({ input }) => [{ eid: input.eid }, { eid: EidSchema.parse("10899999") }],
      deriveChildItemId: (_input, identity) => identity.canonicalItemId })
    .transaction(WRITE_FIXTURE_NODE_ID, { dependsOn: ["child"],
      prepare: { uses: WriteFixturePrepare, bind: ({ outputs }) => {
        const first = outputs.child[0]; if (first?.state !== "done") throw new Error("first child not done");
        return { eid: mapFailedMember && outputs.child[1]?.state === "done" ? outputs.child[1].output.eid : first.output.eid };
      } },
      commit: { uses: WriteFixtureCommit, bind: ({ outputs }) => {
        const first = outputs.child[0]; if (first?.state !== "done") throw new Error("first child not done"); return { eid: first.output.eid };
      } }, dryRun: "stop-after-prepare", probePolicy: "always", probeToFenceMaxMs: 30_000 })
    .step("receipt", sourceBoundReadContract, { dependsOn: [WRITE_FIXTURE_NODE_ID], replay: "checkpoint",
      bind: ({ input, outputs }) => ({ eid: input.eid, memo: outputs[WRITE_FIXTURE_NODE_ID].output.transactionId }) })
    .step("finish", sourceBoundReadContract, { dependsOn: ["receipt"], replay: "checkpoint", bind: ({ input }) => input })
    .build({ schema: WriteFixtureCommit.output, dependsOn: [WRITE_FIXTURE_NODE_ID], derive: ({ outputs }) => outputs[WRITE_FIXTURE_NODE_ID].output }) });
}

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
async function fixture(failOn: readonly number[] = [2], selected: AnyWorkflowDescriptor = descriptor,
  children: readonly AnyWorkflowDescriptor[] = [], pauseAtCommit = false) {
  const h = await sourceBoundHarness(selected, world => {
    const reads = sourceBoundReadStores(world, failOn), writes = buildWriteFixtureRegistry(world, selected === commitMemoDescriptor ? memoCommit : WriteFixtureCommit);
    return defineTaskStoreRegistry([...reads.stores, ...writes.stores], {
      scenarioIds: [...reads.corpus.scenarioIds, ...writes.corpus.scenarioIds], tasks: [...reads.corpus.tasks, ...writes.corpus.tasks],
    });
  }, undefined, { childDescriptors: children });
  cleanups.push(h.dispose);
  h.world.probeResults.push(absentProbeEvidence(h.clock.now().toISOString()));
  const source = h.start(h.proposal(undefined, undefined, false, { eid: WRITE_FIXTURE_EID, memo: selected === commitMemoDescriptor ? undefined : WRITE_FIXTURE_EID }));
  if (pauseAtCommit) h.world.onCommitClick = () => {
    const active = h.fresh(source);
    requireLifecycleApplied(h.lifecycle.pause({ commandId: randomUUID(), runId: active.envelope.runId, expectedVersion: active.version }));
  };
  if (children.length > 0) {
    assert.equal((await h.execute(source)).state, "yielded-delegation");
    const members = h.database.authority.runs.listChildren(source.envelope.runId); assert.ok(members.length > 0);
    for (const member of members) assert.ok(["done", "failed"].includes((await h.execute(member)).state));
  }
  assert.equal((await h.execute(source)).state, pauseAtCommit ? "abandoned" : "failed");
  delete h.world.onCommitClick;
  const failed = h.fresh(source);
  if (pauseAtCommit) assert.equal(failed.pause?.state, "paused");
  else {
    const failure = h.database.authority.failures.listByRun(failed.envelope.runId)[0]; assert.ok(failure);
    assert.equal(failure.nodeId, "finish", `${failure.code}: ${failure.summary}`); assert.equal(failure.code, "TASK_UNHANDLED_FAILURE");
    assert.match(failure.summary, /fixture downstream failure/u);
  }
  return { ...h, get descriptor() { return h.descriptor; }, failed };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
function effects(h: Fixture) {
  return { gestures: h.world.events.filter(event => !event.startsWith("read:")),
    intents: h.database.authority.writeIntents.listByBusinessKey("ucpath", WRITE_FIXTURE_KEY_DIGEST),
    checkpoints: h.database.authority.runCheckpoints.listByItem(descriptor.id, h.failed.envelope.itemId).filter(row => row.nodeId === WRITE_FIXTURE_NODE_ID),
    confirmations: h.database.authority.timelineEvents.page({}).filter(row => row.payload.kind === "operation-confirmed") };
}

function interruptPaused(h: Fixture) {
  const paused = h.failed;
  const resumed = requireLifecycleApplied(h.lifecycle.resumePaused({ commandId: h.ids.uuid(), runId: paused.envelope.runId, expectedVersion: paused.version }));
  const owner = testWorkerLifetime(h.database, h.descriptor.id, 1);
  const claimed = requireLifecycleApplied(h.lifecycle.claimNext({ commandId: h.ids.uuid(), workflow: h.descriptor.id,
    workerId: owner.workerId, runtimeConfig: selectRunRuntime(h.database.authority) }));
  assert.equal(claimed.envelope.runId, resumed.envelope.runId);
  const endedAt = h.clock.now().toISOString();
  const terminal = h.database.withAuthorityTransaction(repositories => repositories.runs.transition({
    runId: claimed.envelope.runId, expectedVersion: claimed.version, now: endedAt,
    claim: { workerId: owner.workerId, claimGeneration: claimed.claimGeneration },
    lifecycle: { state: "terminal", outcome: "interrupted", endedAt },
  }));
  assert.ok(terminal.state === "applied");
  return { runId: terminal.run.envelope.runId, expectedVersion: terminal.run.version };
}

it("retains a completed write on an interrupted rerun and requires confirmation if it is selected again", async () => {
  const h = await fixture([], descriptor, [], true);
  const source = interruptPaused(h);
  const values = readRerunValues({ database: h.database, reader: h.lifecycle, descriptors: { resolve: () => descriptor } }, source);
  assert.ok(values.state === "available", JSON.stringify(values));
  assert.deepEqual(values.snapshot.retainedSteps, [{ key: "before", repeatable: true }, { key: WRITE_FIXTURE_NODE_ID, repeatable: true }]);
  const plan = (selectedStepKeys: string[]) => h.planner.plan({ workflowId: descriptor.id, dryRun: false,
    submissions: [], selectedStepKeys, rerunSource: { ...source, intent: "rerun", selectedStepKeys } });
  const repeat = plan([WRITE_FIXTURE_NODE_ID, "finish"]);
  assert.deepEqual(repeat.rerun?.warnings.map(warning => warning.nodeId), [WRITE_FIXTURE_NODE_ID]);
  assert.equal(h.kernel.execute(h.command(repeat)).state, "confirmation-required");
  const before = effects(h);
  const unfinished = plan(["finish"]);
  assert.deepEqual(unfinished.rerun?.warnings, []);
  assert.equal(unfinished.rerun !== undefined && "continuation" in unfinished.rerun, false);
  const continued = h.start(unfinished);
  assert.ok(continued.envelope.continuation?.checkpoints.some(row => row.nodeId === WRITE_FIXTURE_NODE_ID));
  assert.equal((await h.execute(continued)).state, "done");
  assert.deepEqual(effects(h), before);
});

it("reuses a completed delegated result and its dependent write through interrupted Rerun and Start", async () => {
  const h = await fixture([], childReceiptDescriptor, [sourceBoundReadDescriptor], true);
  const source = interruptPaused(h);
  const children = h.database.authority.runs.listChildren(source.runId);
  assert.equal(children.length, 1);
  const values = readRerunValues({ database: h.database, reader: h.lifecycle, descriptors: h.descriptors }, source);
  assert.ok(values.state === "available", JSON.stringify(values));
  assert.ok(values.snapshot.retainedSteps?.some(step => !step.repeatable));
  const selectedStepKeys = childReceiptDescriptor.timeline.map(step => step.key)
    .filter(key => !values.snapshot.retainedSteps?.some(step => step.key === key));
  const before = effects(h);
  const plan = h.planner.plan({ workflowId: childReceiptDescriptor.id, dryRun: false, submissions: [], selectedStepKeys,
    rerunSource: { ...source, intent: "rerun", selectedStepKeys } });
  const continued = h.start(plan);
  assert.equal((await h.execute(continued)).state, "done");
  assert.deepEqual(effects(h), before);
  assert.deepEqual(h.database.authority.runs.listByWorkflow(sourceBoundReadDescriptor.id), children);
  const commandId = h.database.authority.startPlans.get(plan.startPlanId)?.consumedBy?.commandId;
  assert.ok(commandId);
  const originalAudit = h.database.authority.commandAudits.findByCommand(commandId);
  assert.ok(originalAudit?.result.state === "applied");
  const query = createStartCommandResultQuery(h.database, h.descriptors, () => undefined);
  assert.deepEqual(query(commandId), { state: "recorded", request: originalAudit.request, result: originalAudit.result });
});
it.each(["resume-parent", "manual-parent-resume"] as const)("requires the recorded Start to include its recovered delegated member under %s", async policy => {
  const descriptor = partialChildDescriptor(false, policy);
  const h = await fixture([2], descriptor, [sourceBoundReadDescriptor], true);
  const source = interruptPaused(h), before = effects(h);
  const originals = h.database.authority.runs.listChildren(source.runId);
  const failed = originals.find(child => child.lifecycle.state === "terminal" && child.lifecycle.outcome === "failed");
  assert.ok(failed);
  const values = readRerunValues({ database: h.database, reader: h.lifecycle, descriptors: h.descriptors }, source);
  assert.ok(values.state === "available", JSON.stringify(values));
  const selectedStepKeys = descriptor.timeline.map(step => step.key)
    .filter(key => !values.snapshot.retainedSteps?.some(step => step.key === key));
  const plan = h.planner.plan({ workflowId: descriptor.id, dryRun: false, submissions: [], selectedStepKeys,
    rerunSource: { ...source, intent: "rerun", selectedStepKeys } });
  const { database } = h;
  const command = h.command(plan), result = h.kernel.execute(command);
  assert.ok(result.state === "applied", JSON.stringify(result));
  const replacement = database.authority.runs.listChildren(source.runId).find(child => child.envelope.retryOf === failed.envelope.runId);
  assert.ok(replacement?.lifecycle.state === "queued");
  const commandId = database.authority.startPlans.get(plan.startPlanId)?.consumedBy?.commandId;
  assert.ok(commandId);
  const audit = database.authority.commandAudits.findByCommand(commandId);
  assert.ok(audit?.result.state === "applied");
  const runId = replacement.envelope.runId;
  const isMember = (target: CommandAuditRecord["versionChanges"][number]["target"]) => target.family === "run" && target.runId === runId;
  assert.ok(audit.result.affectedTargets.some(isMember));
  assert.ok(audit.versionChanges.some(change => isMember(change.target) && change.before === 0 && change.after === replacement.version));
  const parent = audit.versionChanges.find(change => change.target.family === "run" && change.target.runId !== runId);
  assert.ok(parent?.target.family === "run" && parent.before === 0);
  const expected = policy === "manual-parent-resume" ? 2 : 1;
  assert.equal(parent.after, expected);
  assert.equal(database.authority.runs.get(parent.target.runId)?.version, expected);
  assert.deepEqual(createStartCommandResultQuery(database, h.descriptors, () => undefined)(commandId),
    { state: "recorded", request: audit.request, result: audit.result });
  const altered = CommandAuditRecordSchema.parse({ ...audit, result: { ...audit.result, affectedTargets: audit.result.affectedTargets.filter(target => !isMember(target)) },
    versionChanges: audit.versionChanges.filter(change => !isMember(change.target)) });
  const commandAudits = { ...database.authority.commandAudits, findByCommand: () => altered };
  const query = createStartCommandResultQuery({ authority: { ...database.authority, commandAudits },
    withAuthorityReadSnapshot: read => database.withAuthorityReadSnapshot(read) }, h.descriptors, () => undefined);
  assert.throws(() => query(commandId), /start-command-result-/u);
  assert.deepEqual(effects(h), before);
});
function correctedContinuation(h: Fixture, raw: z.input<typeof Input>) {
  const source = h.failed, descriptor = h.descriptor, corrected = Input.parse(raw);
  return requireLifecycleApplied(h.lifecycle.create({ commandId: randomUUID(), code: descriptor.code, matchKey: `eid:${WRITE_FIXTURE_EID}`,
    workflow: descriptor.id, descriptorVersion: descriptor.version, contractFingerprint: descriptor.contractFingerprint,
    configFingerprint: source.envelope.configFingerprint, configSnapshotId: source.envelope.configSnapshotId,
    resolvedInstance: source.envelope.resolvedInstance, priority: source.envelope.priority, shape: source.envelope.shape, dryRun: false,
    ...(source.envelope.browserMode === undefined ? {} : { browserMode: source.envelope.browserMode }), retryOf: source.envelope.runId,
    input: { ...source.input, raw: corrected, parsed: { ...source.input.parsed, value: corrected } },
    ...(source.envelope.sourceBound === undefined ? {} : { sourceBound: source.envelope.sourceBound }), continuation: captureRunContinuation(h.database.authority, source),
    runtimeConfig: selectRunRuntime(h.database.authority) }, { title: "Corrected transaction continuation", actorId: "local-operator" }));
}

for (const door of ["first-delivery", "lost-acknowledgement"] as const) it(`${door} replays a completed dependent read only after the transaction restores its semantic output`, async () => {
  const h = await fixture([3], receiptDescriptor), before = effects(h);
  assert.equal(h.world.events.filter(event => event === "read:T123456").length, 1);
  const next = operatorRecover(h, h.failed, door === "lost-acknowledgement");
  assert.equal((await h.execute(next)).state, "done");
  assert.deepEqual(effects(h), before);
  assert.equal(h.world.events.filter(event => event === "read:T123456").length, 1);
});

for (const door of ["first-delivery", "lost-acknowledgement"] as const) it(`${door} reuses authenticated child-dependent transaction and receipt without relaunching the child`, async () => {
  const h = await fixture([3], childReceiptDescriptor, [sourceBoundReadDescriptor]), before = effects(h);
  const children = h.database.authority.runs.listChildren(h.failed.envelope.runId); assert.equal(children.length, 1);
  const next = operatorRecover(h, h.failed, door === "lost-acknowledgement");
  assert.equal((await h.execute(next)).state, "done");
  assert.deepEqual(effects(h), before);
  assert.deepEqual(h.database.authority.runs.listChildren(h.failed.envelope.runId), children);
  assert.equal(h.database.authority.runs.listByWorkflow(sourceBoundReadDescriptor.id).length, 1);
  assert.equal(h.world.events.filter(event => event === "read:T123456").length, 1);
});

for (const changed of [false, true]) it(`authenticates original all-settled members after a post-terminal replacement with ${changed ? "changed" : "unchanged"} mappings`, async () => {
  const h = await fixture([2, 4], partialChildDescriptor(changed), [sourceBoundReadDescriptor]);
  const originals = h.database.authority.runs.listChildren(h.failed.envelope.runId), before = effects(h);
  const sourceEffects = runOwnedTransactionEffects(h, h.failed);
  assert.equal(originals.length, 2);
  const done = originals.find(child => child.lifecycle.state === "terminal" && child.lifecycle.outcome === "done"); assert.ok(done);
  const next = operatorRecover(h);
  const replacement = h.database.authority.runs.listChildren(h.failed.envelope.runId).find(child => child.lifecycle.state === "queued"); assert.ok(replacement);
  assert.equal((await h.execute(replacement)).state, "done");
  const creationScope = AuthenticatedRunContinuation.authenticate(h.database.authority, h.fresh(next).envelope).dependency("child", "child", true);
  assert.ok(creationScope?.children.some(member => member.run.envelope.runId === replacement.envelope.runId),
    "creation-issued replacement belongs to the new continuation's original scope");
  assert.equal(h.fresh(h.failed).version, h.failed.version, "replacement does not revise the source parent");
  assert.equal((await h.execute(next)).state, changed ? "failed" : "done");
  if (changed) {
    assert.equal(h.database.authority.failures.listByRun(next.envelope.runId)[0]?.code, "RUN_CONTINUATION_REFUSED");
    assert.deepEqual(runOwnedTransactionEffects(h, h.failed), sourceEffects);
    assert.deepEqual(runOwnedTransactionEffects(h, next), { intents: [], checkpoints: [] });
  }
  assert.deepEqual(h.fresh(done), done, "completed sibling never launches again");
  assert.deepEqual(effects(h), before);
  assert.equal(h.world.events.filter(event => event === "read:T123456").length, 1);
});

it("refuses own-run transaction reuse after an in-flight child replacement without immutable original member authority", async () => {
  const h = await fixture([2], partialChildDescriptor(true), [sourceBoundReadDescriptor], true), before = effects(h);
  const sourceEffects = runOwnedTransactionEffects(h, h.failed);
  const failedChild = h.database.authority.runs.listChildren(h.failed.envelope.runId)
    .find(child => child.lifecycle.state === "terminal" && child.lifecycle.outcome === "failed"); assert.ok(failedChild);
  const replacement = operatorRecover(h, failedChild);
  assert.equal((await h.execute(replacement)).state, "done");
  const paused = h.fresh(h.failed);
  const resumed = requireLifecycleApplied(h.lifecycle.resumePaused({ commandId: randomUUID(), runId: paused.envelope.runId, expectedVersion: paused.version }));
  assert.equal((await h.execute(resumed)).state, "failed");
  const failure = h.database.authority.failures.listByRun(resumed.envelope.runId)[0];
  assert.equal(failure?.code, "RUN_CONTINUATION_REFUSED");
  assert.match(JSON.stringify(failure), /run-continuation-original-child-authority-unavailable/u);
  assert.deepEqual(effects(h), before);
  assert.deepEqual(runOwnedTransactionEffects(h, resumed), sourceEffects);
});

it("refuses missing or foreign native child receipt authority before transaction continuation admission", async () => {
  const h = await fixture([3], childReceiptDescriptor, [sourceBoundReadDescriptor]), before = effects(h);
  const repositories = h.database.authority;
  assert.throws(() => validateCompletedTransactionContinuations({ ...repositories,
    runResults: { ...repositories.runResults, get: () => undefined, getInitialSettlement: () => undefined, getSettlement: () => undefined } }, h.descriptor, h.failed));
  const actual = repositories.dependencies.evidence(h.failed.envelope.runId, "child");
  assert.throws(() => validateCompletedTransactionContinuations({ ...repositories,
    dependencies: { ...repositories.dependencies, evidence: () => ({ ...actual, parentRunId: RunIdSchema.parse(randomUUID()) }) } }, h.descriptor, h.failed),
  /delegation-owner-mismatch/u);
  assert.deepEqual(effects(h), before);
});

it("enters operator checkpoint recovery across a bounded chain without repeating the completed transaction", async () => {
  const h = await fixture([2, 3]);
  const before = effects(h); assert.equal(before.intents.length, 1); assert.equal(before.checkpoints.length, 1);
  const next = operatorRecover(h);
  assert.equal((await h.execute(next)).state, "failed");
  const second = h.fresh(next);
  assert.equal(h.database.authority.failures.listByRun(second.envelope.runId)[0]?.nodeId, "finish");
  assert.deepEqual(effects(h), before);
  const continued = operatorRecover(h, second);
  assert.equal(continued.envelope.sourceBound, undefined); assert.ok(continued.envelope.continuation);
  assert.equal((await h.execute(continued)).state, "done");
  assert.deepEqual(effects(h), before);
  assert.ok(h.database.authority.runCheckpoints.listByAttempt(descriptor.id, continued.envelope.itemId, "finish", continued.envelope.attempt)
    .some(row => row.runId === continued.envelope.runId));
  assert.equal(h.world.events.filter(event => event.startsWith("read:")).length, 2);
});

it("records a recovered continuation's later failure as after the source run's committed write", async () => {
  const h = await fixture([2, 3]);
  const before = effects(h);
  const next = operatorRecover(h);
  assert.ok(next.envelope.continuation);
  assert.equal((await h.execute(next)).state, "failed");
  assert.deepEqual(h.database.authority.writeIntents.listByRun(next.envelope.runId), []);
  const failure = h.database.authority.failures.listByRun(next.envelope.runId)[0]; assert.ok(failure);
  assert.equal(failure.nodeId, "finish");
  assert.equal(failure.writeState, "committed");
  const decision = failureDecision(FailureDetailWireSchema.parse({
    ...failureDetailWireFixture({ runId: next.envelope.runId, failureId: failure.failureId, traceId: failure.traceId, workflowId: descriptor.id }),
    writeState: failure.writeState,
    resolution: { capture: { failureId: failure.failureId, runId: next.envelope.runId, resolution: { status: "unresolved", version: 1 } } } }));
  assert.equal(decision.type, "failed-after-write");
  assert.deepEqual(decision.options.map(({ id }) => id), ["mark-as-failed"]);
  assert.deepEqual(effects(h), before);
});

it("uses the explicit operator recovery planner and executor for a completed natural-key continuation", async () => {
  const h = await fixture(), before = effects(h);
  const next = operatorRecover(h);
  assert.equal((await h.execute(next)).state, "done");
  assert.deepEqual(effects(h), before);
});

it("refuses a same-natural-key prepare correction before planning any transaction effects", async () => {
  const h = await fixture(), before = effects(h);
  const sourceEffects = runOwnedTransactionEffects(h, h.failed);
  assert.throws(() => validateCompletedTransactionContinuations(h.database.authority, h.descriptor, h.failed, { input: { eid: WRITE_FIXTURE_EID, memo: "10899999" } }),
    error => error instanceof RerunRefusedError && error.code === "invalid-value" && /mapped input changed/u.test(error.message));
  assert.deepEqual(effects(h), before);
  assert.deepEqual(runOwnedTransactionEffects(h, h.failed), sourceEffects);
});

it("refuses a commit-only non-key correction with unchanged prepare input and natural key", async () => {
  const h = await fixture([1], commitMemoDescriptor), before = effects(h);
  const sourceEffects = runOwnedTransactionEffects(h, h.failed);
  assert.throws(() => validateCompletedTransactionContinuations(h.database.authority, h.descriptor, h.failed, { input: { eid: WRITE_FIXTURE_EID, memo: "changed commit memo" } }),
    error => error instanceof RerunRefusedError && /mapped input changed/u.test(error.message));
  const next = correctedContinuation(h, { eid: WRITE_FIXTURE_EID, memo: "changed commit memo" });
  assert.equal((await h.execute(next)).state, "failed");
  assert.equal(h.database.authority.failures.listByRun(next.envelope.runId)[0]?.code, "RUN_CONTINUATION_REFUSED");
  assert.deepEqual(effects(h), before);
  assert.deepEqual(runOwnedTransactionEffects(h, h.failed), sourceEffects);
  assert.deepEqual(runOwnedTransactionEffects(h, next), { intents: [], checkpoints: [] });
});

it("refuses stale source selection before creating a continuation", async () => {
  const h = await fixture(), before = effects(h);
  const source = RerunSourceSchema.parse({ runId: h.failed.envelope.runId, expectedVersion: h.failed.version - 1, intent: "rerun",
    selectedStepKeys: descriptor.timeline.map(step => step.key) });
  assert.throws(() => previewRerunWarnings(h.database.authority, descriptor, source),
    error => error instanceof RerunRefusedError && error.code === "source-stale");
  assert.deepEqual(effects(h), before);
});

it("executor refuses changed prepare mapping under the same natural key before entering the sequencer", async () => {
  const h = await fixture(), before = effects(h);
  const sourceEffects = runOwnedTransactionEffects(h, h.failed);
  const corrected = { eid: WRITE_FIXTURE_EID, memo: "10899999" };
  const next = correctedContinuation(h, corrected);
  assert.equal((await h.execute(next)).state, "failed");
  assert.equal(h.database.authority.failures.listByRun(next.envelope.runId)[0]?.code, "RUN_CONTINUATION_REFUSED");
  assert.deepEqual(effects(h), before);
  assert.deepEqual(runOwnedTransactionEffects(h, h.failed), sourceEffects);
  assert.deepEqual(runOwnedTransactionEffects(h, next), { intents: [], checkpoints: [] });
});

for (const missing of ["checkpoint", "permanent-proof"] as const) it(`refuses missing retained ${missing} during admission with no transaction effects`, async () => {
  const h = await fixture(), before = effects(h), repositories = h.database.authority;
  const unavailable = { ...repositories,
    ...(missing === "checkpoint" ? { runCheckpoints: { ...repositories.runCheckpoints, get: () => undefined } }
      : { writeIntents: { ...repositories.writeIntents, findByPermanentKey: () => undefined } }) };
  assert.throws(() => validateCompletedTransactionContinuations(unavailable, descriptor, h.failed), RerunRefusedError);
  assert.deepEqual(effects(h), before);
});

it("refuses a genuinely acknowledged predecessor repeat at recovery admission before any new occurrence", async () => {
  const h = await fixture([2, 3, 5]);
  const initialWarning = h.proposal(h.failed, undefined, false, { eid: WRITE_FIXTURE_EID, memo: WRITE_FIXTURE_EID });
  assert.equal(initialWarning.rerun?.warnings.length, 1); assert.ok(initialWarning.rerun?.warningDigest);
  const fresh = h.start(h.proposal(h.failed, initialWarning.rerun.warningDigest, false, { eid: WRITE_FIXTURE_EID, memo: WRITE_FIXTURE_EID }));
  assert.equal(fresh.envelope.continuation, undefined); assert.ok(fresh.envelope.sourceBound);
  assert.equal((await h.execute(fresh)).state, "failed");
  const beforeTransaction = h.fresh(fresh);
  assert.equal(h.database.authority.failures.listByRun(beforeTransaction.envelope.runId)[0]?.nodeId, "before");
  const warning = h.proposal(beforeTransaction, undefined, false, { eid: WRITE_FIXTURE_EID, memo: WRITE_FIXTURE_EID });
  assert.equal(warning.rerun?.warnings.length, 1); assert.ok(warning.rerun?.warningDigest);
  const acknowledged = h.proposal(beforeTransaction, warning.rerun.warningDigest, false, { eid: WRITE_FIXTURE_EID, memo: WRITE_FIXTURE_EID });
  h.world.probeResults.push({ state: "present", proof: { transactionId: "T123456" } });
  h.world.commitOutput = { transactionId: "T234567" };
  const repeated = h.start(acknowledged);
  assert.equal((await h.execute(repeated)).state, "failed");
  const failedRepeat = h.fresh(repeated);
  assert.equal(h.database.authority.failures.listByRun(failedRepeat.envelope.runId)[0]?.nodeId, "finish");
  const before = effects(h);
  assert.equal(before.intents.length, 2); assert.equal(new Set(before.intents.map(intent => intent.idempotencyKey)).size, 2);
  assert.ok(before.intents.some(intent => intent.status === "committed" && intent.occurrence !== undefined));
  const rejected = recordHistoricalRecover(h, h.descriptor, { commandId: randomUUID(), requestedAt: h.clock.now().toISOString(), requestedBy: "local-operator",
    source: "dashboard", family: "run", type: "recover-run", target: { runId: failedRepeat.envelope.runId, expectedVersion: failedRepeat.version } });
  assert.ok(rejected.state === "rejected"); assert.equal(rejected.code, "RUN_CONTINUATION_REFUSED");
  assert.throws(() => validateCompletedTransactionContinuations(h.database.authority, h.descriptor, failedRepeat),
    error => error instanceof RerunRefusedError && error.code === "invalid-state" && /repeat-occurrence/u.test(error.message));
  assert.deepEqual(effects(h), before);
});

it("keeps an ordinary acknowledged repeat's own occurrence proof through Pause and Resume", async () => {
  const h = await fixture([2, 3]);
  const initialWarning = h.proposal(h.failed, undefined, false, { eid: WRITE_FIXTURE_EID, memo: WRITE_FIXTURE_EID });
  assert.equal(initialWarning.rerun?.warnings.length, 1); assert.ok(initialWarning.rerun?.warningDigest);
  const fresh = h.start(h.proposal(h.failed, initialWarning.rerun.warningDigest, false, { eid: WRITE_FIXTURE_EID, memo: WRITE_FIXTURE_EID }));
  assert.equal(fresh.envelope.continuation, undefined); assert.ok(fresh.envelope.sourceBound);
  assert.equal((await h.execute(fresh)).state, "failed");
  const failedBefore = h.fresh(fresh);
  assert.equal(h.database.authority.failures.listByRun(failedBefore.envelope.runId)[0]?.nodeId, "before");
  const warning = h.proposal(failedBefore, undefined, false, { eid: WRITE_FIXTURE_EID, memo: WRITE_FIXTURE_EID });
  assert.equal(warning.rerun?.warnings.length, 1); assert.ok(warning.rerun?.warningDigest);
  const acknowledged = h.proposal(failedBefore, warning.rerun.warningDigest, false, { eid: WRITE_FIXTURE_EID, memo: WRITE_FIXTURE_EID });
  h.world.probeResults.push({ state: "present", proof: { transactionId: "T123456" } });
  h.world.commitOutput = { transactionId: "T234567" };
  let repeated = h.start(acknowledged);
  h.world.onCommitClick = () => {
    const active = h.fresh(repeated);
    requireLifecycleApplied(h.lifecycle.pause({ commandId: randomUUID(), runId: active.envelope.runId, expectedVersion: active.version }));
  };
  assert.equal((await h.execute(repeated)).state, "abandoned");
  delete h.world.onCommitClick;
  repeated = h.fresh(repeated); assert.equal(repeated.pause?.state, "paused");
  const before = effects(h); assert.equal(before.intents.length, 2);
  assert.ok(before.intents.some(intent => intent.status === "committed" && intent.occurrence !== undefined && WriteFixtureProofSchema.parse(intent.completionProof.value).transactionId === "T234567"));
  repeated = requireLifecycleApplied(h.lifecycle.resumePaused({ commandId: randomUUID(), runId: repeated.envelope.runId, expectedVersion: repeated.version }));
  assert.equal((await h.execute(repeated)).state, "done");
  assert.deepEqual(effects(h), before);
});

it("refuses own-run transaction reuse when a conditional mapping task reaches an in-flight child replacement", async () => {
  const replaced = EidSchema.parse("10899999");
  const mappedEid = ({ outputs }: { outputs: { mapped?: { eid: z.output<typeof EidSchema> } } }) => {
    if (outputs.mapped === undefined) throw new Error("mapped skipped"); return { eid: outputs.mapped.eid };
  };
  const selected = defineWorkflowDescriptor({ ...metadata, flow: flow(Input)
    .childRun("child", { id: staleChildDescriptor.id, input: Input, result: sourceBoundReadContract.output }, {
      dependsOn: [], edgeId: DelegationEdgeIdSchema.parse("child"), cardinality: "many", await: "terminal", join: "all-settled",
      policy: { onChildFailed: "allow-partial", cascadeCancel: "cascade", afterChildRetry: "resume-parent", visibility: "inline" },
      bind: ({ input }) => [{ eid: input.eid }, { eid: replaced }], deriveChildItemId: (_input, identity) => identity.canonicalItemId })
    .step("mapped", staleRead, { dependsOn: ["child"], replay: "always-rerun", when: { kind: "equals", of: { from: "input", path: "eid" }, value: WRITE_FIXTURE_EID },
      bind: ({ outputs }) => {
        const first = outputs.child[0]; if (first?.state !== "done") throw new Error("first child not done");
        return { eid: outputs.child[1]?.state === "done" ? outputs.child[1].output.eid : first.output.eid };
      } })
    .transaction(WRITE_FIXTURE_NODE_ID, { dependsOn: ["mapped"], prepare: { uses: WriteFixturePrepare, bind: mappedEid },
      commit: { uses: WriteFixtureCommit, bind: ({ input }) => ({ eid: input.eid }) }, dryRun: "stop-after-prepare", probePolicy: "always", probeToFenceMaxMs: 30_000 })
    .transaction("later-write", { dependsOn: ["mapped"], prepare: { uses: WriteFixturePrepare, bind: mappedEid },
      commit: { uses: WriteFixtureCommit, bind: () => ({ eid: replaced }) }, dryRun: "stop-after-prepare", probePolicy: "always", probeToFenceMaxMs: 30_000 })
    .build({ schema: WriteFixtureCommit.output, dependsOn: [WRITE_FIXTURE_NODE_ID], derive: ({ outputs }) => outputs[WRITE_FIXTURE_NODE_ID].output }) });
  let replacedReads = 0;
  const h = await sourceBoundHarness(selected, world => {
    const read = defineTask(staleRead, { sessions: [], async run({ input, ctx }) {
      h.clock.advanceWall(1);
      if (input.eid === replaced && (replacedReads += 1) === 1) throw new Error("fixture member failure");
      ctx.recordData({ direction: "read", field: "eid", value: input.eid });
      return { eid: input.eid };
    } });
    const writes = buildWriteFixtureRegistry(world);
    return defineTaskStoreRegistry([defineServiceStore("ocr", { read }), ...writes.stores], {
      scenarioIds: [...staleRead.scenarios, ...writes.corpus.scenarioIds],
      tasks: [{ id: staleRead.id, effect: staleRead.effect }, ...writes.corpus.tasks],
    });
  }, undefined, { childDescriptors: [staleChildDescriptor], durableSpans: true });
  cleanups.push(h.dispose);
  h.world.probeResults.push(absentProbeEvidence(h.clock.now().toISOString()), absentProbeEvidence(h.clock.now().toISOString()));
  const source = h.start(h.proposal(undefined, undefined, false, { eid: WRITE_FIXTURE_EID }));
  const failures = (runId: string) => JSON.stringify(h.database.authority.failures.listByRun(runId));
  const commits = () => h.world.events.filter(event => event.startsWith("commit-click:")).length;
  assert.equal((await h.execute(source)).state, "yielded-delegation", failures(source.envelope.runId));
  const members = h.database.authority.runs.listChildren(source.envelope.runId); assert.equal(members.length, 2);
  for (const member of members) assert.ok(["done", "failed"].includes((await h.execute(member)).state));
  h.world.onCommitClick = () => {
    const active = h.fresh(source);
    requireLifecycleApplied(h.lifecycle.pause({ commandId: randomUUID(), runId: active.envelope.runId, expectedVersion: active.version }));
  };
  assert.equal((await h.execute(source)).state, "abandoned", failures(source.envelope.runId));
  delete h.world.onCommitClick;
  assert.equal(commits(), 1);
  const sourceEffects = runOwnedTransactionEffects(h, h.fresh(source));
  const failedChild = h.database.authority.runs.listChildren(source.envelope.runId)
    .find(child => child.lifecycle.state === "terminal" && child.lifecycle.outcome === "failed"); assert.ok(failedChild);
  const replacement = operatorRecover({ ...h, failed: failedChild }, failedChild);
  assert.equal((await h.execute(replacement)).state, "done", failures(replacement.envelope.runId));
  h.clock.advanceWall(1_000);
  const paused = h.fresh(source); assert.equal(paused.pause?.state, "paused");
  const resumed = requireLifecycleApplied(h.lifecycle.resumePaused({ commandId: randomUUID(), runId: paused.envelope.runId, expectedVersion: paused.version }));
  assert.equal((await h.execute(resumed)).state, "failed", failures(resumed.envelope.runId));
  const failure = h.database.authority.failures.listByRun(resumed.envelope.runId).at(-1);
  assert.equal(failure?.code, "RUN_CONTINUATION_REFUSED", JSON.stringify(failure));
  assert.match(JSON.stringify(failure), /run-continuation-original-child-authority-unavailable/u);
  assert.equal(commits(), 1);
  assert.deepEqual(runOwnedTransactionEffects(h, h.fresh(resumed)), sourceEffects);
});

const childAfterReadDescriptor = defineWorkflowDescriptor({ ...metadata, flow: flow(Input)
  .step("before", sourceBoundReadContract, { dependsOn: [], replay: "always-rerun", bind: ({ input }) => ({ eid: input.eid, memo: "source" }) })
  .childRun("child", { id: sourceBoundReadDescriptor.id, input: Input, result: sourceBoundReadContract.output }, {
    dependsOn: ["before"], edgeId: DelegationEdgeIdSchema.parse("child"), cardinality: "one", await: "terminal", join: "one",
    policy: { onChildFailed: "fail-parent", cascadeCancel: "cascade", afterChildRetry: "resume-parent", visibility: "inline" },
    bind: ({ outputs }) => ({ eid: outputs.before.eid }), deriveChildItemId: (_input, identity) => identity.canonicalItemId })
  .transaction(WRITE_FIXTURE_NODE_ID, { dependsOn: ["child"],
    prepare: { uses: WriteFixturePrepare, bind: ({ outputs }) => { if (outputs.child.state !== "done") throw new Error("child not done"); return { eid: outputs.child.output.eid }; } },
    commit: { uses: WriteFixtureCommit, bind: ({ outputs }) => { if (outputs.child.state !== "done") throw new Error("child not done"); return { eid: outputs.child.output.eid }; } },
    dryRun: "stop-after-prepare", probePolicy: "always", probeToFenceMaxMs: 30_000 })
  .step("finish", sourceBoundReadContract, { dependsOn: [WRITE_FIXTURE_NODE_ID], replay: "checkpoint", bind: ({ input }) => ({ eid: input.eid, memo: "finish" }) })
  .build({ schema: WriteFixtureCommit.output, dependsOn: [WRITE_FIXTURE_NODE_ID], derive: ({ outputs }) => outputs[WRITE_FIXTURE_NODE_ID].output }) });

for (const changed of [false, true]) it(`${changed ? "refuses" : "reuses"} a retained delegation on Recover when the parent re-read its input at the manifest's wall time${changed ? " with a new value" : ""}`, async () => {
  const sourceValues = [WRITE_FIXTURE_EID, changed ? EidSchema.parse("10899999") : WRITE_FIXTURE_EID];
  let finishCalls = 0;
  const h = await sourceBoundHarness(childAfterReadDescriptor, world => {
    const read = defineTask(sourceBoundReadContract, { sessions: [], async run({ input, ctx }) {
      if (input.memo === "finish" && (finishCalls += 1) === 1) throw new Error("fixture downstream failure");
      const eid = input.memo === "source" ? sourceValues.shift() : input.eid; assert.ok(eid);
      ctx.recordData({ direction: "read", field: "eid", value: eid });
      return { eid };
    } });
    const writes = buildWriteFixtureRegistry(world);
    return defineTaskStoreRegistry([defineServiceStore("ocr", { read }), ...writes.stores], {
      scenarioIds: [...sourceBoundReadContract.scenarios, ...writes.corpus.scenarioIds],
      tasks: [{ id: sourceBoundReadContract.id, effect: sourceBoundReadContract.effect }, ...writes.corpus.tasks],
    });
  }, undefined, { childDescriptors: [sourceBoundReadDescriptor], durableSpans: true });
  cleanups.push(h.dispose);
  h.world.probeResults.push(absentProbeEvidence(h.clock.now().toISOString()));
  const source = h.start(h.proposal(undefined, undefined, false, { eid: WRITE_FIXTURE_EID }));
  const failures = () => JSON.stringify(h.database.authority.failures.listByRun(source.envelope.runId));
  assert.equal((await h.execute(source)).state, "yielded-delegation", failures());
  const children = h.database.authority.runs.listChildren(source.envelope.runId); assert.equal(children.length, 1);
  for (const member of children) assert.equal((await h.execute(member)).state, "done");
  assert.equal((await h.execute(source)).state, "failed");
  const manifest = h.database.authority.delegationManifests.listByParentRun(source.envelope.runId)[0]; assert.ok(manifest);
  const rows = h.database.authority.runCheckpoints.listByItem(source.envelope.workflow, source.envelope.itemId).filter(row => row.nodeId === "before");
  assert.equal(rows.length, 2);
  for (const row of rows) assert.equal(row.writtenAt, manifest.createdAt);
  const failed = h.fresh(source), sourceEffects = runOwnedTransactionEffects(h, failed), next = operatorRecover({ ...h, failed }, failed);
  const outcome = await h.execute(next);
  const commits = h.world.events.filter(event => event.startsWith("commit-click:")).length;
  assert.deepEqual(sourceValues, []);
  assert.equal(h.database.authority.runs.listByWorkflow(sourceBoundReadDescriptor.id).length, 1);
  if (!changed) {
    assert.equal(outcome.state, "done", JSON.stringify(h.database.authority.failures.listByRun(next.envelope.runId)));
    assert.equal(commits, 1);
    return;
  }
  assert.equal(outcome.state, "failed");
  const failure = h.database.authority.failures.listByRun(next.envelope.runId).at(-1);
  assert.equal(failure?.code, "RUN_CONTINUATION_REFUSED", JSON.stringify(failure));
  assert.match(JSON.stringify(failure), /run-continuation-child-input-mismatch/u);
  assert.equal(commits, 0);
  assert.deepEqual(h.database.authority.writeIntents.listByBusinessKey("ucpath", WRITE_FIXTURE_KEY_DIGEST), []);
  assert.deepEqual(runOwnedTransactionEffects(h, failed), sourceEffects);
  assert.deepEqual(runOwnedTransactionEffects(h, next), { intents: [], checkpoints: [] });
});
