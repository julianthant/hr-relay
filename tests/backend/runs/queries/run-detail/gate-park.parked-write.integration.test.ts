import assert from "node:assert/strict";
import { it } from "vitest";
import { z } from "zod";
import { runDetailView } from "../../../../../src/backend/runs/projections/read-model/run-detail-view.js";
import { serveRunProjection } from "../../../../../src/backend/runs/projections/served-run-projection.js";
import { LanePanelSchema } from "../../../../../src/backend/runs/queries/run-detail/read-lane.js";
import { createModelReplica } from "../../../../../src/backend/storage/sqlite/read-model/model-replica.js";
import { createReadModel, setRunViewFacts } from "../../../../../src/backend/storage/sqlite/read-model/read-model.js";
import { RunDetailWireSchema } from "../../../../../src/models/dashboard/run-detail.js";
import { detail, selection } from "../../../../support/fixtures/dashboard/run-wiring-logs-fixtures.js";
import { runViewSource } from "../../../../support/helpers/backend/run-view-source.js";
import { buildGateParkSection } from "../../../../../src/backend/runs/queries/run-detail/gate-park.js";
import type { RunDetailQueryDeps } from "../../../../../src/backend/runs/queries/run-detail-types.js";
import type { WorkerMemberView } from "../../../../../src/backend/runtime/workers/worker-pool.js";
import { ParkedWriteCheckResultSchema, type ParkedWriteCheckResult } from "../../../../../src/rules/commands/commands.js";
import { runClaim, RunRecordSchema } from "../../../../../src/models/run/record.js";
import { WorkerSlotRecordSchema, workerPoolMember } from "../../../../../src/models/run/worker-slot.js";
import { UcpathCreateTermination, UcpathCreateTerminationOutputSchema, ucpathTerminationIdempotencyKey } from "../../../../../src/models/systems/ucpath/create-termination.js";
import { UcpathStageTermination } from "../../../../../src/models/systems/ucpath/stage-termination.js";
import { UcpathTerminationTargetSchema } from "../../../../../src/models/ui/ucpath-smart-hr-termination.js";
import { deriveSchemaHash } from "../../../../../src/models/validation/schema-bound-value.js";
import { defineCanonicalInput } from "../../../../../src/models/workflow/canonical-input.js";
import { defineTaskContract } from "../../../../../src/models/task/task-contract.js";
import { STANDARD_WORKFLOW_ACTIONS } from "../../../../../src/models/workflow/presentation.js";
import { WorkflowIdSchema } from "../../../../../src/rules/identity/ids.js";
import { deriveWriteAuthorityReason, deriveIdempotencyKeyDigest, deriveWriteBindingProofDigest, WriteAttemptRecordSchema, WriteIntentRecordSchema } from "../../../../../src/rules/write-safety/write-safety.js";
import { flow } from "../../../../../src/workflow-kit/flow.js";
import { defineWorkflowDescriptor } from "../../../../../src/workflow-kit/workflow.js";
import { FIXTURE_PARKED_WRITE_INTENT } from "../../../../support/fixtures/dashboard/run-detail/gates-park.js";
import { runRecordOf, uuidOf } from "../../../../support/helpers/backend/dashboard-harness.js";

const target = UcpathTerminationTargetSchema.parse({ emplId: "10800000", expectedName: "Synthetic Person", emplRecord: "0",
  effectiveDate: "06/11/2026", template: "UC_VOL_TERM", reasonCode: "Resign - No Reason Given", lastDateWorked: "06/10/2026",
  initiatorComments: "Synthetic held check" });
const canonicalInput = defineCanonicalInput(UcpathTerminationTargetSchema, UcpathTerminationTargetSchema, [target]);
function terminationDescriptor(commit: typeof UcpathCreateTermination) {
  const graph = flow(UcpathTerminationTargetSchema).transaction("submit-write", { dependsOn: [],
    prepare: { uses: UcpathStageTermination, bind: ({ input }) => input },
    commit: { uses: commit, bind: ({ input }) => input },
    dryRun: "stop-after-prepare", probePolicy: "always", probeToFenceMaxMs: 30_000,
  }).build({ schema: UcpathCreateTerminationOutputSchema, dependsOn: ["submit-write"], derive: ({ outputs }) => outputs["submit-write"].output });
  return defineWorkflowDescriptor({ id: WorkflowIdSchema.parse("separations"), version: 1, contractFingerprint: "a".repeat(64),
    code: "sep", label: "Synthetic held check", icon: "ShieldCheck", category: "operations", canonicalInput, inputSubject: "eid",
    surface: { shape: "single" }, enqueue: "reject-active", actions: STANDARD_WORKFLOW_ACTIONS, surfaces: {}, details: [],
    identity: { matchKey: input => `eid:${input.emplId}` }, presentation: { title: () => "Synthetic held check" },
    scenarios: ["parked-check/read"], flow: graph });
}

const descriptor = terminationDescriptor(UcpathCreateTermination);

type Stale = "run" | "worker" | "intent";
type ParkedFixtureOptions = { readBack?: boolean; stale?: Stale; currentDescriptor?: typeof descriptor };

function parkedOccurrence(readBack: boolean) {
  const original = WriteIntentRecordSchema.parse(FIXTURE_PARKED_WRITE_INTENT);
  assert.ok(original.status === "parked" && original.bindingProof.kind === "subject-match");
  const template = runRecordOf({ seed: 1, workflow: descriptor.id, descriptor, version: 4, enqueuedAt: original.updatedAt,
    lifecycle: { state: "parked-write", writeIntentId: original.writeIntentId, intentGeneration: original.generation,
      parkedAt: original.updatedAt, code: "unknown", message: "Uncertain" } });
  const run = RunRecordSchema.parse({ ...template, input: { ...template.input, raw: target,
    parsed: { schemaHash: deriveSchemaHash(canonicalInput, "output"), value: target, protectedBindings: [] } } });
  const { runId, itemId, traceId, attempt: runAttempt } = run.envelope;
  const bindingProof = { ...original.bindingProof, runId, attempt: runAttempt, taskId: UcpathCreateTermination.id,
    afterPrepareSpanPath: `${traceId}/submit-write/prepare` };
  const idempotencyKey = ucpathTerminationIdempotencyKey(target);
  const authorityReason = deriveWriteAuthorityReason(readBack ? "post-click-verifier-unknown" : "post-fence-commit-exception", "exception", "Uncertain");
  const intent = WriteIntentRecordSchema.parse({ ...original, runId, runAttempt, itemId, workflowId: descriptor.id,
    taskId: UcpathCreateTermination.id, system: "ucpath", idempotencyKey, idempotencyKeyDigest: deriveIdempotencyKeyDigest("ucpath", idempotencyKey),
    bindingProof, bindingProofDigest: deriveWriteBindingProofDigest(bindingProof), authorityReason });
  assert.ok(intent.status === "parked");
  const attempt = WriteAttemptRecordSchema.parse({ writeAttemptId: intent.currentAttemptId, writeIntentId: intent.writeIntentId,
    generation: intent.generation, runId, runAttempt, leaseId: intent.bindingProof.leaseId, bindingProof: intent.bindingProof,
    bindingProofDigest: intent.bindingProofDigest, fencedAt: intent.fencedAt, recordedAt: intent.updatedAt,
    outcome: { state: "parked", code: intent.parkedCode, message: intent.message, authorityReason } });
  return { run, intent, attempt };
}

function parkedFixture({ readBack = false, stale, currentDescriptor = descriptor }: ParkedFixtureOptions = {}) {
  const { run, intent, attempt } = parkedOccurrence(readBack);
  const { runId, traceId, attempt: runAttempt } = run.envelope;
  const at = intent.updatedAt;
  const event = { schemaVersion: 1, eventId: uuidOf(9801), workflow: descriptor.id, scope: { kind: "run", runId },
    occurredAt: at, recordedAt: at, retentionDate: at.slice(0, 10), source: { kind: "native" }, cursor: 7,
    payload: { kind: "write-parked", workflow: descriptor.id, runId, attempt: runAttempt, traceId, nodeId: "submit-write",
      writeIntentId: intent.writeIntentId, generation: intent.generation } };
  const slot = WorkerSlotRecordSchema.parse({ workerId: "separations-worker-1", workflow: descriptor.id, ordinal: 1, poolIndex: 1,
    paused: false, retiredAt: null, createdAt: at, updatedAt: at });
  const worker: WorkerMemberView = { member: workerPoolMember(slot), lifetimeId: uuidOf(9802), version: 3,
    state: stale === "worker" ? "exited" : "running", directive: "run", pid: undefined, startedAt: at,
    activity: undefined, browsers: [], exit: undefined, held: undefined };
  const checks: ParkedWriteCheckResult[] = [];
  const live = { evidence: true, attempt, workers: [worker], rows: [run], slot, checks };
  const source = runViewSource(live.rows), history = runViewSource(live.rows);
  const read = <T>(table: Parameters<typeof source.readTable>[0], value: T) => {
    source.readTable(table);
    return value;
  };
  const deps = {
    runReader: { read: () => read("runs", { state: "present", run }), list: () => read("runs", [run]), withRunTreeSnapshot: <T>(read: () => T) => read() },
    projection: { runFold: () => undefined, runLogSnapshot: () => ({ entries: [] }) },
    authority: { getWriteIntent: () => {
      history.readTable("write_intents");
      return intent;
    } },
    workerMembers: () => live.workers,
    authorityIdentity: { installationId: uuidOf(9803), profileId: uuidOf(9804) },
    timeline: { withReadSnapshot: <T>(read: () => T) => read(), highWaterMark: () => 7, page: () => read("run_evidence", live.evidence ? [event] : []) },
    descriptors: { resolve: () => currentDescriptor },
    canonical: { descriptors: { resolve: () => currentDescriptor }, database: { authority: {
      runs: { listByWorker: (id: string) => read("runs", live.rows.filter(row => runClaim(row)?.workerId === id)),
        get: () => read("runs", stale === "run" ? { ...run, version: run.version + 1 } : run) },
      writeIntents: { get: () => read("write_intents", stale === "intent" ? { ...intent, version: intent.version + 1 } : intent) },
      writeAttempts: { get: () => read("write_attempts", live.attempt) }, workerSlots: { list: () => read("worker_slots", [live.slot]) },
      commandAudits: { parkedWriteChecks: () => read("command_audits", checks).map(result => ({
        request: { type: "check-parked-write", requestedBy: result.requestedBy, source: "run-detail",
          commandId: result.commandId, target: result.target }, parkedWriteCheck: { result },
      })) },
    } } },
  } as unknown as RunDetailQueryDeps;
  return { run, runId, deps, live, worker, event, intent, source, history };
}

function parkedSection(options: ParkedFixtureOptions = {}) {
  const { deps, runId, source, history } = parkedFixture(options);
  const tables = new Set<string>();
  const record = (table: string) => { tables.add(table); };
  const response = source.database.changes.observeReads(record, () =>
    history.database.changes.observeReads(record, () => buildGateParkSection(deps, runId, "parked-write")));
  assert.ok(tables.has("write_intents"));
  assert.ok(response.section === "parked-write");
  return response.payload;
}

it("serves the held check with exact worker and occurrence bindings and retains the typed resolution choices", () => {
  const payload = parkedSection();
  assert.ok(payload.check?.state === "available");
  assert.equal(payload.check.target.workerId, "separations-worker-1");
  assert.equal(payload.check.target.lifetimeId, uuidOf(9802));
  assert.equal(payload.check.target.expectedVersion, 3);
  assert.equal(payload.check.target.runVersion, 4);
  assert.equal(payload.check.target.writeIntentId, payload.writeIntentId);
  assert.equal(payload.check.target.intentGeneration, payload.generation);
  assert.notEqual(payload.check.target.occurrenceKeyDigest, payload.idempotencyKeyDigest);
  assert.deepEqual(payload.decision?.options.map(option => option.send), [
    { via: "action", actionKey: "check-parked-write" },
    { via: "action", actionKey: "recheck-write" },
    { via: "action", actionKey: "resolve-write-absent" },
  ]);
  const held = payload.actions.find(action => action.key === "check-parked-write");
  assert.ok(held?.kind === "command" && held.command === "check-parked-write");
  assert.deepEqual(held.checkTarget, payload.check.target);
  assert.equal(held.writeTarget?.occurrenceKeyDigest, payload.check.target.occurrenceKeyDigest);
  assert.equal(held.confirm?.body, "Submits nothing; the write stays parked.");
});

it.each(["run", "worker", "intent"] as const)("withdraws the held check when the %s is stale", stale => {
  const payload = parkedSection({ stale });
  assert.deepEqual(payload.check, { state: "unavailable", code: "PARKED_CHECK_UNAVAILABLE" });
  assert.deepEqual(payload.actions.map(action => action.key), ["recheck-write", "resolve-write-absent"]);
  assert.deepEqual(payload.decision?.options.map(option => option.id), ["saved", "not-saved"]);
});

it("binds read-back and confirmed absence to separate actions after a failed read-back", () => {
  const payload = parkedSection({ readBack: true, stale: "worker" });
  assert.deepEqual(payload.actions.map(action => action.key), ["recheck-write", "read-back-check-again", "resolve-write-absent", "fail-read-back"]);
  assert.equal(payload.decision?.title, "Termination saved, but the read-back failed");
  assert.deepEqual(payload.decision?.options.map(option => [option.label, option.send]), [
    ["Check again", { via: "action", actionKey: "read-back-check-again" }],
    ["Checked by hand, continue", { via: "action", actionKey: "recheck-write" }],
    ["Withdrawn in UCPath, file again", { via: "action", actionKey: "resolve-write-absent" }],
    ["Mark as failed", { via: "action", actionKey: "fail-read-back" }],
  ]);
});

it("keeps the held read and evidence available when launch admission blocks every queued resolution", () => {
  const { __sealed: _sealed, ...commit } = UcpathCreateTermination;
  const currentDescriptor = terminationDescriptor(defineTaskContract({ ...commit,
    launch: { state: "preview-only", reason: "The fixture cannot verify a live save.", stopPoint: "Stops before Save." } }));
  const before = parkedSection({ readBack: true });
  const held = parkedSection({ readBack: true, currentDescriptor });
  assert.ok(before.check?.state === "available" && before.native !== undefined);
  assert.deepEqual(held.check, before.check);
  assert.deepEqual(held.native, before.native);
  assert.deepEqual(held.subject, before.subject);
  assert.deepEqual(held.actions, before.actions.filter(action => action.key === "check-parked-write"));
  assert.deepEqual(held.actions.map(action => action.key), ["check-parked-write"]);
  assert.deepEqual(held.decision?.options.map(option => option.id), ["check-again"]);
});

function pinnedParkedPanel() {
  const fixture = parkedFixture();
  const { run, runId, deps, live } = fixture;
  const { database, entries } = fixture.source;
  const host = createReadModel(request => replica.request(request));
  const runView = runDetailView({ deps, update(facts) { live.workers = facts.workers; }, forRun: () => deps },
    () => serveRunProjection(RunDetailWireSchema, { ...detail(selection(runId)), availableSections: ["logs", "parked-write"] }, run));
  const replica = createModelReplica({ database, history: fixture.history.database, runView, emit: host.publish });
  const key = `run-panel:${runId}` as const;
  const signal = new AbortController().signal;
  const current = () => {
    for (let index = 0; index < 10; index++) if (!replica.step()) break;
    const body = host.readModel.body(key);
    assert.equal(body?.seq, entries.length);
    const reply = z.object({ state: z.literal("served"), body: z.string() }).parse(JSON.parse(body?.body ?? "null"));
    const panel = LanePanelSchema.parse(JSON.parse(reply.body));
    assert.equal(panel.logsPosition, 7);
    const section = panel.sections.find(row => row.section === "parked-write");
    assert.ok(section?.section === "parked-write");
    return section.payload;
  };
  const open = async (member: WorkerMemberView) => {
    setRunViewFacts(host.readModel, JSON.stringify({ operatorName: "", workers: [member] }));
    const pending = host.readModel.open(key, signal);
    const panel = current();
    await pending;
    return panel;
  };
  return { ...fixture, current, open, entries };
}

it("rejects a parked intent fallback when only native reads are observed", () => {
  const { source, deps, runId } = parkedFixture();
  const tables = new Set<string>();
  const render = () => buildGateParkSection(deps, runId, "parked-write");
  assert.throws(() => source.database.changes.observeReads(table => tables.add(table), render), /fixture-authority-read-outside-render/);
  assert.deepEqual([...tables], ["runs"]);
});

it("renders new evidence, worker eligibility and attempt decisions on the same pinned panel", async () => {
  const { live, runId, worker, event, entries, open, current } = pinnedParkedPanel();
  live.evidence = false;
  const initial = await open(worker);
  assert.equal(initial.native, undefined);
  assert.equal(initial.check?.state, "unavailable");
  live.evidence = true;
  entries.push({ seq: 1, table: "run_evidence", op: "insert", rowKey: [event.cursor], keys: [`run:${runId}`] });
  const recorded = current();
  assert.equal(recorded.native?.eventId, event.eventId);
  assert.equal(recorded.check?.state, "available");
  const stopped = await open({ ...worker, state: "exited" });
  assert.equal(stopped.check?.state, "unavailable");
  assert.ok(!stopped.actions.some(action => action.key === "check-parked-write"));
  live.attempt = parkedOccurrence(true).attempt;
  entries.push({ seq: 2, table: "write_attempts", op: "update", rowKey: [live.attempt.writeAttemptId], keys: [`run:${runId}`] });
  assert.equal(current().decision?.title, "Termination saved, but the read-back failed");
});

async function auditCommit() {
  const { live, worker, intent, entries, open, current } = pinnedParkedPanel();
  const before = await open(worker);
  assert.ok(before.check?.state === "available");
  assert.equal(before.lastCheck, undefined);
  const result = ParkedWriteCheckResultSchema.parse({
    commandId: uuidOf(9810), requestedBy: "local-operator", observedAt: intent.updatedAt,
    target: { ...before.check.target, occurrenceKeyDigest: intent.idempotencyKeyDigest },
    held: true, state: "unknown", code: "PARKED_CHECK_UNKNOWN", provenance: "not-observed", evidenceDigest: "b".repeat(64),
  });
  live.checks.push(result);
  entries.push({ seq: 1, table: "command_audits", op: "insert", rowKey: [uuidOf(9811)], keys: [`command:${result.commandId}`] });
  assert.deepEqual(current().lastCheck, { ...result, target: before.check.target });
}

async function workerChange(retire: boolean) {
  const { live, worker, entries, open, current } = pinnedParkedPanel();
  const { workerId, createdAt: at } = live.slot;
  const peer = runRecordOf({ seed: 2, workflow: descriptor.id, descriptor, enqueuedAt: at });
  live.rows.push(peer);
  const before = await open(worker);
  assert.ok(before.check?.state === "available");
  const checkAction = (panel: typeof before) => panel.actions.find(action => action.key === "check-parked-write");
  const action = checkAction(before);
  assert.ok(action?.kind === "command" && action.command === "check-parked-write");
  assert.deepEqual(action.checkTarget, before.check.target);
  const unavailable = () => {
    const panel = current();
    assert.deepEqual(panel.check, { state: "unavailable", code: "PARKED_CHECK_UNAVAILABLE" });
    assert.equal(checkAction(panel), undefined);
  };
  if (retire) {
    live.slot = { ...live.slot, retiredAt: at };
    entries.push({ seq: 1, table: "worker_slots", op: "update", rowKey: [workerId], keys: [] });
    unavailable();
    return;
  }
  const peerChange = (seq: number) => entries.push({ seq, table: "runs", op: "update",
    rowKey: [peer.envelope.runId], keys: [`run:${peer.envelope.runId}`] });
  live.rows[1] = RunRecordSchema.parse({ ...peer, version: 2, claimGeneration: 1,
    lifecycle: { state: "claimed", workerId, claimedAt: at, heartbeatAt: at } });
  peerChange(1);
  unavailable();
  live.rows[1] = RunRecordSchema.parse({ ...peer, version: 3, claimGeneration: 1 });
  peerChange(2);
  const released = current();
  assert.deepEqual(released.check, before.check);
  assert.deepEqual(checkAction(released), action);
  live.slot = { ...live.slot, retiredAt: at };
  entries.push({ seq: 3, table: "worker_slots", op: "update", rowKey: [workerId], keys: [] });
  unavailable();
}

it.each([
  ["a matching command-only audit", auditCommit],
  ["slot retirement", () => workerChange(true)],
  ["a competing claim and release", () => workerChange(false)],
] as const)("refreshes the pinned parked check for %s", async (_name, exercise) => { await exercise(); });
