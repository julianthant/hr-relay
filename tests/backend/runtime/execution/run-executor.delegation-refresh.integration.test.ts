import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach,it } from "vitest";
import { z } from "zod";
import { RunRecordSchema, type RunRecord } from "../../../../src/models/run/record.js";
import { DelegationManifestSchema } from "../../../../src/rules/workflow/dependencies.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { DelegationTerminalDependencySchema,delegationDependencyRecord } from "../../../../src/models/run/result.js";
import { deriveSchemaHash } from "../../../../src/models/validation/schema-bound-value.js";
import { authorizeWorkflowDelegationRefresh,assertWorkflowDelegationRefreshAuthorization,descriptorRuntimeNodes } from "../../../../src/workflow-kit/workflow.js";
import { currentDelegationManifests,readDelegationEvidence,readDelegationScopeEvidence } from "../../../../src/backend/storage/sqlite/delegation-authority.js";
import { childSettledReviewModules,childSettledObservationModules,childRevisedMembershipModules,childRevisedExpiringModules } from "../../../support/fixtures/child-execution-workflows.js";
import {
  Plan1CanonicalInput, Plan1Input, Plan1Output, plan1Contract, plan1ExpiringFailureStores, plan1ControlledFailureStores, plan1TransientFailureStores, plan1Leaf, plan1Stores,
} from "../../../support/fixtures/plan1-operation-workflows.js";
import { bindFixtureLogFiles, captureLogs } from "../../../support/helpers/storage/captured-logs.js";
import { createDelegationExecutionWorld } from "../../../support/helpers/backend/delegation-execution-world.js";
import { composeQueueSummaries } from "../../../../src/backend/app/composition/dashboard/queue-summaries.js";
import { createOperatorProjection } from "../../../../src/backend/app/composition/dashboard/queue.js";
import { createOperatorRunDetail } from "../../../../src/backend/app/composition/dashboard/run-detail.js";
import { gateNodeViewsOf } from "../../../../src/backend/app/composition/dashboard/run-detail-descriptors.js";
import type { RunQueueProjectionChange } from "../../../../src/backend/runs/projections/run-queue-projection.js";
import { buildRunDetail } from "../../../../src/backend/runs/queries/run-detail.js";
import type { QueueSurfaceWire } from "../../../../src/models/dashboard/projection.js";
import { searchPartitionDay } from "../../../../src/models/dashboard/search-calendar.js";
import { EidSchema } from "../../../../src/rules/identity/ids.js";
import { STANDARD_WORKFLOW_ACTIONS } from "../../../../src/models/workflow/presentation.js";
import { defineWorkflowRole } from "../../../../src/workflow-kit/validation/module-role.js";
import { compileWorkflow, composeWorkflowModule, defineWorkflow } from "../../../../src/workflow-kit/workflow-definition.js";

const world = createDelegationExecutionWorld(childSettledReviewModules);
const fixture = world.fixture;
afterEach(world.cleanup);

it("authenticates a retained all-settled scope before and after its failed member is replaced", async () => {
  const f = await fixture(plan1TransientFailureStores(() => {}), "fail", childSettledReviewModules);
  await f.execution.execute(f.run, world.SIGNAL);
  await f.execution.step(f.run, world.SIGNAL);
  const parent = f.database.authority.runs.get(f.run.envelope.runId); assert.ok(parent?.lifecycle.state === "parked-gate");
  const refresh = authorizeWorkflowDelegationRefresh(childSettledReviewModules.root.descriptor,parent); assert.ok(refresh);
  assert.equal(assertWorkflowDelegationRefreshAuthorization(refresh,parent),childSettledReviewModules.root.descriptor);
  const failed = f.database.authority.runs.listChildren(parent.envelope.runId)[0];
  assert.ok(failed?.lifecycle.state === "terminal" && failed.lifecycle.outcome === "failed");
  const retained = readDelegationEvidence(f.database.authority,parent.envelope.runId,"members");
  const citation = delegationDependencyRecord(retained);
  const readRetainedScope = () => {
    const owner = f.database.authority.runs.get(parent.envelope.runId); assert.ok(owner);
    return readDelegationScopeEvidence(f.database.authority,owner,[{ kind: "delegation", nodeId: retained.nodeId, receipt: citation }]);
  };
  const originalScope = readRetainedScope();
  assert.equal(f.execution.kernel.execute({ commandId: randomUUID(), family: "run", type: "retry", source: "dashboard", requestedBy: "local-operator",
    requestedAt: f.clock.now().toISOString(), target: { runId: failed.envelope.runId, expectedVersion: failed.version } }).state, "applied");
  const waiting = f.database.authority.runs.get(parent.envelope.runId); assert.equal(waiting?.delegationRefresh?.phase,"waiting");
  assert.deepEqual(waiting?.envelope,parent.envelope);
  assert.deepEqual(readRetainedScope(), originalScope);
  assert.equal((await f.execution.step(f.run, world.SIGNAL)).outcome.state, "done");
  assert.equal(f.database.authority.runs.get(parent.envelope.runId)?.delegationRefresh?.phase,"settled");
  assert.deepEqual(readRetainedScope(), originalScope);
  assert.notEqual(readDelegationEvidence(f.database.authority,parent.envelope.runId,retained.nodeId).children[0]?.run.envelope.runId, citation.members[0]?.runId);
  const foreign = DelegationTerminalDependencySchema.parse({ ...citation, members: citation.members.map(member => ({ ...member, runId: randomUUID() })) });
  assert.throws(() => readDelegationScopeEvidence(f.database.authority,parent,[{ kind: "delegation", nodeId: retained.nodeId, receipt: foreign }]), /delegation-cited-member-unavailable/);
  assert.equal((await f.execution.step(f.run, world.SIGNAL)).outcome.state,"parked-gate");
  assert.deepEqual(f.database.authority.runs.get(parent.envelope.runId)?.envelope,parent.envelope);
});

function waitDisplays(f: Awaited<ReturnType<typeof fixture>>, logs: ReturnType<typeof bindFixtureLogFiles>) {
  const descriptors = { resolve: (id: string) => f.modules.find(module => module.descriptor.id === id)?.descriptor };
  const reader = { read: f.execution.lifecycle.read.bind(f.execution.lifecycle), list: f.execution.lifecycle.list.bind(f.execution.lifecycle),
    withRunTreeSnapshot: f.execution.lifecycle.withRunTreeSnapshot.bind(f.execution.lifecycle),
    summaries: { ...composeQueueSummaries(f.database), activity() { throw new Error("unrequested activity"); } } };
  const timeline = { ...f.database.authority.timelineEvents, ...logs.reader };
  const createProjection = () => createOperatorProjection({ database: f.database, reader, descriptors, timeline,
    stateRoot: f.stateRoot, clock: f.clock, appVersion: "0.1.0", descriptorSetHash: f.run.envelope.contractFingerprint,
    ledger: { foldActivityRange: () => { throw new Error("unrequested activity"); } } });
  const projection = createProjection();
  projection.rebuildFromTimeline();
  projection.rebuildFromAuthority();
  const deps = createOperatorRunDetail({ database: f.database, runReader: f.execution.lifecycle, projection, stateRoot: f.stateRoot, timeline,
    canonical: { database: f.database, reader: f.execution.lifecycle, descriptors } });
  const detailDeps = { ...deps, descriptors: { resolve(id: string) {
    const descriptor = descriptors.resolve(id);
    return descriptor === undefined ? undefined : { ...descriptor, gateNodes: gateNodeViewsOf(descriptor) };
  } } };
  const runDetail = (runId: string) => buildRunDetail(detailDeps, runId);
  const read = (owner: RunRecord) => {
    projection.ingestAuthority();
    projection.ingestFromTimeline();
    assert.equal(projection.logHealth().state, "live");
    return f.database.withAuthorityReadSnapshot(() => {
      const { runId, enqueuedAt } = owner.envelope;
      const wire = projection.buildDashboardDayWire(searchPartitionDay(new Date(enqueuedAt)));
      const row = wire.queueSurfaces.find(candidate => candidate.runId === runId);
      assert.ok(row);
      const detail = runDetail(runId);
      const canonicalDetail = buildRunDetail({ ...detailDeps, authority: { ...deps.authority,
        delegationWait: id => f.database.authority.dependencies.waitState(id),
      } }, runId);
      assert.equal(row.rowRevision, owner.version);
      assert.equal(row.attempt, owner.envelope.attempt);
      assert.equal(wire.attemptHistory?.find(attempt => attempt.runId === runId)?.startedAt, owner.envelope.enqueuedAt);
      assert.equal(detail.rowRevision, owner.version);
      assert.equal(detail.header.attempt, owner.envelope.attempt);
      const canonicalRow = projection.queueSurface(runId);
      assert.ok(canonicalRow);
      assert.deepEqual(row.actions, canonicalRow.actions);
      assert.deepEqual([detail.decision, detail.childRetry, detail.gate], [canonicalDetail.decision, canonicalDetail.childRetry, canonicalDetail.gate]);
      assert.deepEqual(f.database.authority.runs.get(runId), owner);
      return { wire, row, detail, canonicalRow };
    });
  };
  return { projection, createProjection, read, runDetail };
}

function currentRun(f: Awaited<ReturnType<typeof fixture>>, runId: string) {
  const owner = f.database.authority.runs.get(runId);
  assert.ok(owner);
  return owner;
}
const pipelineState = ({ pipeline }: Pick<QueueSurfaceWire, "pipeline">, id: string) => pipeline.find(step => step.id === id)?.state;
const timelineStep = ({ timeline }: ReturnType<typeof buildRunDetail>, key: string) => timeline.steps?.find(step => step.key === key);
const childWaits = ({ timeline }: ReturnType<typeof buildRunDetail>) => timeline.steps?.filter(step => step.childWait);
function observePublication(projection: ReturnType<typeof waitDisplays>["projection"], day: string) {
  projection.rebuildFromAuthority();
  projection.recordPublishedDay(day, projection.buildDashboardDayWire(day).queueSurfaces);
  const changes: RunQueueProjectionChange[] = [];
  const unsubscribe = projection.onChange(change => changes.push(change));
  return () => {
    try {
      projection.ingestAuthority();
      assert.equal(projection.health().state, "live");
      return { changes, snapshot: () => projection.buildDashboardDayWire(day) };
    } finally {
      unsubscribe();
    }
  };
}

function publishedRow({ changes, snapshot }: ReturnType<ReturnType<typeof observePublication>>, day: string, runId: string) {
  if (changes.some(change => change.kind === "snapshot")) return snapshot().queueSurfaces.find(row => row.runId === runId);
  for (const change of changes) {
    if (change.kind === "patch" && change.day === day && change.patch.operation === "replace-queue-surface"
      && change.patch.target.runId === runId) return change.patch.replacement;
  }
  assert.fail("Expected a Queue publication for the related row");
}

function approveReview(f: Awaited<ReturnType<typeof fixture>>, parked: RunRecord) {
  assert.ok(parked.lifecycle.state === "parked-gate");
  const descriptor = f.modules.find(module => module.descriptor.id === parked.envelope.workflow)?.descriptor;
  assert.ok(descriptor);
  const gate = descriptorRuntimeNodes(descriptor).find(node => node.id === "review");
  assert.ok(gate?.kind === "gate");
  const approval = f.execution.kernel.execute({ commandId: randomUUID(), family: "gate", type: "resolve-gate", source: "dashboard", requestedBy: "local-operator",
    requestedAt: f.clock.now().toISOString(), target: { runId: parked.envelope.runId, expectedVersion: parked.version, gateId: parked.lifecycle.gateId },
    payload: { result: { schemaHash: deriveSchemaHash(gate.result, "output"), value: { approved: true } } } });
  assert.equal(approval.state, "applied", JSON.stringify(approval));
}

function answerReview(f: Awaited<ReturnType<typeof fixture>>, views: ReturnType<typeof waitDisplays>, parked: RunRecord) {
  const beforeAnswer = views.read(parked);
  assert.equal(beforeAnswer.row.childrenReady, undefined);
  assert.equal(beforeAnswer.detail.header.status, "awaiting-approval");
  assert.equal(timelineStep(beforeAnswer.detail, "review")?.state, "blocked");
  const readPublication = observePublication(views.createProjection(), beforeAnswer.wire.day);
  approveReview(f, parked);
  const publication = readPublication();
  const resumed = currentRun(f, parked.envelope.runId);
  const { wire, row, detail, canonicalRow } = views.read(resumed);
  assert.equal(row.status, "queued");
  assert.equal(row.childrenReady, undefined);
  assert.equal(detail.header.status, "queued");
  assert.deepEqual(detail.outcome, { state: "absent", reason: "run is queued" });
  assert.deepEqual(row.liveMessage, { state: "absent", reason: "run is queued; no producer authors a live progress sentence on this wire" });
  assert.equal(canonicalRow.status, "running");
  assert.equal(pipelineState(row, "review"), "done");
  assert.ok(row.pipeline.every(step => step.state !== "active"));
  assert.equal(timelineStep(detail, "review")?.state, "done");
  return { beforeAnswer, publication, resumed, wire, row, detail };
}

it("clears the consumed refresh wait in Queue and Run Detail after the operator answers", async () => {
  const f = await fixture(plan1TransientFailureStores(() => {}), "fail", childSettledReviewModules);
  using logs = bindFixtureLogFiles(f.database, f.profile, true);
  await f.execution.execute(f.run, world.SIGNAL);
  await f.execution.step(f.run, world.SIGNAL);
  const { runId } = f.run.envelope;
  const read = () => currentRun(f, runId);
  const failed = f.database.authority.runs.listChildren(runId)[0];
  assert.ok(failed?.lifecycle.state === "terminal" && failed.lifecycle.outcome === "failed");
  assert.equal(f.execution.kernel.execute({ commandId: randomUUID(), family: "run", type: "retry", source: "dashboard",
    requestedBy: "local-operator", requestedAt: f.clock.now().toISOString(), target: { runId: failed.envelope.runId, expectedVersion: failed.version } }).state, "applied");
  const views = waitDisplays(f, logs);
  const waiting = views.read(read());
  assert.equal(pipelineState(waiting.row, "members"), "active");
  assert.equal(waiting.row.childrenReady, undefined);
  assert.equal(waiting.detail.header.status, "running");
  const readReady = observePublication(views.createProjection(), waiting.wire.day);
  assert.equal(timelineStep(waiting.detail, "members")?.childWait, true);
  assert.equal((await f.execution.step(f.run, world.SIGNAL)).outcome.state, "done");
  const ready = read();
  assert.equal(ready.delegationRefresh?.phase, "settled");
  const preclaim = views.read(ready);
  assert.equal(preclaim.row.status, "running");
  assert.equal(preclaim.row.childrenReady, true);
  assert.equal(preclaim.canonicalRow.childrenReady, undefined);
  assert.equal(publishedRow(readReady(), waiting.wire.day, runId)?.childrenReady, true);
  assert.equal(preclaim.detail.header.status, "running");
  assert.equal(preclaim.detail.header.claimed, undefined);
  assert.deepEqual(childWaits(preclaim.detail), []);
  f.clock.advanceWall(1_000);
  assert.equal((await f.execution.step(f.run, world.SIGNAL)).outcome.state, "parked-gate");
  const parked = read();
  assert.ok(parked.claimGeneration > ready.claimGeneration);
  const { beforeAnswer, publication, resumed, wire, row, detail } = answerReview(f, views, parked);
  assert.equal(beforeAnswer.detail.gate.state, "open");
  assert.deepEqual(resumed.envelope, { ...ready.envelope, startAt: "review" });
  assert.deepEqual(resumed.delegationRefresh, ready.delegationRefresh);
  assert.deepEqual(f.database.authority.dependencies.waitState(runId), { nodeId: "members", state: "running" });
  assert.deepEqual(row.endedAt, { state: "absent", reason: "run is queued and has not ended" });
  assert.deepEqual(row.gateOpenedAt, { state: "absent", reason: "run is queued and is not waiting on a gate" });
  assert.equal(detail.header.claimed, undefined);
  const link = publishedRow(publication, wire.day, failed.envelope.runId)?.parent;
  assert.ok(link);
  assert.equal(link.runId, runId);
  assert.equal(link.partitionDay, wire.day);
  assert.equal(link.status, row.status);
  assert.equal(views.runDetail(link.runId).header.status, "queued");
  assert.equal(views.projection.queueSurface(failed.envelope.runId)?.parent?.status, "running");
  assert.ok(detail.timeline.steps?.every(step => step.state !== "active" && step.childWait === undefined));
});

function continuationReviewFixture() {
  const group = { version: 1, label: "Synthetic continuation review", icon: "Search" as const, category: "operations" as const,
    input: Plan1Input, canonicalInput: Plan1CanonicalInput, inputSubject: "eid" as const, surface: { shape: "single" as const },
    enqueue: "reject-active" as const, actions: STANDARD_WORKFLOW_ACTIONS, surfaces: {}, details: [],
    identity: { matchKey: (input: z.output<typeof Plan1Input>) => input.emplId }, presentation: { title: () => "Synthetic continuation review" },
    scenarios: ["fixture-plan1/happy"] as const, role: defineWorkflowRole({ kind: "standalone" }) };
  const policy = { onChildFailed: "fail-parent", cascadeCancel: "cascade", afterChildRetry: "resume-parent", visibility: "inline" } as const;
  const leaf = { id: plan1Leaf.descriptor.id, input: Plan1Input, result: Plan1Output };
  const middle = compileWorkflow(defineWorkflow({ ...group, id: "fixture-continuation-review-middle", code: "frm",
    steps: ({ delegate, gate, result, task }) => {
      const child = delegate({ id: "child", target: leaf, edgeId: "child", cardinality: "one", await: "terminal", join: "one",
        policy: { ...policy, afterChildRetry: "manual-parent-resume" } }, [],
      { bind: ({ input }) => input, deriveChildItemId: (_input, identity) => identity.canonicalItemId });
      const reviewData = task({ id: "review-data", contract: plan1Contract, replay: "checkpoint" }, [child],
        ({ input, outputs }) => ({ ...input, mode: "ok" as const, text: outputs.child.state }));
      const review = gate({ id: "review", label: "Review", result: z.strictObject({ approved: z.boolean() }) }, [reviewData]);
      const next = delegate({ id: "next", target: leaf, edgeId: "next", cardinality: "one", await: "terminal", join: "one", policy }, [review],
        { bind: ({ input }) => ({ ...input, emplId: EidSchema.parse("10800002") }), deriveChildItemId: (_input, identity) => identity.canonicalItemId });
      return { steps: [[{ key: "child", label: "Child" }, [child]], [{ key: "review-data", label: "Review data" }, [reviewData]],
        [{ key: "review", label: "Review" }, [review]], [{ key: "next", label: "Next" }, [next]]], result: result(Plan1Input, [next], ({ input }) => input) };
    } }));
  const root = compileWorkflow(defineWorkflow({ ...group, id: "fixture-continuation-review-root", code: "frr",
    steps: ({ delegate, result }) => {
      const child = delegate({ id: "child", target: { id: middle.descriptor.id, input: Plan1Input, result: Plan1Input },
        edgeId: "child", cardinality: "one", await: "terminal", join: "one", policy: { ...policy, visibility: "linked" } }, [],
      { bind: ({ input }) => input, deriveChildItemId: (_input, identity) => identity.canonicalItemId });
      return { steps: [[{ key: "child", label: "Child" }, [child]]], result: result(Plan1Input, [], ({ input }) => input) };
    } }));
  return { root, modules: [composeWorkflowModule(plan1Leaf, plan1Stores.stores), composeWorkflowModule(middle, plan1Stores.stores),
    composeWorkflowModule(root, plan1Stores.stores)] };
}

it("clears a consumed continuation wait and shows the next authenticated release", async () => {
  const f = await fixture(plan1TransientFailureStores(() => {}), "fail", continuationReviewFixture());
  using logs = bindFixtureLogFiles(f.database, f.profile, true);
  assert.equal((await f.execution.execute(f.run, world.SIGNAL)).outcomes.at(-1)?.state, "failed");
  assert.equal((await f.execution.step(f.run, world.SIGNAL)).outcome.state, "failed");
  const original = f.database.authority.runs.listChildren(f.run.envelope.runId)[0];
  assert.ok(original?.lifecycle.state === "terminal" && original.lifecycle.outcome === "failed");
  const command = (type: "retry" | "resume", run: RunRecord) => f.execution.kernel.execute({
    commandId: randomUUID(), family: "run", type, source: "dashboard", requestedBy: "local-operator",
    requestedAt: f.clock.now().toISOString(), target: { runId: run.envelope.runId, expectedVersion: run.version },
  });
  assert.equal(command("retry", original).state, "applied");
  const continuing = f.database.authority.runs.listChildren(f.run.envelope.runId).find(run => run.envelope.retryOf === original.envelope.runId);
  assert.ok(continuing?.envelope.continuation);
  const { runId } = continuing.envelope;
  const read = () => currentRun(f, runId);
  assert.equal((await f.execution.step(f.run, world.SIGNAL)).outcome.state, "done");
  const paused = read();
  const views = waitDisplays(f, logs);
  const blocked = views.read(paused);
  assert.equal(blocked.row.status, "blocked");
  assert.equal(blocked.row.childrenReady, undefined);
  assert.equal(blocked.row.pauseControl?.state, "paused");
  assert.equal(blocked.detail.header.status, "blocked");
  assert.equal(command("resume", paused).state, "applied");
  const ready = read();
  assert.equal(ready.claimGeneration, 0);
  const preclaim = views.read(ready);
  assert.equal(preclaim.row.status, "running");
  assert.equal(preclaim.row.childrenReady, true);
  assert.equal(preclaim.detail.header.status, "running");
  const nextClaim = await f.execution.step(f.run, world.SIGNAL);
  assert.equal(nextClaim.run.envelope.runId, runId);
  assert.equal(nextClaim.outcome.state, "parked-gate");
  const parked = read();
  const { publication, resumed, wire, row } = answerReview(f, views, parked);
  assert.deepEqual(resumed.envelope, { ...ready.envelope, startAt: "next" });
  assert.equal(resumed.delegationRefresh, undefined);
  assert.deepEqual(f.database.authority.dependencies.waitState(runId), { nodeId: "child", state: "running" });
  const rootId = f.run.envelope.runId;
  const link = publishedRow(publication, wire.day, rootId)?.linkedRuns.find(child => child.runId === runId);
  assert.ok(link);
  assert.equal(link.partitionDay, wire.day);
  assert.equal(link.status, row.status);
  assert.equal(views.runDetail(link.runId).header.status, "queued");
  assert.equal(views.projection.queueSurface(rootId)?.linkedRuns.find(child => child.runId === runId)?.status, "running");
  const next = await f.execution.step(f.run, world.SIGNAL);
  assert.equal(next.run.envelope.runId, runId);
  assert.equal(next.outcome.state, "yielded-delegation");
  const waiting = read();
  const joining = views.read(waiting);
  assert.equal(joining.row.status, "running");
  assert.equal(joining.row.childrenReady, undefined);
  assert.equal(pipelineState(joining.row, "next"), "active");
  assert.equal(joining.detail.header.status, "running");
  assert.equal(f.database.authority.dependencies.readiness(runId, "join").state, "waiting");
  assert.equal(timelineStep(joining.detail, "next")?.childWait, true);
  const completed = await f.execution.step(f.run, world.SIGNAL);
  assert.equal(completed.run.envelope.parent?.runId, runId);
  assert.equal(completed.run.envelope.parent?.edgeId, "next");
  assert.equal(completed.outcome.state, "done");
  const readyAgain = read();
  assert.equal(readyAgain.lifecycle.state, "queued");
  assert.equal(readyAgain.claimGeneration, waiting.claimGeneration);
  assert.deepEqual(f.database.authority.dependencies.waitState(runId), { nodeId: "next", state: "running" });
  assert.deepEqual(f.database.authority.dependencies.readiness(runId, "join"), { state: "ready" });
  const released = views.read(readyAgain);
  assert.equal(released.wire.queueSurfaces.find(candidate => candidate.runId === rootId)?.linkedRuns
    .find(child => child.runId === runId)?.status, "running");
  assert.equal(released.row.status, "running");
  assert.equal(released.row.childrenReady, true);
  assert.equal(pipelineState(released.row, "next"), "active");
  assert.equal(released.detail.header.status, "running");
  assert.deepEqual(childWaits(released.detail), []);
});

it("refreshes a completed read-only joined parent on the same row and retains its original terminal result", async () => {
  const f = await fixture(plan1TransientFailureStores(() => {}),"fail",childSettledObservationModules);
  await f.execution.execute(f.run,world.SIGNAL);
  await f.execution.step(f.run,world.SIGNAL);
  await f.execution.step(f.run,world.SIGNAL);
  const parent = f.database.authority.runs.get(f.run.envelope.runId); assert.ok(parent?.completion?.kind === "done");
  const original = f.database.authority.runResults.get(parent.envelope.runId); assert.ok(original);
  const failed = f.database.authority.runs.listChildren(parent.envelope.runId)[0]; assert.ok(failed?.lifecycle.state === "terminal" && failed.lifecycle.outcome === "failed");
  const command = { commandId: randomUUID(), family: "run" as const, type: "retry" as const, source: "dashboard" as const,
    requestedBy: "local-operator" as const, requestedAt: f.clock.now().toISOString(), target: { runId: failed.envelope.runId, expectedVersion: failed.version } };
  const first = f.execution.kernel.execute(command); assert.equal(first.state,"applied");
  const assertRetryReplay = () => {
    const waiting = f.database.authority.runs.get(parent.envelope.runId); assert.equal(waiting?.delegationRefresh?.phase,"waiting");
    assert.deepEqual(waiting?.envelope,parent.envelope);
    assert.equal(f.database.authority.runResults.get(parent.envelope.runId),undefined);
    assert.deepEqual(f.database.authority.runResults.getInitialSettlement(parent.envelope.runId)?.result,original);
    const audit = f.database.authority.commandAudits.findByCommand(command.commandId); assert.ok(audit);
    assert.ok(audit.versionChanges.some(change => change.target.family === "run" && change.target.runId === parent.envelope.runId && Number(change.before) === Number(parent.version) && change.after === waiting?.version));
    const replay = f.execution.kernel.execute(command); assert.deepEqual(replay,{ ...first, state: "already-applied" });
    assert.equal(f.database.authority.runs.get(parent.envelope.runId)?.version,waiting?.version);
  };
  assertRetryReplay();
  assert.equal((await f.execution.step(f.run,world.SIGNAL)).outcome.state,"done");
  const ready = f.database.authority.runs.get(parent.envelope.runId); assert.equal(ready?.delegationRefresh?.phase,"settled");
  f.database.authority.dependencies.reconcile(parent.envelope.runId,f.clock.now().toISOString());
  assert.equal(f.database.authority.runs.get(parent.envelope.runId)?.version,ready?.version);
  assert.equal((await f.execution.step(f.run,world.SIGNAL)).outcome.state,"done");
  const refreshed = f.database.authority.runs.get(parent.envelope.runId); assert.ok(refreshed?.completion?.kind === "done");
  assert.deepEqual(refreshed.envelope,parent.envelope);
  assert.deepEqual(f.database.authority.runResults.getInitialSettlement(parent.envelope.runId)?.result,original);
  assert.ok(refreshed.completion.expectedVersion > parent.completion.expectedVersion);
  assert.deepEqual(f.database.authority.runResults.getSettlement(parent.envelope.runId,refreshed.completion.expectedVersion + 1)?.result, f.database.authority.runResults.get(parent.envelope.runId));
});

it("releases a refreshed parent only after every accepted child retry settles", async () => {
  let fail = true;
  const f = await fixture(plan1ControlledFailureStores(() => fail),"fail",childSettledObservationModules);
  await f.execution.execute(f.run,world.SIGNAL);
  await f.execution.step(f.run,world.SIGNAL);
  await f.execution.step(f.run,world.SIGNAL);
  const parent = f.database.authority.runs.get(f.run.envelope.runId); assert.ok(parent?.completion?.kind === "done");
  const failed = f.database.authority.runs.listChildren(parent.envelope.runId);
  assert.equal(failed.length,2);
  assert.ok(failed.every(child => child.lifecycle.state === "terminal" && child.lifecycle.outcome === "failed"));
  fail = false;
  for (const child of failed) assert.equal(f.execution.kernel.execute({ commandId: randomUUID(), family: "run", type: "retry", source: "dashboard",
    requestedBy: "local-operator", requestedAt: f.clock.now().toISOString(), target: { runId: child.envelope.runId, expectedVersion: child.version } }).state,"applied");
  const waiting = f.database.authority.runs.get(parent.envelope.runId); assert.equal(waiting?.delegationRefresh?.retryCommandIds.length,2);
  assert.equal(waiting?.delegationRefresh?.phase,"waiting");
  assert.equal((await f.execution.step(f.run,world.SIGNAL)).outcome.state,"done");
  assert.equal(f.database.authority.runs.get(parent.envelope.runId)?.version,waiting?.version);
  assert.equal(f.database.authority.runs.get(parent.envelope.runId)?.delegationRefresh?.phase,"waiting");
  assert.equal((await f.execution.step(f.run,world.SIGNAL)).outcome.state,"done");
  const assertSettledParent = () => {
    const ready = f.database.authority.runs.get(parent.envelope.runId); assert.equal(ready?.delegationRefresh?.phase,"settled");
    assert.equal(ready?.version,(waiting?.version ?? 0)+1);
    assert.deepEqual(ready?.envelope,parent.envelope);
  };
  assertSettledParent();
  assert.equal((await f.execution.step(f.run,world.SIGNAL)).outcome.state,"done");
});

it("revises lookup membership after a page retry and reuses only the unchanged record's fresh read", async () => {
  let fail = true;
  const f = await fixture(plan1ControlledFailureStores(input => fail && input.mode === "fail"),"fail",childRevisedMembershipModules);
  await f.execution.execute(f.run,world.SIGNAL);
  await f.execution.execute(f.run,world.SIGNAL);
  const parent = f.database.authority.runs.get(f.run.envelope.runId); assert.ok(parent?.completion?.kind === "done");
  const original = readDelegationEvidence(f.database.authority,parent.envelope.runId,"lookups");
  assert.equal(original.children.length,1);
  const originalManifest = canonicalJsonStringify(original.manifest);
  const preserved = original.children[0]; assert.ok(preserved);
  const failed = f.database.authority.runs.listChildren(parent.envelope.runId).find(child => child.envelope.parent?.edgeId === "pages"
    && child.lifecycle.state === "terminal" && child.lifecycle.outcome === "failed"); assert.ok(failed);
  fail = false;
  assert.equal(f.execution.kernel.execute({ commandId: randomUUID(), family: "run", type: "retry", source: "dashboard", requestedBy: "local-operator",
    requestedAt: f.clock.now().toISOString(), target: { runId: failed.envelope.runId, expectedVersion: failed.version } }).state,"applied");
  await f.execution.execute(f.run,world.SIGNAL);
  const done = f.database.authority.runs.get(parent.envelope.runId); assert.ok(done?.completion?.kind === "done");
  const revised = readDelegationEvidence(f.database.authority,parent.envelope.runId,"lookups");
  assert.equal(revised.children.length,2);
  assert.notEqual(revised.manifest.manifestId,original.manifest.manifestId);
  assert.equal(revised.manifest.revision?.previousManifestId,original.manifest.manifestId);
  assert.equal(revised.manifest.children[0]?.reuse?.runId,preserved.run.envelope.runId);
  assert.deepEqual(revised.children[0],preserved);
  assert.equal(f.database.authority.runs.listChildren(parent.envelope.runId).filter(child => child.envelope.parent?.edgeId === "lookups").length,2);
  assert.equal(canonicalJsonStringify(f.database.authority.delegationManifests.get(original.manifest.manifestId)),originalManifest);
  assert.equal(currentDelegationManifests(f.database.authority,parent.envelope.runId).length,2);
  assert.equal(f.database.authority.delegationManifests.listByParentRun(parent.envelope.runId).length,3);
  assert.deepEqual(done.envelope,parent.envelope);
  const generation = f.database.getMeta().authorityGeneration;
  const source = revised.manifest.children[0]?.reuse; assert.ok(source);
  for (const reuse of [{ ...source, dependencyId: randomUUID() },{ ...source, appliedVersion: source.appliedVersion + 1 }]) {
    const forged = DelegationManifestSchema.parse({ ...revised.manifest, children: revised.manifest.children.map((child,index) => index === 0 ? { ...child,reuse } : child) });
    assert.throws(() => f.database.authority.dependencies.authenticateGroup(forged),/delegation-reuse-binding-mismatch/);
  }
  const cyclic = DelegationManifestSchema.parse({ ...revised.manifest, revision: { ...revised.manifest.revision, previousManifestId: revised.manifest.manifestId } });
  assert.throws(() => f.database.authority.dependencies.authenticateGroup(cyclic),/delegation-scope-cycle/);
  assert.equal(f.database.getMeta().authorityGeneration,generation);
});

for (const scenario of ["blank","group","replace","empty"] as const) it(`authenticates ${scenario} record membership after a page retry`, async () => {
  let fail = true;
  const f = await fixture(plan1ControlledFailureStores(input => fail && input.mode === "fail"), "fail", childRevisedMembershipModules, { text: scenario });
  const logs = captureLogs(f.database);
  await f.execution.execute(f.run,world.SIGNAL);
  await f.execution.execute(f.run,world.SIGNAL);
  const parent = f.database.authority.runs.get(f.run.envelope.runId); assert.ok(parent?.completion?.kind === "done");
  const original = readDelegationEvidence(f.database.authority,parent.envelope.runId,"lookups");
  const previous = original.children[0]; assert.ok(previous);
  const failed = f.database.authority.runs.listChildren(parent.envelope.runId).find(child => child.envelope.parent?.edgeId === "pages"
    && child.lifecycle.state === "terminal" && child.lifecycle.outcome === "failed"); assert.ok(failed);
  fail = false;
  assert.equal(f.execution.kernel.execute({ commandId: randomUUID(), family: "run", type: "retry", source: "dashboard", requestedBy: "local-operator",
    requestedAt: f.clock.now().toISOString(), target: { runId: failed.envelope.runId, expectedVersion: failed.version } }).state,"applied");
  await f.execution.execute(f.run,world.SIGNAL);
  assert.equal(f.database.authority.runs.get(parent.envelope.runId)?.lifecycle.state,"terminal");
  const revised = readDelegationEvidence(f.database.authority,parent.envelope.runId,"lookups");
  assert.equal(revised.children.length,scenario === "empty" ? 0 : 1);
  assert.notEqual(revised.invocationCommandId,original.invocationCommandId);
  assert.equal(revised.manifest.revision?.previousManifestId,original.manifest.manifestId);
  const joinEnds = logs.timeline().flatMap(({ scope, payload }) =>
    scope.kind === "run" && scope.runId === parent.envelope.runId && payload.kind === "span" && payload.event.t === "span.ended" && payload.event.kind === "task" && payload.event.spanPath.startsWith(`${parent.envelope.traceId}/lookups#`) ? [payload.event] : []);
  assert.deepEqual(joinEnds.map(end => end.outcome),["done",scenario === "empty" ? "skipped" : "done"],"each lookups manifest records its own settlement once");
  assert.equal(joinEnds[0]?.ts,joinEnds[1]?.ts,"the refreshed manifest settles at the same instant as the earlier one");
  assert.deepEqual(joinEnds.map(end => end.spanPath.slice(end.spanPath.lastIndexOf("#join-") + "#join-".length)),[original.manifest.manifestId,revised.manifest.manifestId]);
  const assertRevisedMembership = () => {
    if (scenario === "blank") {
      assert.equal(revised.manifest.manifestFingerprint,original.manifest.manifestFingerprint);
      assert.deepEqual(revised.children[0],previous);
      assert.equal(revised.manifest.children[0]?.reuse?.runId,previous.run.envelope.runId);
    } else if (scenario === "empty") {
      assert.equal(f.database.authority.runs.listChildren(parent.envelope.runId).filter(child => child.envelope.parent?.edgeId === "lookups").length,1);
      assert.equal(currentDelegationManifests(f.database.authority,parent.envelope.runId).find(manifest => manifest.edgeId === "lookups")?.children.length,0);
    } else {
      assert.notEqual(revised.children[0]?.run.envelope.runId,previous.run.envelope.runId);
      assert.equal(revised.manifest.children[0]?.reuse,undefined);
      const replacement = revised.children[0]; assert.ok(replacement);
      assert.equal(Plan1Output.parse(replacement.result.result.value).providerState,"lookup");
      assert.ok(replacement.result.dependencies.some(dependency => dependency.state === "resolved"));
      assert.ok(replacement.result.dependencies.every(dependency => dependency.state !== "resolved" || dependency.checkpoint.runId === replacement.run.envelope.runId));
      if (scenario === "group") assert.deepEqual(revised.children[0]?.run.input,previous.run.input);
      else assert.equal(Plan1Input.parse(revised.children[0]?.run.input.parsed.value).emplId,"10800002");
    }
  };
  assertRevisedMembership();
  assert.deepEqual(f.database.authority.delegationManifests.get(original.manifest.manifestId),original.manifest);
});

it("admits a new read when unchanged lookup input and records have expired observations", async () => {
  let fail = true;
  const f = await fixture(plan1ExpiringFailureStores(input => fail && input.mode === "fail"),"fail",childRevisedExpiringModules);
  await f.execution.execute(f.run,world.SIGNAL);
  await f.execution.execute(f.run,world.SIGNAL);
  const parent = f.database.authority.runs.get(f.run.envelope.runId); assert.ok(parent?.completion?.kind === "done",JSON.stringify(f.database.authority.runs.listChildren(f.run.envelope.runId).map(run => ({ edge: run.envelope.parent?.edgeId, state: run.lifecycle.state,
    failure: run.lifecycle.state === "terminal" && run.lifecycle.failureId !== undefined ? f.database.authority.failures.get(run.lifecycle.failureId)?.summary : undefined }))));
  const original = readDelegationEvidence(f.database.authority,parent.envelope.runId,"lookups");
  const previous = original.children[0]; assert.ok(previous);
  const failed = f.database.authority.runs.listChildren(parent.envelope.runId).find(child => child.envelope.parent?.edgeId === "pages"
    && child.lifecycle.state === "terminal" && child.lifecycle.outcome === "failed"); assert.ok(failed);
  fail = false;
  assert.equal(f.execution.kernel.execute({ commandId: randomUUID(), family: "run", type: "retry", source: "dashboard", requestedBy: "local-operator",
    requestedAt: f.clock.now().toISOString(), target: { runId: failed.envelope.runId, expectedVersion: failed.version } }).state,"applied");
  assert.equal((await f.execution.step(f.run,world.SIGNAL)).outcome.state,"done");
  f.clock.advanceWall(2000);
  await f.execution.execute(f.run,world.SIGNAL);
  const revised = readDelegationEvidence(f.database.authority,parent.envelope.runId,"lookups");
  assert.equal(revised.children.length,2);
  assert.notEqual(revised.children[0]?.run.envelope.runId,previous.run.envelope.runId);
  assert.deepEqual(revised.children[0]?.run.input,previous.run.input);
  assert.equal(revised.manifest.children[0]?.reuse,undefined);
  const replacement = revised.children[0]; assert.ok(replacement);
  const own = f.database.authority.runCheckpoints.listByItem(replacement.run.envelope.workflow,replacement.run.envelope.itemId)
    .filter(checkpoint => checkpoint.runId === replacement.run.envelope.runId);
  assert.ok(own.length > 0,"a new read must execute its own tasks");
  const observations = replacement.result.dependencies.flatMap(dependency => {
    if (dependency.state !== "resolved") return [];
    assert.equal(dependency.checkpoint.runId,replacement.run.envelope.runId);
    const reference = dependency.checkpoint;
    const checkpoint = f.database.authority.runCheckpoints.get({ workflowId: reference.workflowId,itemId: reference.itemId,
      nodeId: dependency.nodeId,attempt: reference.attempt,claimGeneration: reference.claimGeneration });
    assert.ok(checkpoint);
    return checkpoint.provenance.map(fact => f.clock.nowMs() - Date.parse(fact.source === "derived" ? fact.originalObservedAt : fact.observedAt));
  });
  assert.ok(observations.length > 0 && observations.every(age => age >= 0 && age <= 1000));
  assert.equal(Plan1Output.parse(replacement.result.result.value).providerState,"lookup");
  assert.equal(f.database.authority.runs.listChildren(parent.envelope.runId).filter(child => child.envelope.parent?.edgeId === "lookups").length,3);
  assert.deepEqual(f.database.authority.delegationManifests.get(original.manifest.manifestId),original.manifest);
});

it("retains both revised memberships through a failed retry followed by a successful retry", async () => {
  let fail = true;
  const f = await fixture(plan1ControlledFailureStores(input => fail && input.mode === "fail"),"fail",childRevisedMembershipModules);
  await f.execution.execute(f.run,world.SIGNAL);
  await f.execution.execute(f.run,world.SIGNAL);
  const parent = f.database.authority.runs.get(f.run.envelope.runId); assert.ok(parent?.completion?.kind === "done");
  const initial = readDelegationEvidence(f.database.authority,parent.envelope.runId,"lookups");
  const revisions = [initial.manifest];
  for (const success of [false,true]) {
    const failed: RunRecord | undefined = readDelegationEvidence(f.database.authority,parent.envelope.runId,"pages").children.map(child => RunRecordSchema.parse(child.run)).find(run => run.lifecycle.state === "terminal" && run.lifecycle.outcome === "failed"); assert.ok(failed);
    fail = !success;
    assert.equal(f.execution.kernel.execute({ commandId: randomUUID(), family: "run", type: "retry", source: "dashboard", requestedBy: "local-operator",
      requestedAt: f.clock.now().toISOString(), target: { runId: failed.envelope.runId, expectedVersion: failed.version } }).state,"applied");
    await f.execution.execute(f.run,world.SIGNAL);
    await f.execution.execute(f.run,world.SIGNAL);
    const owner = f.database.authority.runs.get(parent.envelope.runId); assert.ok(owner?.completion?.kind === "done");
    const current = readDelegationEvidence(f.database.authority,parent.envelope.runId,"lookups");
    assert.equal(current.children.length,success ? 2 : 1);
    assert.equal(current.manifest.revision?.previousManifestId,revisions.at(-1)?.manifestId);
    assert.equal(current.children[0]?.run.envelope.runId,initial.children[0]?.run.envelope.runId);
    revisions.push(current.manifest);
    for (const retained of revisions) assert.deepEqual(f.database.authority.delegationManifests.get(retained.manifestId),retained);
    assert.deepEqual(owner.envelope,parent.envelope);
  }
  assert.equal(new Set(revisions.map(manifest => manifest.manifestId)).size,3);
  assert.equal(currentDelegationManifests(f.database.authority,parent.envelope.runId).length,2);
});

it("accepts a new retry cohort while the previously awakened parent is still queued", async () => {
  let fail = true;
  const f = await fixture(plan1ControlledFailureStores(() => fail),"fail",childSettledObservationModules);
  await f.execution.execute(f.run,world.SIGNAL);
  await f.execution.step(f.run,world.SIGNAL);
  await f.execution.step(f.run,world.SIGNAL);
  const parent = f.database.authority.runs.get(f.run.envelope.runId); assert.ok(parent?.completion?.kind === "done");
  const children = f.database.authority.runs.listChildren(parent.envelope.runId); assert.equal(children.length,2);
  for (const [index,child] of children.entries()) {
    fail = index === 0;
    assert.equal(f.execution.kernel.execute({ commandId: randomUUID(), family: "run", type: "retry", source: "dashboard", requestedBy: "local-operator",
      requestedAt: f.clock.now().toISOString(), target: { runId: child.envelope.runId, expectedVersion: child.version } }).state,"applied");
    const waiting = f.database.authority.runs.get(parent.envelope.runId); assert.equal(waiting?.delegationRefresh?.phase,"waiting");
    assert.equal((await f.execution.step(f.run,world.SIGNAL)).outcome.state,index === 0 ? "failed" : "done");
    const ready = f.database.authority.runs.get(parent.envelope.runId); assert.ok(ready?.lifecycle.state === "queued");
    assert.equal(ready.delegationRefresh?.phase,"settled");
    assert.equal(f.database.authority.runResults.getSettlement(parent.envelope.runId,ready.version),undefined);
  }
  assert.equal((await f.execution.step(f.run,world.SIGNAL)).outcome.state,"done");
  const done = f.database.authority.runs.get(parent.envelope.runId); assert.ok(done?.completion?.kind === "done");
  assert.deepEqual(done.envelope,parent.envelope);
});

it("refuses child retry after the read-only owner's review gate is approved", async () => {
  const f = await fixture(plan1ControlledFailureStores(input => input.mode === "fail"),"fail",childSettledReviewModules);
  await f.execution.execute(f.run,world.SIGNAL);
  await f.execution.step(f.run,world.SIGNAL);
  const parked = f.database.authority.runs.get(f.run.envelope.runId); assert.ok(parked?.lifecycle.state === "parked-gate");
  const gate = descriptorRuntimeNodes(childSettledReviewModules.root.descriptor).find(node => node.id === "review"); assert.ok(gate?.kind === "gate");
  const approval = f.execution.kernel.execute({ commandId: randomUUID(), family: "gate", type: "resolve-gate", source: "dashboard", requestedBy: "local-operator",
    requestedAt: f.clock.now().toISOString(), target: { runId: parked.envelope.runId, expectedVersion: parked.version, gateId: parked.lifecycle.gateId },
    payload: { result: { schemaHash: deriveSchemaHash(gate.result,"output"), value: { approved: true } } } });
  assert.equal(approval.state,"applied",JSON.stringify(approval));
  await f.execution.execute(f.run,world.SIGNAL);
  const owner = f.database.authority.runs.get(parked.envelope.runId); assert.ok(owner?.completion?.kind === "done");
  const children = f.database.authority.runs.listChildren(owner.envelope.runId), child = children[0]; assert.ok(child);
  const reply = f.execution.kernel.execute({ commandId: randomUUID(), family: "run", type: "retry", source: "dashboard", requestedBy: "local-operator",
    requestedAt: f.clock.now().toISOString(), target: { runId: child.envelope.runId, expectedVersion: child.version } });
  assert.equal(reply.state,"rejected");
  if (reply.state === "rejected") assert.equal(reply.code,"RUN_CONTINUATION_REFUSED");
  assert.deepEqual(f.database.authority.runs.get(owner.envelope.runId),owner);
  assert.deepEqual(f.database.authority.runs.listChildren(owner.envelope.runId),children);
});
