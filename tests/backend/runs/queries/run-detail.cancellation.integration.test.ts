import { bindFixtureLogFiles } from "../../../support/helpers/storage/captured-logs.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, it } from "vitest";
import { z } from "zod";
import { EidSchema } from "../../../../src/rules/identity/ids.js";
import { STANDARD_WORKFLOW_ACTIONS } from "../../../../src/models/workflow/presentation.js";
import { defineWorkflowRole } from "../../../../src/workflow-kit/validation/module-role.js";
import { compileWorkflow, composeWorkflowModule, defineWorkflow } from "../../../../src/workflow-kit/workflow-definition.js";
import { requireLifecycleApplied } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { testAdmittedWorker } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { descriptorSetHash } from "../../../../src/backend/app/registries/workflow-registry.js";
import { createOperatorProjection } from "../../../../src/backend/app/composition/dashboard/queue.js";
import { createOperatorRunDetail } from "../../../../src/backend/app/composition/dashboard/run-detail.js";
import { buildRunDetail, type RunDetailQueryDeps } from "../../../../src/backend/runs/queries/run-detail.js";
import { runDetailView } from "../../../../src/backend/runs/projections/read-model/run-detail-view.js";
import { runEvidence, startColdModel } from "../../../../src/backend/storage/sqlite/read-model/model-entities.js";
import { observeView, readsChanged } from "../../../../src/backend/storage/sqlite/read-model/recorded-reads.js";
import { renderRun } from "../../../../src/backend/storage/sqlite/read-model/run-views.js";
import { createTransactionHistory } from "../../../../src/backend/storage/sqlite/transaction-history.js";
import { ERROR_CATALOG } from "../../../../src/models/failures/error-catalog.js";
import {
  childExecutionModules, childExecutionRoot, childExecutionParallelModules, childExecutionParallelRoot,
  childSettledObservationModules, childSettledReviewModules, childWaitModules,
} from "../../../support/fixtures/child-execution-workflows.js";
import {
  Plan1CanonicalInput, Plan1Input, Plan1Output, plan1ControlledFailureStores, plan1Leaf, plan1Stores, plan1TransientFailureStores,
} from "../../../support/fixtures/plan1-operation-workflows.js";
import { createDelegationExecutionWorld } from "../../../support/helpers/backend/delegation-execution-world.js";

const world = createDelegationExecutionWorld({ root: plan1Leaf, modules: childExecutionModules });
afterEach(world.cleanup);
type Fixture = Awaited<ReturnType<typeof world.fixture>>;

const common = { version: 1, label: "Synthetic child execution", icon: "Search" as const, category: "operations" as const,
  input: Plan1Input, canonicalInput: Plan1CanonicalInput, inputSubject: "eid" as const, surface: { shape: "single" as const },
  enqueue: "reject-active" as const, actions: STANDARD_WORKFLOW_ACTIONS, surfaces: {}, details: [],
  identity: { matchKey: (input: { emplId: string }) => input.emplId }, presentation: { title: () => "Synthetic child execution" },
  scenarios: ["fixture-plan1/happy"] as const, role: defineWorkflowRole({ kind: "standalone" }) };
const policy = { onChildFailed: "fail-parent" as const, cascadeCancel: "cascade" as const,
  afterChildRetry: "resume-parent" as const, visibility: "inline" as const };
const leaf = { id: plan1Leaf.descriptor.id, input: Plan1Input, result: Plan1Output };

const twoReviewRoot = compileWorkflow(defineWorkflow({ ...common, id: "fixture-two-review-groups", code: "ftg",
  steps: ({ delegate, gate, result }) => {
    const groups = (["identities", "signers"] as const).map(id => delegate({
      id, target: leaf, edgeId: id, cardinality: "many", await: "terminal", join: "all-settled",
      policy: { ...policy, onChildFailed: "allow-partial" },
    }, [], {
      bind: ({ input }) => [{ ...input, emplId: EidSchema.parse(id === "identities" ? "10800001" : "10800002") }],
      deriveChildItemId: (_input, identity) => identity.canonicalItemId,
    }));
    const review = gate({ id: "review", label: "Review", result: z.strictObject({ approved: z.boolean() }) }, groups);
    return { steps: [...groups.map(group => [{ key: group.id, label: group.id }, [group]] as const),
      [{ key: "review", label: "Review" }, [review]]], result: result(Plan1Input, [review], ({ input }) => input) };
  } }));
const twoReviewModules = { root: twoReviewRoot,
  modules: [composeWorkflowModule(plan1Leaf, plan1Stores.stores), composeWorkflowModule(twoReviewRoot, plan1Stores.stores)] };

const manualThenWaitRoot = compileWorkflow(defineWorkflow({ ...common, id: "fixture-manual-then-wait", code: "fmw",
  steps: ({ delegate, result }) => {
    const first = delegate({ id: "first", target: leaf, edgeId: "first", cardinality: "one", await: "terminal", join: "one",
      policy: { ...policy, onChildFailed: "block-parent", afterChildRetry: "manual-parent-resume" } }, [],
    { bind: ({ input }) => input, deriveChildItemId: (_input, identity) => identity.canonicalItemId });
    const second = delegate({ id: "second", target: leaf, edgeId: "second", cardinality: "one", await: "terminal", join: "one", policy }, [first],
      { bind: ({ input }) => ({ ...input, emplId: EidSchema.parse("10800002") }), deriveChildItemId: (_input, identity) => identity.canonicalItemId });
    return { steps: [[{ key: "first", label: "First" }, [first]], [{ key: "second", label: "Second" }, [second]]],
      result: result(Plan1Input, [second], ({ input }) => input) };
  } }));
const manualThenWaitModules = { root: manualThenWaitRoot,
  modules: [composeWorkflowModule(plan1Leaf, plan1Stores.stores), composeWorkflowModule(manualThenWaitRoot, plan1Stores.stores)] };

function command(f: Fixture, type: "cancel" | "pause" | "resume" | "retry", runId = f.run.envelope.runId) {
  const run = f.database.authority.runs.get(runId);
  assert.ok(run);
  assert.equal(f.execution.kernel.execute({ commandId: randomUUID(), family: "run", type,
    source: "dashboard", requestedBy: "local-operator", requestedAt: f.clock.now().toISOString(),
    target: { runId, expectedVersion: run.version } }).state, "applied");
}

function detailOf(f: Fixture, runId = f.run.envelope.runId, project: typeof buildRunDetail = buildRunDetail) {
  const descriptors = { resolve: (id: string) => f.modules.find(module => module.descriptor.id === id)?.descriptor };
  using logs = bindFixtureLogFiles(f.database, f.profile, true);
  const timeline = { ...f.database.authority.timelineEvents, ...logs.reader };
  const projection = createOperatorProjection({ database: f.database, stateRoot: f.stateRoot, clock: f.clock, timeline,
    reader: f.execution.lifecycle, appVersion: "0.1.0", descriptorSetHash: descriptorSetHash(f.modules.map(module => module.descriptor.contractFingerprint)),
    ledger: createTransactionHistory(f.database.authority), descriptors });
  projection.ingestFromTimeline();
  const deps = createOperatorRunDetail({ database: f.database, stateRoot: f.stateRoot, projection, timeline,
    runReader: f.execution.lifecycle, canonical: { database: f.database, reader: f.execution.lifecycle, descriptors } });
  return project({ ...deps, descriptors }, runId);
}

it("reports the worker before the first event and keeps cancellation ahead of its claim", async () => {
  const f = await world.fixture();
  const { workflow, runId } = f.run.envelope;
  const { workerId } = testAdmittedWorker(f.database, f.clock, { path: f.path, workflow, poolIndex: 1, browserSystems: [] });
  const runtime = f.database.authority.runtimeConfig.get();
  assert.ok(runtime);
  const { lifecycle } = f.execution;
  const claimed = requireLifecycleApplied(lifecycle.claimNext({ commandId: randomUUID(), workflow, workerId, runtimeConfig: {
    generation: runtime.generation, settingsRevision: runtime.settingsRevision,
    settingsFingerprint: runtime.settingsFingerprint, configFingerprint: runtime.configFingerprint,
  } }));
  const claim = { workerId, claimGeneration: claimed.claimGeneration };
  const now = f.clock.now().toISOString();
  let active = claimed;
  for (const state of ["claimed", "validating", "running"] as const) {
    if (state !== "claimed") {
      active = requireLifecycleApplied(lifecycle.workerTransition({ commandId: randomUUID(), runId, claim,
        expectedVersion: active.version, lifecycle: { state, workerId, claimedAt: now, heartbeatAt: now } }));
    }
    assert.equal(active.lifecycle.state, state);
    const detail = detailOf(f);
    assert.equal(detail.rowRevision, active.version);
    assert.equal(detail.header.status, "running");
    assert.equal(detail.header.claimed, true);
    assert.deepEqual(detail.timeline.events, []);
  }
  command(f, "cancel");
  const cancelling = detailOf(f);
  assert.equal(cancelling.header.claimed, true);
  assert.equal(cancelling.header.status, "cancelling");
  assert.equal(cancelling.decision?.type, "cancelling");
});

it("serves one run-level ending and cancels the first stage when stopped before any action", async () => {
  const f = await world.fixture();
  assert.equal(detailOf(f).cancellation, undefined);
  f.clock.advanceWall(1_000);
  command(f, "cancel");

  const detail = detailOf(f);
  assert.deepEqual(detail.cancellation, { title: "Run cancelled", at: f.clock.now().toISOString(),
    requestedBy: "operator", outcome: "You cancelled this run." });
  assert.deepEqual(detail.timeline.events, [], "the run ending is not a workflow node");
  assert.deepEqual(detail.timeline.steps?.map(step => step.state), ["cancelled", "pending"]);
});

it("attributes a cascaded cancellation to the parent without inventing a workflow event", async () => {
  const f = await world.fixture(undefined, "ok", { root: childExecutionRoot, modules: childExecutionModules });
  await f.execution.step(f.run, world.SIGNAL);
  const children = f.database.authority.runs.listChildren(f.run.envelope.runId);
  assert.ok(children.length > 0);
  f.clock.advanceWall(1_000);
  command(f, "cancel");
  for (const child of children) {
    const detail = detailOf(f, child.envelope.runId);
    assert.deepEqual(detail.cancellation, { title: "Run cancelled", at: f.clock.now().toISOString(),
      requestedBy: "parent", outcome: "This run was cancelled when its parent was stopped." });
    assert.deepEqual(detail.timeline.events, []);
    assert.equal(detail.timeline.steps?.[0]?.state, "cancelled");
  }
  assert.equal(detailOf(f).cancellation?.requestedBy, "operator");
});

it("credits a direct cancellation of a child to the operator", async () => {
  const f = await world.fixture(undefined, "ok", { root: childExecutionRoot, modules: childExecutionModules });
  await f.execution.step(f.run, world.SIGNAL);
  const child = f.database.authority.runs.listChildren(f.run.envelope.runId)[0];
  assert.ok(child);
  command(f, "cancel", child.envelope.runId);
  assert.equal(detailOf(f, child.envelope.runId).cancellation?.requestedBy, "operator");
});

it("keeps the wait on the remaining sibling after an operator cancels one member", async () => {
  const f = await world.fixture(undefined, "ok", childSettledObservationModules);
  const { runId } = f.run.envelope;
  assert.equal((await f.execution.step(f.run, world.SIGNAL)).outcome.state, "yielded-delegation");
  const [first, second] = f.database.authority.runs.listChildren(runId);
  assert.ok(first && second);
  command(f, "cancel", first.envelope.runId);
  assert.deepEqual(f.database.authority.dependencies.readiness(runId, "join"), { state: "waiting", childRunId: second.envelope.runId });
  const detail = detailOf(f);
  assert.equal(detail.header.status, "running");
  assert.deepEqual(detail.timeline.steps?.map(step => [step.key, step.state, step.childWait]), [["members", "active", true]]);
});

it("marks only signers after a cancelled identity check satisfies the earlier join", async () => {
  const f = await world.fixture(undefined, "ok", twoReviewModules);
  const { runId } = f.run.envelope;
  assert.equal((await f.execution.step(f.run, world.SIGNAL)).outcome.state, "yielded-delegation");
  const first = f.database.authority.runs.listChildren(runId)[0];
  assert.ok(first);
  assert.equal(first.envelope.parent?.edgeId, "identities");
  command(f, "cancel", first.envelope.runId);
  assert.equal(f.database.authority.dependencies.readiness(runId, "join").state, "ready");
  assert.equal((await f.execution.step(f.run, world.SIGNAL)).outcome.state, "yielded-delegation");
  const detail = detailOf(f);
  assert.equal(detail.header.status, "running");
  assert.deepEqual(detail.timeline.steps?.filter(step => step.childWait).map(step => [step.key, step.state]), [["signers", "active"]]);
});

it("marks the blocked join when the cancelled child has no cancellation source", async () => {
  const f = await world.fixture(undefined, "ok", childSettledReviewModules);
  const { runId } = f.run.envelope;
  assert.equal((await f.execution.step(f.run, world.SIGNAL)).outcome.state, "yielded-delegation");
  const child = f.database.authority.runs.listChildren(runId)[0];
  assert.ok(child);
  assert.equal(f.execution.lifecycle.transition({ commandId: randomUUID(), runId: child.envelope.runId,
    expectedVersion: child.version, lifecycle: { state: "terminal", outcome: "cancelled", endedAt: f.clock.now().toISOString() } }).state, "applied");
  assert.deepEqual(f.database.authority.dependencies.readiness(runId, "join"), {
    state: "blocked", childRunId: child.envelope.runId, reason: "child-cancellation-unavailable",
  });
  const detail = detailOf(f);
  assert.equal(detail.header.status, "blocked");
  assert.deepEqual(detail.timeline.steps?.filter(step => step.childWait).map(step => [step.key, step.state]), [["members", "blocked"]]);
});

it("serves no cancellation ending for a failed run", async () => {
  const f = await world.fixture(undefined, "fail");
  await f.execution.execute(f.run, world.SIGNAL);
  const detail = detailOf(f);
  assert.equal(detail.header.status, "failed");
  assert.equal(detail.cancellation, undefined);
  assert.deepEqual(detail.timeline.steps?.map(step => step.state), ["failed", "pending"]);
});

it.each([undefined, "RUN_STALE_QUEUE_CANCELLED", "RUN_LOGOUT_CANCELLED"] as const)("preserves the ending without guessing an unavailable requester (%s)", async code => {
  const f = await world.fixture();
  const at = f.clock.now().toISOString();
  assert.equal(f.execution.lifecycle.transition({ commandId: randomUUID(), runId: f.run.envelope.runId,
    expectedVersion: f.run.version, lifecycle: { state: "terminal", outcome: "cancelled", endedAt: at,
      ...(code === undefined ? {} : { errorSummary: `${code}: ${ERROR_CATALOG[code].text}` }) } }).state, "applied");
  f.clock.advanceWall(30_000);
  const detail = detailOf(f);
  assert.equal(detail.header.status, "cancelled");
  assert.deepEqual(detail.cancellation, { title: "Run cancelled", at, requestedBy: "unavailable", outcome: "This run was cancelled." });
  assert.deepEqual(detail.timeline.steps?.map(step => step.state), ["cancelled", "pending"]);
});

it("keeps completed steps and ends a run cancelled after its first task", async () => {
  let claimedDuringTask: boolean | undefined;
  const stores = plan1ControlledFailureStores(() => {
    claimedDuringTask = detailOf(f).header.claimed;
    command(f, "pause");
    return false;
  });
  const f = await world.fixture(stores);
  await f.execution.execute(f.run, world.SIGNAL);
  const paused = detailOf(f);
  assert.equal(claimedDuringTask, true);
  assert.equal(paused.header.claimed, undefined);
  assert.ok(paused.pausedAt);
  assert.equal(paused.cancellation, undefined);
  assert.deepEqual(paused.timeline.steps?.map(step => step.state), ["done", "pending"]);

  f.clock.advanceWall(2_000);
  command(f, "cancel");
  const cancelled = detailOf(f);
  assert.equal(cancelled.header.claimed, undefined);
  assert.deepEqual(cancelled.timeline.events, paused.timeline.events);
  assert.deepEqual(cancelled.timeline.steps?.[0], paused.timeline.steps?.[0]);
  assert.deepEqual(cancelled.timeline.steps?.map(step => step.state), ["done", "cancelled"]);
  assert.deepEqual(cancelled.cancellation, { title: "Run cancelled", at: f.clock.now().toISOString(),
    requestedBy: "operator", outcome: "You cancelled this run." });
});

it("marks the parallel owner while its children have no settled spans", async () => {
  const f = await world.fixture(undefined, "ok", { root: childExecutionParallelRoot, modules: childExecutionParallelModules });
  assert.equal((await f.execution.step(f.run, world.SIGNAL)).outcome.state, "yielded-delegation");
  const detail = detailOf(f);
  assert.deepEqual(detail.timeline.steps?.map(step => [step.key, step.state, step.childWait]), [["lookups", "active", true]]);
  assert.deepEqual(detail.timeline.steps?.[0]?.members.map(member => [member.nodeId, member.state]),
    [["lookups", "done"], ["left", "pending"], ["right", "pending"]]);
});

it("marks a blocked delegation through the waiting parent", async () => {
  const f = await world.fixture(undefined, "fail", childWaitModules("blocked"));
  await f.execution.step(f.run, world.SIGNAL);
  await f.execution.step(f.run, world.SIGNAL);
  assert.equal((await f.execution.step(f.run, world.SIGNAL)).outcome.state, "failed");
  const detail = detailOf(f);
  assert.equal(detail.header.status, "blocked");
  assert.deepEqual(detail.timeline.steps?.map(step => [step.key, step.state, step.childWait]), [["child", "blocked", true]]);
});

it("marks the earlier delegation again on retry and clears it before the ready parent resumes", async () => {
  const f = await world.fixture(plan1TransientFailureStores(() => {}), "fail", childSettledReviewModules);
  const { runId, attempt } = f.run.envelope;
  const owners = () => {
    const detail = detailOf(f);
    assert.equal(detail.header.attempt, attempt);
    assert.ok(detail.timeline.steps);
    return detail.timeline.steps.filter(step => step.childWait).map(step => [step.key, step.state]);
  };
  assert.equal((await f.execution.step(f.run, world.SIGNAL)).outcome.state, "yielded-delegation");
  assert.deepEqual(owners(), [["members", "active"]]);
  assert.equal((await f.execution.step(f.run, world.SIGNAL)).outcome.state, "failed");
  assert.equal((await f.execution.step(f.run, world.SIGNAL)).outcome.state, "parked-gate");
  assert.deepEqual(owners(), []);
  const reviewEvidence = () => {
    const { events, steps } = detailOf(f).timeline;
    return {
      event: events.find(event => event.native?.nodeId === "review-data"),
      step: steps?.find(step => step.key === "review-data"),
    };
  };
  const recorded = reviewEvidence();
  assert.equal(recorded.event?.durationMs?.state, "present");
  assert.equal(recorded.step?.state, "done");
  const child = f.database.authority.runs.listChildren(runId)[0];
  assert.ok(child);
  assert.equal(f.execution.kernel.execute({ commandId: randomUUID(), family: "run", type: "retry", source: "dashboard",
    requestedBy: "local-operator", requestedAt: f.clock.now().toISOString(),
    target: { runId: child.envelope.runId, expectedVersion: child.version } }).state, "applied");
  assert.equal(detailOf(f).timeline.steps?.find(step => step.key === "review-data")?.state, "done");
  assert.deepEqual(owners(), [["members", "active"]]);
  assert.deepEqual(reviewEvidence(), recorded);
  assert.equal((await f.execution.step(f.run, world.SIGNAL)).outcome.state, "done");
  assert.equal(f.database.authority.runs.get(runId)?.delegationRefresh?.phase, "settled");
  assert.equal(detailOf(f).header.status, "running");
  assert.deepEqual(owners(), []);
  assert.deepEqual(reviewEvidence(), recorded);
});

function observePanel(f: Fixture, deps: RunDetailQueryDeps, id: string) {
  const { database } = f;
  const runView = runDetailView({ deps, update() {}, forRun: () => deps }, buildRunDetail);
  const source = { database, history: database, runView };
  const model = startColdModel(database);
  const parent = database.authority.runs.get(id);
  assert.ok(parent);
  model.runs.set(id, runEvidence(database.authority, parent));
  const { reads, value } = database.withAuthorityReadSnapshot(() =>
    observeView(source, () => renderRun(source, model, `run-panel:${id}`, id)));
  assert.ok(value && typeof value === "object" && "state" in value && value.state === "served");
  for (const child of database.authority.runs.listChildren(id).filter(run => run.envelope.retryOf !== undefined)) {
    assert.ok(readsChanged(reads, { rows: new Set([child.envelope.runId]), tables: new Set(), items: new Set(),
      changed: new Map(), globals: model.globals }), "a child-only update must invalidate the open panel");
  }
}

function assertReopenedReview(f: Fixture, runId: Fixture["run"]["envelope"]["runId"], reviewEvents: ReturnType<typeof detailOf>["timeline"]["events"]) {
  const resumed = detailOf(f);
  assert.equal(resumed.header.claimed, undefined);
  assert.equal(resumed.gate.state, "open");
  assert.deepEqual(resumed.timeline.steps?.filter(row => row.childWait), []);
  const review = resumed.timeline.steps?.find(row => row.key === "review");
  assert.equal(review?.state, "blocked");
  assert.deepEqual(review?.members.map(member => [member.nodeId, member.state]), [["review", "blocked"]]);
  const openings = resumed.timeline.events.filter(event => event.native?.nodeId === "review");
  assert.deepEqual(openings.map(event => event.state), ["blocked", "blocked"]);
  assert.deepEqual(openings[0], reviewEvents[0]);
  assert.notEqual(openings[1]?.native?.eventId, openings[0]?.native?.eventId);
  const delayed = detailOf(f, runId, (deps, id) => {
    const row = deps.projection.runFold(id);
    assert.ok(row);
    deps.projection.runFold = () => ({ ...row, openGates: row.openGates.filter(gate => gate.openedAt === reviewEvents[0]?.at) });
    return buildRunDetail(deps, id);
  });
  assert.equal(delayed.gate.state, "open");
  assert.equal(delayed.timeline.steps?.find(row => row.key === "review")?.state, "pending");
}

it("moves the wait to the only remaining retry even when the refresh retains the first category", async () => {
  let fail = true;
  let retryId: Fixture["run"]["envelope"]["runId"] | undefined;
  let retryClaimed: boolean | undefined;
  const stores = plan1ControlledFailureStores(() => {
    if (retryId !== undefined) retryClaimed = detailOf(f, retryId).header.claimed;
    return fail;
  });
  const f = await world.fixture(stores, "fail", twoReviewModules);
  const { runId } = f.run.envelope;
  const step = () => f.execution.step(f.run, world.SIGNAL);
  for (const state of ["yielded-delegation", "failed", "yielded-delegation", "failed", "parked-gate"]) {
    assert.equal((await step()).outcome.state, state);
  }
  const parked = detailOf(f);
  assert.equal(parked.gate.state, "open");
  const reviewEvents = parked.timeline.events.filter(event => event.native?.nodeId === "review");
  assert.deepEqual(reviewEvents.map(event => event.state), ["blocked"]);
  fail = false;
  const children = f.database.authority.runs.listChildren(runId);
  for (const edge of ["identities", "signers"]) {
    const child = children.find(run => run.envelope.parent?.edgeId === edge);
    assert.ok(child);
    command(f, "retry", child.envelope.runId);
    f.clock.advanceWall(1_000);
  }
  const owners = (project?: typeof buildRunDetail) => {
    const { gate, timeline, header } = detailOf(f, runId, project);
    assert.equal(header.status, "running");
    assert.equal(header.claimed, undefined);
    assert.equal(gate.state, "absent");
    const history = timeline.events.filter(event => event.native?.nodeId === "review");
    assert.deepEqual(history.map(event => event.native), reviewEvents.map(event => event.native));
    assert.deepEqual(history.map(event => event.state), ["blocked"]);
    const review = timeline.steps?.find(row => row.members.some(member => member.nodeId === "review"));
    assert.equal(review?.state, "pending");
    assert.deepEqual(review?.members.map(member => [member.nodeId, member.state]), [["review", "pending"]]);
    return timeline.steps?.filter(row => row.childWait).map(row => row.key);
  };
  assert.deepEqual(owners((deps, id) => {
    observePanel(f, deps, id);
    return buildRunDetail(deps, id);
  }), []);
  retryId = f.database.authority.runs.listChildren(runId).find(child =>
    child.envelope.retryOf !== undefined && child.envelope.parent?.edgeId === "identities")?.envelope.runId;
  assert.ok(retryId);
  const first = await step();
  assert.equal(first.run.envelope.runId, retryId);
  assert.equal(retryClaimed, true);
  assert.equal(detailOf(f, retryId).header.claimed, undefined);
  retryId = undefined;
  assert.equal(first.run.envelope.parent?.edgeId, "identities");
  assert.equal(first.outcome.state, "done");
  assert.equal(f.database.authority.runs.get(runId)?.delegationRefresh?.nodeId, "identities");
  assert.deepEqual(owners(), ["signers"]);
  assert.deepEqual(owners((deps, id) => buildRunDetail({ ...deps, authority: { ...deps.authority,
    delegationReadiness: () => ({ state: "waiting", childRunId: first.run.envelope.runId }) } }, id)), []);
  assert.deepEqual(owners((deps, id) => {
    const row = deps.projection.runFold(id);
    assert.ok(row);
    deps.projection.runFold = () => ({ ...row, attempt: row.attempt + 1 });
    return buildRunDetail(deps, id);
  }), []);
  assert.deepEqual(owners((deps, id) => {
    const { delegationReadiness: _readiness, ...authority } = deps.authority;
    return buildRunDetail({ ...deps, authority }, id);
  }), []);
  const descriptor = twoReviewModules.root.descriptor;
  assert.deepEqual(owners((deps, id) => buildRunDetail({ ...deps, descriptors: {
    resolve: () => ({ ...descriptor, version: descriptor.version + 1 }),
  } }, id)), []);
  assert.deepEqual(owners((deps, id) => buildRunDetail({ ...deps, descriptors: {
    resolve: () => ({ ...descriptor, timeline: descriptor.timeline.map(category => ({
      ...category, key: category.key === "review" ? "signers" : category.key === "signers" ? "other" : category.key,
    })) }),
  } }, id)), []);
  assert.equal((await step()).outcome.state, "done");
  assert.equal(f.database.authority.runs.get(runId)?.delegationRefresh?.phase, "settled");
  assert.deepEqual(owners(), []);
  assert.equal((await step()).outcome.state, "parked-gate");
  assertReopenedReview(f, runId, reviewEvents);
});

it("marks only the next delegation after Resume acknowledges a successful manual retry", async () => {
  const f = await world.fixture(plan1TransientFailureStores(() => {}), "fail", manualThenWaitModules);
  const { runId } = f.run.envelope;
  const step = () => f.execution.step(f.run, world.SIGNAL);
  const { runs, dependencies } = f.database.authority;
  assert.equal((await step()).outcome.state, "yielded-delegation");
  assert.equal((await step()).outcome.state, "failed");
  const first = runs.listChildren(runId)[0];
  assert.ok(first);
  assert.equal(first.envelope.parent?.edgeId, "first");
  command(f, "retry", first.envelope.runId);
  assert.equal((await step()).outcome.state, "done");
  assert.equal(dependencies.readiness(runId, "join").state, "blocked");
  command(f, "resume");
  assert.equal(dependencies.readiness(runId, "join").state, "ready");
  assert.equal((await step()).outcome.state, "yielded-delegation");
  const second = runs.listChildren(runId).find(child => child.envelope.parent?.edgeId === "second");
  assert.ok(second);
  assert.deepEqual(dependencies.readiness(runId, "join"), { state: "waiting", childRunId: second.envelope.runId });
  const detail = detailOf(f);
  assert.deepEqual(detail.timeline.steps?.filter(row => row.childWait).map(row => [row.key, row.state]), [["second", "active"]]);
});
