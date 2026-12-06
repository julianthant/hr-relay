import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, it } from "vitest";
import type { RunRecord } from "../../../../src/models/run/record.js";
import { STANDARD_WORKFLOW_ACTIONS } from "../../../../src/models/workflow/presentation.js";
import { defineWorkflowRole } from "../../../../src/workflow-kit/validation/module-role.js";
import { compileWorkflow, composeWorkflowModule, defineWorkflow } from "../../../../src/workflow-kit/workflow-definition.js";
import { createTimelineEmitter } from "../../../../src/backend/storage/events/timeline-emitter.js";
import { doctorAuthorityStorage } from "../../../../src/backend/storage/sqlite/storage-doctor.js";
import { childRevisedMembershipModules, childSettledObservationModules } from "../../../support/fixtures/child-execution-workflows.js";
import { Plan1CanonicalInput, Plan1Input, Plan1Output, plan1ControlledFailureStores, plan1Leaf, plan1Stores } from "../../../support/fixtures/plan1-operation-workflows.js";
import { createDelegationExecutionWorld } from "../../../support/helpers/backend/delegation-execution-world.js";

const independentRoot = compileWorkflow(defineWorkflow({ id: "fixture-child-settled-observation", code: "fso", version: 1, label: "Synthetic review",
  icon: "Search", category: "operations", input: Plan1Input, canonicalInput: Plan1CanonicalInput, inputSubject: "eid", surface: { shape: "single" },
  enqueue: "reject-active", actions: STANDARD_WORKFLOW_ACTIONS, surfaces: {}, details: [], identity: { matchKey: input => input.emplId },
  presentation: { title: () => "Synthetic review" }, scenarios: ["fixture-plan1/happy"], role: defineWorkflowRole({ kind: "standalone" }),
  steps: ({ delegate, result }) => ({ steps: [[{ key: "members", label: "Members" }, [delegate({ id: "members", edgeId: "members",
    target: { id: plan1Leaf.descriptor.id, input: Plan1Input, result: Plan1Output }, cardinality: "many", await: "terminal", join: "all-settled",
    policy: { onChildFailed: "allow-partial", cascadeCancel: "independent", afterChildRetry: "resume-parent", visibility: "inline" } },
  [], { bind: ({ input }) => [input], deriveChildItemId: (_input, identity) => identity.canonicalItemId })]]],
  result: result(Plan1Input, [], ({ input }) => input) }),
}));
const independentModules = { root: independentRoot,
  modules: [composeWorkflowModule(plan1Leaf, plan1Stores.stores), composeWorkflowModule(independentRoot, plan1Stores.stores)] };
const world = createDelegationExecutionWorld(childSettledObservationModules);
afterEach(world.cleanup);

type Fixture = Awaited<ReturnType<typeof world.fixture>>;

function command(f: Fixture, type: "retry" | "cancel", run: RunRecord) {
  return f.execution.kernel.execute({ commandId: randomUUID(), family: "run", type, source: "dashboard", requestedBy: "local-operator",
    requestedAt: f.clock.now().toISOString(), target: { runId: run.envelope.runId, expectedVersion: run.version } });
}

function doctor(f: Fixture) {
  return doctorAuthorityStorage(f.profile.admission, {
    stateRootTrustAnchor: dirname(f.stateRoot), stateRoot: f.stateRoot, authorityPath: f.path,
    backupDirectory: join(f.stateRoot, "backups", "authority"), busyTimeoutMs: 250,
  }, f.clock);
}

function parentEvidence(f: Fixture, runId: string) {
  const database = new DatabaseSync(f.path, { readOnly: true });
  try {
    return database.prepare(`SELECT kind, json_extract(payload_json,'$.payload.event.kind') AS span FROM run_evidence
      WHERE run_id=? AND kind IN ('data.observed','span.ended') ORDER BY cursor`).all(runId)
      .map(row => row.kind === "span.ended" ? `span.ended:${String(row.span)}` : String(row.kind));
  } finally { database.close(); }
}

async function finishedRevisedParent() {
  let fail = true;
  const f = await world.fixture(plan1ControlledFailureStores(input => fail && input.mode === "fail"), "fail", childRevisedMembershipModules);
  await f.execution.execute(f.run, world.SIGNAL);
  await f.execution.execute(f.run, world.SIGNAL);
  const parent = f.database.authority.runs.get(f.run.envelope.runId);
  assert.ok(parent?.completion?.kind === "done");
  return { f, parent, completedVersion: parent.completion.expectedVersion, recover: () => { fail = false; } };
}

async function assertMalformedLateEnd(f: Fixture, run: RunRecord, claimGeneration: number) {
  const { runId, attempt, traceId, workflow } = run.envelope;
  createTimelineEmitter({ repository: f.database.authority.timelineEvents, clock: f.clock, pid: 4242 }).emit({
    workflow, runId, attempt, traceId, t: "span.ended", kind: "run", ts: f.clock.now().toISOString(), spanPath: traceId,
    claimGeneration, outcome: "done",
  });
  const report = await doctor(f);
  assert.equal(report.spanAuthority.state, "degraded", JSON.stringify(report.spanAuthority));
  const problem = report.spanAuthority.state === "degraded"
    ? report.spanAuthority.problems.find(entry => entry.state === "malformed" && entry.runId === runId) : undefined;
  assert.ok(problem?.state === "malformed");
  assert.match(problem.summary, /appears after its terminal run span/u);
}

it("reconciles span authority after a member Retry refreshes a finished parent that observes data again", async () => {
  const { f, parent, completedVersion, recover } = await finishedRevisedParent();
  const before = parentEvidence(f, parent.envelope.runId);
  const failed = f.database.authority.runs.listChildren(parent.envelope.runId).find(child => child.envelope.parent?.edgeId === "pages"
    && child.lifecycle.state === "terminal" && child.lifecycle.outcome === "failed");
  assert.ok(failed);
  recover();
  assert.equal(command(f, "retry", failed).state, "applied");
  await f.execution.execute(f.run, world.SIGNAL);
  const refreshed = f.database.authority.runs.get(parent.envelope.runId);
  assert.ok(refreshed?.completion?.kind === "done" && refreshed.completion.expectedVersion > completedVersion);
  const late = parentEvidence(f, parent.envelope.runId).slice(before.length);
  assert.equal(before.at(-1), "span.ended:run");
  assert.ok(late.includes("data.observed"), JSON.stringify(late));
  assert.equal(late.at(-1), "span.ended:run");
  const report = await doctor(f);
  assert.equal(report.spanAuthority.state, "reconciled", JSON.stringify(report.spanAuthority));
});

it("reconciles span authority after a finished parent is cancelled while its member Retry waits", async () => {
  const f = await world.fixture(plan1ControlledFailureStores(() => true), "fail", independentModules);
  await f.execution.execute(f.run, world.SIGNAL);
  await f.execution.step(f.run, world.SIGNAL);
  const parent = f.database.authority.runs.get(f.run.envelope.runId);
  assert.ok(parent?.completion?.kind === "done");
  const [child] = f.database.authority.runs.listChildren(parent.envelope.runId);
  assert.ok(child?.lifecycle.state === "terminal" && child.lifecycle.outcome === "failed");
  assert.equal(command(f, "retry", child).state, "applied");
  const waiting = f.database.authority.runs.get(parent.envelope.runId);
  assert.ok(waiting?.delegationRefresh?.phase === "waiting");
  assert.equal(command(f, "cancel", waiting).state, "applied");
  const cancelled = f.database.authority.runs.get(parent.envelope.runId);
  assert.ok(cancelled?.lifecycle.state === "terminal" && cancelled.lifecycle.outcome === "cancelled");
  assert.deepEqual(parentEvidence(f, parent.envelope.runId).filter(entry => entry === "span.ended:run"), ["span.ended:run", "span.ended:run"]);
  const report = await doctor(f);
  assert.equal(report.spanAuthority.state, "reconciled", JSON.stringify(report.spanAuthority));
});

it("degrades span authority for a run end after the terminal run span from the same claim", async () => {
  const { f, parent } = await finishedRevisedParent();
  await assertMalformedLateEnd(f, parent, parent.claimGeneration);
});

it("degrades span authority for a later claim generation that no refresh issued", async () => {
  const { f, parent } = await finishedRevisedParent();
  await assertMalformedLateEnd(f, parent, parent.claimGeneration + 1);
});
