import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, it, vi } from "vitest";
import { z } from "zod";
import type { RunRecord } from "../../../../src/models/run/record.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { sha256Hex } from "../../../../src/rules/validation/sha256.js";
import { localDatePart } from "../../../../src/rules/time/clock.js";
import { STANDARD_WORKFLOW_ACTIONS } from "../../../../src/models/workflow/presentation.js";
import { defineWorkflowRole } from "../../../../src/workflow-kit/validation/module-role.js";
import { compileWorkflow, composeWorkflowModule, defineWorkflow } from "../../../../src/workflow-kit/workflow-definition.js";
import { createTimelineEmitter } from "../../../../src/backend/storage/events/timeline-emitter.js";
import { doctorAuthorityStorage } from "../../../../src/backend/storage/sqlite/storage-doctor.js";
import { childRevisedMembershipModules, childSettledObservationModules } from "../../../support/fixtures/child-execution-workflows.js";
import { Plan1CanonicalInput, Plan1Input, Plan1Output, plan1Contract, plan1ControlledFailureStores, plan1Leaf, plan1Stores } from "../../../support/fixtures/plan1-operation-workflows.js";
import { createDelegationExecutionWorld } from "../../../support/helpers/backend/delegation-execution-world.js";
import { bindFixtureLogFiles } from "../../../support/helpers/storage/captured-logs.js";

const segmentReads = vi.hoisted(() => ({ count: 0 }));
vi.mock("../../../../src/backend/storage/sqlite/terminal-reopen-authority.js", async (load) => {
  const actual = await load<typeof import("../../../../src/backend/storage/sqlite/terminal-reopen-authority.js")>();
  return { ...actual, readTerminalSegments: (...args: Parameters<typeof actual.readTerminalSegments>) => {
    segmentReads.count += 1;
    return actual.readTerminalSegments(...args);
  } };
});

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
const StoredRootSchema = z.object({ payload: z.object({ event: z.looseObject({ workflow: z.string(), ts: z.string() }) }) });

function command(f: Fixture, type: "retry" | "cancel", run: RunRecord) {
  return f.execution.kernel.execute({ commandId: randomUUID(), family: "run", type, source: "dashboard", requestedBy: "local-operator",
    requestedAt: f.clock.now().toISOString(), target: { runId: run.envelope.runId, expectedVersion: run.version } });
}

function doctorOptions(f: Fixture) {
  return { stateRootTrustAnchor: dirname(f.stateRoot), stateRoot: f.stateRoot, authorityPath: f.path,
    backupDirectory: join(f.stateRoot, "backups", "authority"), busyTimeoutMs: 250 };
}

function doctor(f: Fixture) {
  return doctorAuthorityStorage(f.profile.admission, doctorOptions(f), f.clock);
}

function publishLogFiles(f: Fixture) {
  bindFixtureLogFiles(f.database, { path: f.path, stateRoot: f.stateRoot, admission: f.profile.admission }, true).close();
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

async function cancellableWaitingParent() {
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
  return { f, waiting };
}

function emitNative(f: Fixture, run: RunRecord, event: Readonly<Record<string, unknown>>) {
  const { runId, attempt, traceId, workflow } = run.envelope;
  createTimelineEmitter({ repository: f.database.authority.timelineEvents, clock: f.clock, pid: 4242 }).emit({
    workflow, runId, attempt, traceId, ts: f.clock.now().toISOString(), spanPath: traceId, ...event,
  });
}

function admitUnappliedRefresh(f: Fixture, parent: RunRecord, completedVersion: number) {
  const now = f.clock.now().toISOString();
  const request = { commandId: randomUUID(), runId: parent.envelope.runId, expectedVersion: parent.version,
    definitionFingerprint: parent.envelope.contractFingerprint, claimGeneration: parent.claimGeneration, phase: "admit",
    retryCommandId: randomUUID(), nodeId: "pages", previous: { kind: "terminal", appliedVersion: completedVersion + 1 } };
  f.database.withAuthorityTransaction(repositories => repositories.lifecycleJournal.insertCommand({ kind: "run-lifecycle",
    operation: "delegation-refresh", commandId: request.commandId, request, fence: { kind: "version", expectedVersion: parent.version },
    requestFingerprint: sha256Hex(`hrauto:run-lifecycle-command:v1\0delegation-refresh\0${canonicalJsonStringify(request)}`), recordedAt: now }));
}

function recordClaimFact(f: Fixture, run: RunRecord, at = f.clock.now()) {
  const write = new DatabaseSync(f.path);
  try {
    write.prepare("INSERT INTO run_state_facts(run_id,payload_json) VALUES(?,?)").run(run.envelope.runId, canonicalJsonStringify({
      kind: "claimed", workerId: "fixture-worker", attempt: run.envelope.attempt, at: at.toISOString() }));
  } finally { write.close(); }
}

function claimFactCount(f: Fixture, runId: string) {
  const read = new DatabaseSync(f.path, { readOnly: true });
  try {
    return z.object({ count: z.number() }).parse(read.prepare("SELECT count(*) AS count FROM run_state_facts WHERE run_id=? AND kind='claimed'").get(runId)).count;
  } finally { read.close(); }
}

function memberObservation(f: Fixture, run: RunRecord, claimGeneration: number) {
  const { traceId } = run.envelope;
  return { t: "data.observed", nodeId: "members", taskId: plan1Contract.id, observedAt: f.clock.now().toISOString(),
    spanPath: `${traceId}/members#${String(claimGeneration)}.1`, parentSpanPath: traceId,
    points: [{ direction: "read", field: "state", values: [
      { key: "state", state: "allowed", classification: "safe-diagnostic", transform: "allow", value: "resolved" },
    ] }] };
}

function removeRefreshAudit(f: Fixture, runId: string) {
  const write = new DatabaseSync(f.path);
  try {
    const trigger = z.object({ sql: z.string() }).parse(write.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='command_audits_retained'").get());
    write.exec("DROP TRIGGER command_audits_retained");
    assert.equal(write.prepare(`DELETE FROM command_audits WHERE command_id IN (SELECT id FROM commands WHERE target_id=?
      AND json_extract(request_json,'$.operation')='delegation-refresh' AND json_extract(request_json,'$.request.phase')='admit')`).run(runId).changes, 1);
    write.exec(trigger.sql);
  } finally { write.close(); }
}

function rewriteLastRunEnd(f: Fixture, runId: string, path: string, value: string) {
  const write = new DatabaseSync(f.path);
  try {
    const trigger = z.object({ sql: z.string() }).parse(write.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='run_evidence_immutable'").get());
    write.exec("DROP TRIGGER run_evidence_immutable");
    assert.equal(write.prepare(`UPDATE run_evidence SET payload_json=json_set(payload_json,?,?) WHERE cursor=(SELECT max(cursor) FROM run_evidence
      WHERE run_id=? AND kind='span.ended' AND json_extract(payload_json,'$.payload.event.kind')='run')`).run(path, value, runId).changes, 1);
    write.exec(trigger.sql);
  } finally { write.close(); }
}

function reconstructRoot(f: Fixture, runId: string) {
  const read = new DatabaseSync(f.path, { readOnly: true });
  const [root, last, trigger] = (() => {
    try {
      return [read.prepare("SELECT cursor, payload_json FROM run_evidence WHERE run_id=? AND kind='run.queued'").get(runId),
        read.prepare("SELECT max(cursor) AS cursor FROM run_evidence").get(),
        read.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='run_evidence_retained'").get()];
    } finally { read.close(); }
  })();
  const queued = StoredRootSchema.parse(JSON.parse(String(root?.payload_json))).payload.event;
  const now = f.clock.now();
  f.database.authority.timelineEvents.append({ schemaVersion: 1, eventId: randomUUID(), workflow: queued.workflow,
    scope: { kind: "run", runId }, occurredAt: queued.ts, recordedAt: now.toISOString(), retentionDate: localDatePart(now),
    source: { kind: "native" }, payload: { kind: "span", event: { ...queued, repair: { kind: "timeline-authority-reconstruction",
      repairedAt: now.toISOString(), sourceAuthorityGeneration: 0, sourceAuthorityFingerprint: "0".repeat(64), priorCursor: Number(last?.cursor) } } } });
  const write = new DatabaseSync(f.path);
  try {
    write.exec("DROP TRIGGER run_evidence_retained");
    write.prepare("DELETE FROM run_evidence WHERE cursor=?").run(Number(root?.cursor));
    write.exec(String(trigger?.sql));
  } finally { write.close(); }
}

async function assertMalformedAfterTerminal(f: Fixture, run: RunRecord, event: Readonly<Record<string, unknown>>, before = () => {}) {
  const { runId } = run.envelope;
  emitNative(f, run, event);
  before();
  assertMalformedRun(await doctor(f), runId);
}

function assertMalformedRun(report: Pick<Awaited<ReturnType<typeof doctor>>, "spanAuthority">, runId: string) {
  assert.equal(report.spanAuthority.state, "degraded", JSON.stringify(report.spanAuthority));
  const problem = report.spanAuthority.state === "degraded"
    ? report.spanAuthority.problems.find(entry => entry.state === "malformed" && entry.runId === runId) : undefined;
  assert.ok(problem?.state === "malformed");
  assert.match(problem.summary, /appears after its terminal run span|does not match its retained settlement|does not match a retained reopened claim/u);
}

async function refreshedObservingParent() {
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
  return { f, parent };
}

it("reconciles span authority and its timeline log after a member Retry refreshes a finished parent that observes data again", async () => {
  const { f } = await refreshedObservingParent();
  publishLogFiles(f);
  const report = await doctor(f);
  assert.equal(report.spanAuthority.state, "reconciled", JSON.stringify(report.spanAuthority));
});

it("reconciles a reconstructed run root replayed over a refreshed parent's retained stream", async () => {
  const { f, parent } = await refreshedObservingParent();
  reconstructRoot(f, parent.envelope.runId);
  const report = await doctor(f);
  assert.equal(report.spanAuthority.state, "reconciled", JSON.stringify(report.spanAuthority));
});

it("reconciles span authority after a finished parent is cancelled while its member Retry waits", async () => {
  const { f, waiting } = await cancellableWaitingParent();
  assert.equal(command(f, "cancel", waiting).state, "applied");
  const cancelled = f.database.authority.runs.get(waiting.envelope.runId);
  assert.ok(cancelled?.lifecycle.state === "terminal" && cancelled.lifecycle.outcome === "cancelled");
  assert.deepEqual(parentEvidence(f, waiting.envelope.runId).filter(entry => entry === "span.ended:run"), ["span.ended:run", "span.ended:run"]);
  const report = await doctor(f);
  assert.equal(report.spanAuthority.state, "reconciled", JSON.stringify(report.spanAuthority));
});

it("degrades span authority for a run end after the terminal run span from the same claim", async () => {
  const { f, parent } = await finishedRevisedParent();
  await assertMalformedAfterTerminal(f, parent, { t: "span.ended", kind: "run", outcome: "done", claimGeneration: parent.claimGeneration });
});

it("degrades span authority for a later claim generation that no refresh issued", async () => {
  const { f, parent } = await finishedRevisedParent();
  await assertMalformedAfterTerminal(f, parent, { t: "span.ended", kind: "run", outcome: "done", claimGeneration: parent.claimGeneration + 1 });
});

it("degrades span authority for a claimed later generation after a refresh admission that never applied", async () => {
  const { f, parent, completedVersion } = await finishedRevisedParent();
  admitUnappliedRefresh(f, parent, completedVersion);
  await assertMalformedAfterTerminal(f, parent, { t: "span.ended", kind: "run", outcome: "done", claimGeneration: parent.claimGeneration + 1 },
    () => { recordClaimFact(f, parent); });
});

it.each([
  ["a run end from an unclaimed later generation", (run: RunRecord) => ({ t: "span.ended", kind: "run", outcome: "done", claimGeneration: run.claimGeneration + 1 })],
  ["a claimless run end that is not a cancellation", () => ({ t: "span.ended", kind: "run", outcome: "done" })],
  ["a claimless cancelled run end with no retained cancellation", () => ({ t: "span.ended", kind: "run", outcome: "cancelled" })],
])("degrades span authority for %s while a member Retry refresh waits", async (_title, late) => {
  const { f, waiting } = await cancellableWaitingParent();
  await assertMalformedAfterTerminal(f, waiting, late(waiting));
});

it("degrades span authority for an observation stamped before the claim of its generation", async () => {
  const { f, waiting } = await cancellableWaitingParent();
  assert.equal(claimFactCount(f, waiting.envelope.runId), waiting.claimGeneration);
  emitNative(f, waiting, memberObservation(f, waiting, waiting.claimGeneration + 1));
  recordClaimFact(f, waiting, new Date(f.clock.now().getTime() + 1000));
  assert.equal(claimFactCount(f, waiting.envelope.runId), waiting.claimGeneration + 1);
  assert.equal(parentEvidence(f, waiting.envelope.runId).at(-1), "data.observed");
  assertMalformedRun(await doctor(f), waiting.envelope.runId);
  assertMalformedRun(await doctorAuthorityStorage(f.profile.admission, doctorOptions(f), f.clock, undefined, undefined, true), waiting.envelope.runId);
});

it.each([
  ["a run end from the closed generation", (_f: Fixture, run: RunRecord) => ({ t: "span.ended", kind: "run", outcome: "done", claimGeneration: run.claimGeneration })],
  ["an observation from an unclaimed generation", (f: Fixture, run: RunRecord) => memberObservation(f, run, run.claimGeneration + 2)],
  ["a delegation join span without a retained step", (_f: Fixture, run: RunRecord) => ({ t: "span.started", kind: "task", name: "Members",
    spanPath: `${run.envelope.traceId}/members#join-${randomUUID()}`, parentSpanPath: run.envelope.traceId })],
  ["a root gate with no retained gate transition", () => ({ t: "gate.opened", gate: "review" })],
  ["a write fence with no retained fence", (_f: Fixture, run: RunRecord) => ({ t: "transaction.fenced", node: "members", taskId: plan1Contract.id,
    spanPath: `${run.envelope.traceId}/members#${String(run.claimGeneration + 1)}.1`, parentSpanPath: run.envelope.traceId })],
])("degrades span authority for %s after an authentic reopen", async (_title, late) => {
  const { f, waiting } = await cancellableWaitingParent();
  recordClaimFact(f, waiting);
  emitNative(f, waiting, memberObservation(f, waiting, waiting.claimGeneration + 1));
  assert.equal((await doctor(f)).spanAuthority.state, "reconciled");
  emitNative(f, waiting, late(f, waiting));
  publishLogFiles(f);
  assertMalformedRun(await doctor(f), waiting.envelope.runId);
});

it("degrades span authority for an observation from a released generation after its successor claim", async () => {
  const { f, waiting } = await cancellableWaitingParent();
  recordClaimFact(f, waiting);
  emitNative(f, waiting, memberObservation(f, waiting, waiting.claimGeneration + 1));
  assert.equal((await doctor(f)).spanAuthority.state, "reconciled");
  f.clock.advanceWall(1_000);
  recordClaimFact(f, waiting);
  f.clock.advanceWall(1_000);
  emitNative(f, waiting, memberObservation(f, waiting, waiting.claimGeneration + 1));
  publishLogFiles(f);
  assertMalformedRun(await doctor(f), waiting.envelope.runId);
});

it.each([
  ["worker", "$.payload.event.workerId", "fixture-other-worker"],
  ["failure", "$.payload.event.failureId", randomUUID()],
])("degrades span authority for a refreshed parent's run end with another %s identity", async (_identity, path, value) => {
  const { f, parent } = await refreshedObservingParent();
  rewriteLastRunEnd(f, parent.envelope.runId, path, value);
  assertMalformedRun(await doctor(f), parent.envelope.runId);
});

it("degrades span authority when a refresh admission keeps its outcome mirror but loses its audit row", async () => {
  const { f, parent } = await refreshedObservingParent();
  removeRefreshAudit(f, parent.envelope.runId);
  assertMalformedRun(await doctor(f), parent.envelope.runId);
});

it("reads no post-terminal evidence for readiness over finished runs with no later events", async () => {
  const { f } = await finishedRevisedParent();
  segmentReads.count = 0;
  await doctorAuthorityStorage(f.profile.admission, doctorOptions(f), f.clock, undefined, undefined, true);
  assert.equal(segmentReads.count, 0);
});
