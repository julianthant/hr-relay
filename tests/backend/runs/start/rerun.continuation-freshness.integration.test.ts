import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, it } from "vitest";
import { defineWorkflowDescriptor } from "../../../../src/workflow-kit/workflow.js";
import { flow } from "../../../../src/workflow-kit/flow.js";
import { defineServiceStore, defineTaskStoreRegistry } from "../../../../src/workflow-kit/task-registry.js";
import { defineTask } from "../../../../src/workflow-kit/task.js";
import { DelegationEdgeIdSchema, EidSchema } from "../../../../src/rules/identity/ids.js";
import { requireLifecycleApplied } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { sourceBoundHarness } from "../../../support/fixtures/integration/source-bound-fixtures.js";
import { sourceBoundReadContract, sourceBoundReadDescriptor, sourceBoundReadStores } from "../../../support/fixtures/source-bound-read-fixtures.js";
import {
  absentProbeEvidence, WriteFixtureCommit, WriteFixturePrepare, WRITE_FIXTURE_EID, WRITE_FIXTURE_KEY_DIGEST,
  WRITE_FIXTURE_NODE_ID,
} from "../../../support/fixtures/write-sequencer-contracts.js";
import { buildWriteFixtureRegistry } from "../../../support/fixtures/write-sequencer-fixtures.js";
import { ContinuationInput as Input, continuationMetadata as metadata, operatorRecover, runOwnedTransactionEffects, staleChildDescriptor, staleRead } from "../../../support/helpers/backend/rerun-continuation-fixture.js";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

const staleReadDescriptor = (beforeReplay: "always-rerun" | "checkpoint") => defineWorkflowDescriptor({ ...metadata, flow: flow(Input)
  .step("before", staleRead, { dependsOn: [], replay: beforeReplay, bind: ({ input }) => ({ eid: input.eid }) })
  .step("check", staleRead, { dependsOn: ["before"], replay: "checkpoint", bind: ({ outputs }) => ({ eid: outputs.before.eid }) })
  .transaction(WRITE_FIXTURE_NODE_ID, { dependsOn: ["check"], prepare: { uses: WriteFixturePrepare, bind: ({ outputs }) => ({ eid: outputs.check.eid }) },
    commit: { uses: WriteFixtureCommit, bind: ({ outputs }) => ({ eid: outputs.check.eid }) }, dryRun: "stop-after-prepare", probePolicy: "always", probeToFenceMaxMs: 30_000 })
  .build({ schema: WriteFixtureCommit.output, dependsOn: [WRITE_FIXTURE_NODE_ID], derive: ({ outputs }) => outputs[WRITE_FIXTURE_NODE_ID].output }) });

async function staleReadFixture(beforeReplay: "always-rerun" | "checkpoint", failOn: readonly number[], dryRun = false) {
  const hooks: { onRead?: () => void } = {};
  const h = await sourceBoundHarness(staleReadDescriptor(beforeReplay), world => {
    const reads = sourceBoundReadStores(world, failOn, () => hooks.onRead?.(), staleRead), writes = buildWriteFixtureRegistry(world);
    return defineTaskStoreRegistry([...reads.stores, ...writes.stores], {
      scenarioIds: [...reads.corpus.scenarioIds, ...writes.corpus.scenarioIds], tasks: [...reads.corpus.tasks, ...writes.corpus.tasks],
    });
  });
  cleanups.push(h.dispose);
  h.world.probeResults.push(absentProbeEvidence(h.clock.now().toISOString()));
  const source = h.start(h.proposal(undefined, undefined, dryRun, { eid: WRITE_FIXTURE_EID }));
  const beforeRows = () => h.database.authority.runCheckpoints.listByItem(source.envelope.workflow, source.envelope.itemId).filter(row => row.nodeId === "before");
  const commits = () => h.world.events.filter(event => event.startsWith("commit-click:")).length;
  const intents = () => h.database.authority.writeIntents.listByBusinessKey("ucpath", WRITE_FIXTURE_KEY_DIGEST);
  return { h, hooks, source, beforeRows, commits, intents };
}

async function pausedInsideFirstRead(beforeReplay: "always-rerun" | "checkpoint", dryRun = false) {
  const f = await staleReadFixture(beforeReplay, [], dryRun), { h, source } = f;
  let reads = 0;
  f.hooks.onRead = () => {
    reads += 1;
    if (reads === 1) {
      const active = h.fresh(source);
      requireLifecycleApplied(h.lifecycle.pause({ commandId: randomUUID(), runId: active.envelope.runId, expectedVersion: active.version }));
    }
    h.clock.advanceWall(1);
  };
  assert.equal((await h.execute(source)).state, "abandoned");
  const paused = h.fresh(source); assert.equal(paused.pause?.state, "paused");
  assert.equal(f.beforeRows().length, 1); assert.deepEqual(f.intents(), []);
  h.clock.advanceWall(1_000);
  const resumed = requireLifecycleApplied(h.lifecycle.resumePaused({ commandId: randomUUID(), runId: paused.envelope.runId, expectedVersion: paused.version }));
  assert.ok(resumed.envelope.continuation);
  return { ...f, resumed, outcome: await h.execute(resumed) };
}

function assertReadAgain(f: Awaited<ReturnType<typeof staleReadFixture>>, runId: string, firstObservedAt: string) {
  const rows = f.beforeRows(); assert.equal(rows.length, 2);
  const latest = rows.at(-1); assert.ok(latest); assert.equal(latest.runId, runId);
  assert.ok(Date.parse(latest.provenance[0]?.observedAt ?? "") > Date.parse(firstObservedAt));
}

it("reads a stale always-rerun checkpoint again when Recover continues before the write", async () => {
  const f = await staleReadFixture("always-rerun", [2]), { h } = f;
  f.hooks.onRead = () => h.clock.advanceWall(1);
  assert.equal((await h.execute(f.source)).state, "failed");
  const failed = h.fresh(f.source);
  assert.equal(h.database.authority.failures.listByRun(failed.envelope.runId)[0]?.nodeId, "check");
  const firstObservedAt = f.beforeRows()[0]?.provenance[0]?.observedAt; assert.ok(firstObservedAt);
  h.clock.advanceWall(1_000);
  const next = operatorRecover({ ...h, failed }, failed);
  assert.ok(next.envelope.continuation);
  const outcome = await h.execute(next);
  assert.equal(outcome.state, "done", JSON.stringify(h.database.authority.failures.listByRun(next.envelope.runId)));
  assertReadAgain(f, next.envelope.runId, firstObservedAt);
  assert.equal(f.commits(), 1);
  assert.deepEqual(f.intents().map(intent => intent.status), ["committed"]);
});

it("reads a stale always-rerun checkpoint again when a paused run resumes before the write", async () => {
  const f = await pausedInsideFirstRead("always-rerun");
  const firstObservedAt = f.beforeRows()[0]?.provenance[0]?.observedAt; assert.ok(firstObservedAt);
  assert.equal(f.outcome.state, "done", JSON.stringify(f.h.database.authority.failures.listByRun(f.resumed.envelope.runId)));
  assertReadAgain(f, f.resumed.envelope.runId, firstObservedAt);
  assert.equal(f.commits(), 1);
  assert.deepEqual(f.intents().map(intent => intent.status), ["committed"]);
});

it("reads a stale always-rerun checkpoint again when a paused dry run resumes", async () => {
  const f = await pausedInsideFirstRead("always-rerun", true);
  const firstObservedAt = f.beforeRows()[0]?.provenance[0]?.observedAt; assert.ok(firstObservedAt);
  assert.equal(f.outcome.state, "done", JSON.stringify(f.h.database.authority.failures.listByRun(f.resumed.envelope.runId)));
  assertReadAgain(f, f.resumed.envelope.runId, firstObservedAt);
  assert.equal(f.commits(), 0);
  assert.deepEqual(f.intents(), []);
});

it("still refuses a stale checkpoint-policy fact when a paused run resumes before the write", async () => {
  const f = await pausedInsideFirstRead("checkpoint");
  assert.equal(f.outcome.state, "failed");
  const failure = f.h.database.authority.failures.listByRun(f.resumed.envelope.runId)[0];
  assert.equal(failure?.code, "RESUME_VALIDATION_FAILED");
  assert.match(JSON.stringify(failure), /CheckpointFreshnessError/u);
  assert.equal(f.beforeRows().length, 1);
  assert.equal(f.commits(), 0);
  assert.deepEqual(f.intents(), []);
});

const ownSettlementDescriptor = defineWorkflowDescriptor({ ...metadata, flow: flow(Input)
  .step("before", staleRead, { dependsOn: [], replay: "always-rerun", bind: ({ input }) => ({ eid: input.eid, memo: "source" }) })
  .step("check", staleRead, { dependsOn: [], replay: "always-rerun", bind: ({ input }) => ({ eid: input.eid }) })
  .transaction(WRITE_FIXTURE_NODE_ID, { dependsOn: ["before"], prepare: { uses: WriteFixturePrepare, bind: ({ outputs }) => ({ eid: outputs.before.eid }) },
    commit: { uses: WriteFixtureCommit, bind: ({ input }) => ({ eid: input.eid }) }, dryRun: "stop-after-prepare", probePolicy: "always", probeToFenceMaxMs: 30_000 })
  .childRun("child", { id: sourceBoundReadDescriptor.id, input: Input, result: sourceBoundReadContract.output }, {
    dependsOn: [], edgeId: DelegationEdgeIdSchema.parse("child"), cardinality: "one", await: "terminal", join: "one",
    policy: { onChildFailed: "fail-parent", cascadeCancel: "cascade", afterChildRetry: "resume-parent", visibility: "inline" },
    bind: ({ input }) => ({ eid: input.eid }), deriveChildItemId: (_input, identity) => identity.canonicalItemId })
  .build({ schema: WriteFixtureCommit.output, dependsOn: [WRITE_FIXTURE_NODE_ID], derive: ({ outputs }) => outputs[WRITE_FIXTURE_NODE_ID].output }) });

for (const [door, probe] of [["resume", "absent"], ["recover", "absent"], ["resume", "present"]] as const) it(`replays its own settled transaction from the receipt after ${door} when a later read differs${probe === "present" ? " and the record was already present" : ""}`, async () => {
  const changed = EidSchema.parse("10899999"), hooks: { settled?: () => boolean; onRead?: (memo: string | undefined) => void } = {};
  const h = await sourceBoundHarness(ownSettlementDescriptor, world => {
    const read = defineTask(staleRead, { sessions: [], async run({ input, ctx }) {
      hooks.onRead?.(input.memo);
      const eid = input.memo === "source" && hooks.settled?.() === true ? changed : input.eid;
      ctx.recordData({ direction: "read", field: "eid", value: eid });
      return { eid };
    } });
    const writes = buildWriteFixtureRegistry(world);
    return defineTaskStoreRegistry([defineServiceStore("ocr", { read }), ...writes.stores], {
      scenarioIds: [...staleRead.scenarios, ...writes.corpus.scenarioIds],
      tasks: [{ id: staleRead.id, effect: staleRead.effect }, ...writes.corpus.tasks],
    });
  }, undefined, { childDescriptors: [staleChildDescriptor], durableSpans: true });
  cleanups.push(h.dispose);
  h.world.probeResults.push(probe === "present" ? { state: "present", proof: { transactionId: "T123456" } } : absentProbeEvidence(h.clock.now().toISOString()));
  const source = h.start(h.proposal(undefined, undefined, false, { eid: WRITE_FIXTURE_EID }));
  const rows = (nodeId: string) => h.database.authority.runCheckpoints.listByItem(source.envelope.workflow, source.envelope.itemId).filter(row => row.nodeId === nodeId);
  const failures = (runId: string) => JSON.stringify(h.database.authority.failures.listByRun(runId));
  hooks.settled = () => rows(WRITE_FIXTURE_NODE_ID).length > 0;
  let stopped = false;
  hooks.onRead = memo => {
    h.clock.advanceWall(1);
    if (stopped || memo !== (door === "resume" ? "source" : undefined)) return;
    stopped = true;
    if (door === "recover") throw new Error("fixture check failure");
    const active = h.fresh(source);
    requireLifecycleApplied(h.lifecycle.pause({ commandId: randomUUID(), runId: active.envelope.runId, expectedVersion: active.version }));
  };
  assert.equal((await h.execute(source)).state, door === "resume" ? "abandoned" : "failed", failures(source.envelope.runId));
  const halted = h.fresh(source);
  h.clock.advanceWall(1_000);
  const next = door === "resume"
    ? requireLifecycleApplied(h.lifecycle.resumePaused({ commandId: randomUUID(), runId: halted.envelope.runId, expectedVersion: halted.version }))
    : operatorRecover({ ...h, failed: halted }, halted);
  assert.ok(next.envelope.continuation);
  assert.equal((await h.execute(next)).state, "yielded-delegation", failures(next.envelope.runId));
  const children = h.database.authority.runs.listChildren(next.envelope.runId); assert.equal(children.length, 1);
  for (const member of children) assert.equal((await h.execute(member)).state, "done", failures(member.envelope.runId));
  h.clock.advanceWall(1_000);
  const outcome = await h.execute(next);
  assert.equal(outcome.state, "done", failures(next.envelope.runId));
  assert.equal(h.world.events.filter(event => event.startsWith("commit-click:")).length, probe === "present" ? 0 : 1);
  if (probe === "absent") assert.deepEqual(h.database.authority.writeIntents.listByBusinessKey("ucpath", WRITE_FIXTURE_KEY_DIGEST).map(intent => intent.status), ["committed"]);
  assert.equal(h.database.authority.runs.listByWorkflow(sourceBoundReadDescriptor.id).length, 1);
  const settlement = rows(WRITE_FIXTURE_NODE_ID); assert.equal(settlement.length, 1);
  if (probe === "present") assert.match(JSON.stringify(settlement[0]?.output), /"disposition":"already-present"/u);
  const latest = rows("before").at(-1); assert.ok(latest); assert.equal(latest.runId, next.envelope.runId);
  assert.match(JSON.stringify(latest.output), new RegExp(changed, "u"));
});

const changedSourceDescriptor = defineWorkflowDescriptor({ ...metadata, flow: flow(Input)
  .step("before", staleRead, { dependsOn: [], replay: "always-rerun", bind: ({ input }) => ({ eid: input.eid, memo: "source" }) })
  .step("mapped", staleRead, { dependsOn: ["before"], replay: "checkpoint", bind: ({ outputs }) => ({ eid: outputs.before.eid }) })
  .transaction(WRITE_FIXTURE_NODE_ID, { dependsOn: ["mapped"], prepare: { uses: WriteFixturePrepare, bind: ({ outputs }) => ({ eid: outputs.mapped.eid }) },
    commit: { uses: WriteFixtureCommit, bind: ({ outputs }) => ({ eid: outputs.mapped.eid }) }, dryRun: "stop-after-prepare", probePolicy: "always", probeToFenceMaxMs: 30_000 })
  .build({ schema: WriteFixtureCommit.output, dependsOn: [WRITE_FIXTURE_NODE_ID], derive: ({ outputs }) => outputs[WRITE_FIXTURE_NODE_ID].output }) });

for (const interrupted of [false, true]) it(`refuses a paused run whose completed downstream checkpoint no longer matches its re-read source${interrupted ? " after a pause inside the re-read" : ""}`, async () => {
  const sourceValues = [WRITE_FIXTURE_EID, EidSchema.parse("10899999")];
  const hooks: { onSource?: () => void; onMapped?: () => void } = {};
  const h = await sourceBoundHarness(changedSourceDescriptor, world => {
    const read = defineTask(staleRead, { sessions: [], async run({ input, ctx }) {
      const eid = input.memo === "source" ? sourceValues.shift() : input.eid; assert.ok(eid);
      ctx.recordData({ direction: "read", field: "eid", value: eid });
      if (input.memo === "source") hooks.onSource?.(); else hooks.onMapped?.();
      return { eid };
    } });
    const writes = buildWriteFixtureRegistry(world);
    return defineTaskStoreRegistry([defineServiceStore("ocr", { read }), ...writes.stores], {
      scenarioIds: [...staleRead.scenarios, ...writes.corpus.scenarioIds],
      tasks: [{ id: staleRead.id, effect: staleRead.effect }, ...writes.corpus.tasks],
    });
  });
  cleanups.push(h.dispose);
  h.world.probeResults.push(absentProbeEvidence(h.clock.now().toISOString()));
  const source = h.start(h.proposal(undefined, undefined, false, { eid: WRITE_FIXTURE_EID }));

  hooks.onSource = () => h.clock.advanceWall(1);
  hooks.onMapped = () => {
    const active = h.fresh(source);
    requireLifecycleApplied(h.lifecycle.pause({ commandId: randomUUID(), runId: active.envelope.runId, expectedVersion: active.version }));
  };
  assert.equal((await h.execute(source)).state, "abandoned", JSON.stringify(h.database.authority.failures.listByRun(source.envelope.runId)));
  delete hooks.onSource; delete hooks.onMapped;
  const paused = h.fresh(source); assert.equal(paused.pause?.state, "paused");
  let resumed = requireLifecycleApplied(h.lifecycle.resumePaused({ commandId: randomUUID(), runId: paused.envelope.runId, expectedVersion: paused.version }));
  if (interrupted) {
    hooks.onSource = () => {
      const active = h.fresh(source);
      requireLifecycleApplied(h.lifecycle.pause({ commandId: randomUUID(), runId: active.envelope.runId, expectedVersion: active.version }));
    };
    assert.equal((await h.execute(resumed)).state, "abandoned", JSON.stringify(h.database.authority.failures.listByRun(source.envelope.runId)));
    delete hooks.onSource;
    const again = h.fresh(source); assert.equal(again.pause?.state, "paused");
    resumed = requireLifecycleApplied(h.lifecycle.resumePaused({ commandId: randomUUID(), runId: again.envelope.runId, expectedVersion: again.version }));
  }
  assert.equal((await h.execute(resumed)).state, "failed");
  const failure = h.database.authority.failures.listByRun(resumed.envelope.runId).at(-1);
  assert.equal(failure?.code, interrupted ? "RESUME_VALIDATION_FAILED" : "RUN_CONTINUATION_REFUSED", JSON.stringify(failure));
  assert.match(JSON.stringify(failure), interrupted ? /Completed node \\"mapped\\" has incompatible corrected input/u : /run-continuation-task-input-mismatch/u);
  assert.deepEqual(sourceValues, []);
  assert.equal(h.world.events.filter(event => event.startsWith("commit-click:")).length, 0);
  assert.deepEqual(h.database.authority.writeIntents.listByBusinessKey("ucpath", WRITE_FIXTURE_KEY_DIGEST), []);
  assert.deepEqual(runOwnedTransactionEffects(h, resumed), { intents: [], checkpoints: [] });
});
