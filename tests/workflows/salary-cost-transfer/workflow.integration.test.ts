import { SctRunProof, SctSubmissionProof, SctTarget } from "../../../src/models/ui/ucpath-salary-cost-transfer.js";
import { CreateSctRedistribution, SaveSctDraft, SubmitSct } from "../../../src/models/systems/ucpath/save-sct-phase.js";
import { deriveSchemaHash } from "../../../src/models/validation/schema-bound-value.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createCommandKernel } from "../../../src/backend/runs/commands/command-kernel.js";
import { createWriteResolutionExecutor } from "../../../src/backend/runtime/writes/write-recovery.js";
import { createWriteSequencer } from "../../../src/backend/runtime/writes/write-sequencer.js";
import { taskStoreRegistry } from "../../../src/backend/app/registries/task-registry.js";
import { createTimelineEmitter } from "../../../src/backend/storage/events/timeline-emitter.js";
import { createNoteTimelineWriter } from "../../../src/backend/storage/events/note-timeline-writer.js";
import type { RunRecord } from "../../../src/models/run/record.js";
import type { Clock } from "../../../src/rules/time/clock.js";
import { NO_INTAKE_PROJECTIONS, UNSTORED_CONFIG_IDENTITY, UNWIRED_INTAKE_PARSER } from "../../support/fixtures/intake-kernel-seams.js";
import { testRunContinuation, testRunLifecycle, testRunService, testWorkerLifetime } from "../../support/fixtures/run-lifecycle-fixtures.js";
import { unusedWorkerPool } from "../../support/helpers/backend/unused-worker-pool.js";
import { AuthorityDatabase } from "../../support/helpers/synthetic-storage-admission.js";
import { registerBoundFixtureWorker } from "../../support/helpers/synthetic-database-admission.js";
import { afterEach, expect, it } from "vitest";
import { SCT_INPUT_EXAMPLE } from "../../../src/models/workflows/salary-cost-transfer/input.js";
import { descriptorRuntimeNodes } from "../../../src/workflow-kit/workflow.js";
import { syntheticTransferDescriptor as descriptor, sctDriver, sctRemote, sctReopenedReadAt } from "../../support/fixtures/salary-cost-transfer/driver.js";
import { transferExecutorDescriptor, transferStores } from "../../support/fixtures/salary-cost-transfer/executor.js";
import { retainedTransfer } from "../../support/fixtures/salary-cost-transfer/retained.js";
import { canonicalChildExecution } from "../../support/helpers/backend/canonical-child-execution.js";
import { createReferenceCheckWriteWorld } from "../../support/helpers/backend/reference-check-write-world.js";
import { ManualScheduler, recordingLogger, sessionFactoryHarness, sessionManagerFor } from "../../support/helpers/phase1f-executor-harness.js";

const world = createReferenceCheckWriteWorld(transferStores);
afterEach(world.cleanup);
const resolveDescriptor = (id: string) => id === descriptor.id ? descriptor : undefined;
type DriverOptions = NonNullable<Parameters<typeof sctDriver>[0]>;
async function fixture(options?: DriverOptions, remote = sctRemote(), selected = transferExecutorDescriptor) {
  const { driver, events } = sctDriver(options, remote);
  const h = await world.fixture(selected, sessionFactoryHarness({ ucpath: () => driver }));
  const run = async (dryRun = false) => {
    const queued = selected === descriptor && !dryRun ? retainedTransfer(h) : h.start(SCT_INPUT_EXAMPLE, [], dryRun);
    const settled = await h.execute(queued);
    const id = settled.envelope.runId, db = h.database.authority;
    return { settled, failures: db.failures.listByRun(id).map(f => f.summary), intents: db.writeIntents.listByRun(id), result: db.runResults.get(id)?.result.value };
  };
  return { h, run, events, remote };
}
function retainedFixture(options?: DriverOptions, remote = sctRemote()) {
  return fixture(options, remote, descriptor);
}
it.each([
  ["readJobSummary", "job", "Job Summary"],
  ["readSalaryCostTransferPayroll", "payroll", "Payroll lookup"],
] as const)("keeps a %s timeout out of the stored transfer failure", async (method, nodeId, label) => {
  const { driver } = sctDriver();
  const timeout = async () => {
    throw new Error("Timeout waiting for locator 00012345 for employee 10000001 Zia");
  };
  const h = await world.fixture(descriptor, sessionFactoryHarness({ ucpath: () => ({ ...driver, [method]: timeout }) }));
  const run = await h.execute(h.start(SCT_INPUT_EXAMPLE, [], true));
  expect(run.lifecycle).toMatchObject({ state: "terminal", outcome: "failed" });
  const failures = h.database.authority.failures.listByRun(run.envelope.runId);
  expect(failures).toHaveLength(1);
  expect(failures[0]).toMatchObject({ nodeId, code: "UNEXPECTED_PAGE_STATE", debug: { causes: [] } });
  expect(failures[0].summary).toContain(label);
  expect(JSON.stringify(failures)).not.toMatch(/00012345|10000001|Zia|Timeout waiting for locator/u);
  expect(h.database.authority.writeIntents.listByRun(run.envelope.runId)).toEqual([]);
});

it("salary-cost-transfer/preview — selects payroll without probing or creating a draft", async () => {
  const f = await fixture();
  const result = await f.run(true);
  expect(result.failures).toEqual([]);
  expect(f.events).toEqual(["payroll"]);
  expect(result.intents).toEqual([]);
});
it("salary-cost-transfer/submitted — protects each phase and verifies Pending approval", async () => {
  const f = await fixture();
  const result = await f.run();
  expect(result.failures).toEqual([]);
  expect(result.result).toEqual({ state: "submitted", transactionId: "SCT900001", approval: "Pending" });
  expect(result.intents).toHaveLength(4);
  const again = await f.run();
  expect(f.events.filter(event => event === "payroll")).toHaveLength(2);
  expect(again.failures).toEqual([]);
  expect(again.result).toEqual(result.result);
  expect(f.events.filter(e => e.startsWith("commit-"))).toEqual(["commit-draft", "commit-run", "commit-validate", "commit-submit"]);
});
it("refuses a changed payroll row before reusing the prior draft for Run", async () => {
  const f = await retainedFixture({ rowDrift: true });
  expect((await f.run()).failures).toEqual([]);
  const before = f.events.length;
  const again = await f.run();
  expect(again.settled.lifecycle).toMatchObject({ state: "terminal", outcome: "failed" });
  expect(again.failures.join(" ")).toContain("ucpath/save-sct-draft retained proof does not match the current request");
  expect(again.intents).toEqual([]);
  expect(f.events.slice(before)).toEqual(["payroll"]);
});
it.each(["draft", "run", "validate", "submit"] as const)("parks a lost %s response without a second action", async lost => {
  const f = await fixture({ lost });
  const result = await f.run();
  expect(result.settled.lifecycle.state).toBe("parked-write");
  expect(f.events.filter(e => e === "commit-" + lost)).toHaveLength(1);
  expect(result.intents.filter(i => i.status === "parked")).toHaveLength(1);
  const held = resolveWrite(f.h.database, f.h.clock, result.settled, "resolve-write-absent");
  assert.ok(held.state === "rejected" && held.code === "policy-refused");
  expect(held.message).toContain("empty search");
  expect(f.h.current(result.settled)).toEqual(result.settled);
  expect(f.h.database.authority.writeIntents.listByRun(result.settled.envelope.runId)).toEqual(result.intents);
  await expect(f.run()).rejects.toThrow(/active-run-exists/u);
});
it.each(["wrongPerson", "wrongRecord"] as const)("refuses %s before Save", async key => {
  const f = await fixture({ [key]: true });
  const result = await f.run();
  expect(result.failures.length).toBeGreaterThan(0);
  expect(f.events).not.toContain("commit-draft");
});
it("parks a conflicting verification without starting redistribution", async () => {
  const f = await fixture({ mismatch: true });
  const result = await f.run();
  expect(result.settled.lifecycle.state).toBe("parked-write");
  expect(f.events).not.toContain("commit-run");
});
it("cancels before acquiring the payroll session", async () => {
  const f = await fixture();
  const pending = f.h.start(SCT_INPUT_EXAMPLE, []);
  f.h.cancel(pending);
  expect(f.h.current(pending).lifecycle).toMatchObject({ state: "terminal", outcome: "cancelled" });
  expect(f.events).toEqual([]);
});

it("cancels after the confirmed draft and reuses it on a new run with the same target", async () => {
  let beforeRunFence: (() => void) | undefined;
  const f = await retainedFixture({ onStage: phase => { if (phase === "run") beforeRunFence?.(); } });
  const pending = retainedTransfer(f.h);
  const writes = f.h.database.authority.writeIntents;
  const id = pending.envelope.runId;
  beforeRunFence = () => {
    const [draft] = writes.listByRun(id);
    assert.ok(draft?.status === "committed" && draft.taskId === SaveSctDraft.id);
    expect(writes.getPublication(draft.writeIntentId)).toBeDefined();
    expect(f.h.cancel(pending).state).toBe("applied");
  };
  const cancelled = await f.h.execute(pending);
  expect(cancelled.lifecycle).toMatchObject({ state: "terminal", outcome: "cancelled" });
  expect(f.events).toEqual(["payroll", "probe-draft", "stage-draft", "commit-draft", "probe-draft", "probe-run", "stage-run"]);
  expect(writes.countDryRunEvidenceByRun(id)).toEqual({ writeIntents: 1, writeAttempts: 1, confirmedOperations: 1 });
  const [draft] = writes.listByRun(id);
  assert.ok(draft?.status === "committed");
  const publication = writes.getPublication(draft.writeIntentId);
  const offset = f.events.length;

  beforeRunFence = undefined;
  const restarted = await f.run();
  expect(restarted.settled.lifecycle).toMatchObject({ state: "terminal", outcome: "done" });
  expect(f.events.slice(offset)).toEqual(["payroll",
    "probe-run", "stage-run", "commit-run", "probe-run",
    "probe-validate", "stage-validate", "commit-validate", "probe-validate",
    "probe-submit", "stage-submit", "commit-submit", "probe-submit"]);
  expect(writes.countDryRunEvidenceByRun(restarted.settled.envelope.runId)).toEqual({
    writeIntents: 3, writeAttempts: 3, confirmedOperations: 3,
  });
  expect(writes.get(draft.writeIntentId)).toEqual(draft);
  expect(writes.getPublication(draft.writeIntentId)).toEqual(publication);
});

it("cancels a run without resolving the parked Submit or losing its attempt", async () => {
  const f = await fixture({ lost: "submit" });
  const { settled, intents } = await f.run();
  assert.ok(settled.lifecycle.state === "parked-write");
  const before = [...f.events];
  const writes = f.h.database.authority.writeIntents;
  const id = settled.envelope.runId;
  expect(f.h.cancel(settled)).toMatchObject({ state: "applied" });
  expect(f.h.current(settled).lifecycle).toMatchObject({ state: "terminal", outcome: "cancelled" });
  expect(writes.listByRun(id)).toEqual(intents);
  expect(writes.countDryRunEvidenceByRun(id)).toEqual({ writeIntents: 4, writeAttempts: 4, confirmedOperations: 3 });
  expect(f.events).toEqual(before);
});

function resolveWrite(database: AuthorityDatabase, clock: Clock, parked: RunRecord, type: "recheck-write" | "resolve-write-absent" | "check") {
  assert.ok(parked.lifecycle.state === "parked-write");
  const intent = database.authority.writeIntents.get(parked.lifecycle.writeIntentId);
  assert.ok(intent?.status === "parked");
  const selected = [descriptor, transferExecutorDescriptor].find(candidate => candidate.contractFingerprint === parked.envelope.contractFingerprint);
  assert.ok(selected);
  const descriptors = { resolve: (id: string) => id === selected.id ? selected : undefined };
  const ids = { uuid: randomUUID };
  const kernel = createCommandKernel({
    authority: database, lifecycle: testRunService(database, clock), clock, ids, appVersion: "0.1.0",
    descriptors, configIdentity: UNSTORED_CONFIG_IDENTITY, intakeParser: UNWIRED_INTAKE_PARSER,
    intakeProjections: NO_INTAKE_PROJECTIONS, workerRuntime: { pool: unusedWorkerPool() },
    writeResolution: createWriteResolutionExecutor({ ids, descriptors,
      continuation: testRunContinuation(database, clock) }),
  });
  return kernel.execute({
    commandId: randomUUID(), requestedAt: clock.now().toISOString(), requestedBy: "local-operator",
    source: "dashboard", family: "run", type: type === "check" ? "recheck-write" : type,
    target: { runId: parked.envelope.runId, expectedVersion: parked.version, writeIntentId: intent.writeIntentId,
      intentGeneration: intent.generation, writeAttemptId: intent.currentAttemptId, bindingProofDigest: intent.bindingProofDigest },
    payload: { occurrenceKeyDigest: intent.idempotencyKeyDigest, ...(type === "recheck-write" ? { operatorConfirmedSaved: true } : {}) },
  });
}

it("keeps a matching read parked until the operator answers Saved", async () => {
  const f = await fixture({ lost: "draft" });
  const { settled } = await f.run();
  const before = f.events.length;
  expect(resolveWrite(f.h.database, f.h.clock, settled, "check").state).toBe("applied");
  const checked = await f.h.execute(settled);
  expect(checked.lifecycle.state).toBe("parked-write");
  expect(f.events.slice(before)).toEqual(["probe-draft"]);
  expect(f.h.database.authority.writeIntents.countDryRunEvidenceByRun(settled.envelope.runId))
    .toEqual({ writeIntents: 1, writeAttempts: 1, confirmedOperations: 0 });
});

it("rechecks an interrupted Save against the saved draft without repeating it", async () => {
  const f = await fixture({ lost: "draft" });
  const { settled } = await f.run();
  expect(resolveWrite(f.h.database, f.h.clock, settled, "recheck-write").state).toBe("applied");
  const recovered = await f.h.execute(settled);
  expect(recovered.lifecycle).toMatchObject({ state: "terminal", outcome: "done" });
  expect(f.events.filter(e => e.startsWith("commit-"))).toEqual(["commit-draft", "commit-run", "commit-validate", "commit-submit"]);
});

it("holds a lost Save after an empty recheck without admitting another action", async () => {
  const f = await fixture({ lost: "draft", emptyRecheck: true });
  const { settled, intents } = await f.run();
  expect(resolveWrite(f.h.database, f.h.clock, settled, "recheck-write").state).toBe("applied");
  const held = await f.h.execute(settled);
  expect(held.lifecycle.state).toBe("parked-write");
  const parked = intents.find(intent => intent.status === "parked");
  assert.ok(parked);
  expect(f.h.database.authority.writeIntents.listByRun(settled.envelope.runId)).toMatchObject([{
    status: "parked", writeIntentId: parked.writeIntentId, generation: parked.generation, currentAttemptId: parked.currentAttemptId,
    bindingProofDigest: parked.bindingProofDigest,
  }]);
  expect(f.events.filter(event => event.startsWith("commit-"))).toEqual(["commit-draft"]);
  expect(f.events.at(-1)).toBe("probe-draft");
});

async function recheckAfterReopen(
  f: Awaited<ReturnType<typeof fixture>>,
  { settled, intents }: Awaited<ReturnType<typeof f.run>>,
  options: DriverOptions = {},
) {
  const { database, clock, path } = f.h;
  const { workerId } = testWorkerLifetime(database, descriptor.id, 1);
  const id = settled.envelope.runId;
  const before = [...f.events];
  const { writeIntents, writeAttempts } = database.authority;
  const original = intents.map(({ writeIntentId }) => ({
    writeIntentId, attempts: writeAttempts.listByIntent(writeIntentId), publication: writeIntents.getPublication(writeIntentId),
  }));
  const draft = intents.find(intent => intent.taskId === SaveSctDraft.id);
  assert.ok(draft?.status === "parked" || draft?.status === "committed");
  const attempt = original.find(item => item.writeIntentId === draft.writeIntentId)?.attempts
    .find(attempt => attempt.writeAttemptId === draft.currentAttemptId);
  assert.ok(attempt);
  const reader = sctDriver({ ...options, reopened: true,
    draftAttempt: { generation: attempt.generation, bindingProofDigest: attempt.bindingProofDigest },
  }, f.remote);
  const sessions = await sessionManagerFor(sessionFactoryHarness({ ucpath: () => reader.driver }), clock);
  f.h.closeDatabase();
  const reopened = AuthorityDatabase.open({ path, busyTimeoutMs: 250, migrationOwner: "transfer-recheck" }, { clock });
  try {
    registerBoundFixtureWorker({ database: reopened, path, workerId, clock });
    expect(reopened.authority.runs.get(id)).toEqual(settled);
    expect(reopened.authority.writeIntents.listByRun(id)).toEqual(intents);
    const restoredWrites = reopened.authority.writeIntents;
    for (const item of original) expect(restoredWrites.getPublication(item.writeIntentId)).toEqual(item.publication);
    expect(resolveWrite(reopened, clock, settled, "recheck-write").state).toBe("applied");
    const { run } = await reopenedExecutor(reopened, clock, path, sessions).execute(settled, new AbortController().signal);
    expect(f.events).toEqual(before);
    for (const item of original) {
      expect(reopened.authority.writeAttempts.listByIntent(item.writeIntentId)).toEqual(item.attempts);
      if (item.publication !== undefined) expect(restoredWrites.getPublication(item.writeIntentId)).toEqual(item.publication);
    }
    assert.ok(settled.lifecycle.state === "parked-write");
    return {
      run, events: reader.events, intents: restoredWrites.listByRun(id),
      counts: restoredWrites.countDryRunEvidenceByRun(id),
      recheckedPublication: restoredWrites.getPublication(settled.lifecycle.writeIntentId),
    };
  } finally {
    await sessions.closeAll("worker-stop");
    reopened.close();
  }
}

function reopenedExecutor(database: AuthorityDatabase, clock: Parameters<typeof sessionManagerFor>[1], path: string,
  sessions: Awaited<ReturnType<typeof sessionManagerFor>>) {
  const emitter = createTimelineEmitter({ repository: database.authority.timelineEvents, clock });
  const lifecycle = testRunLifecycle(database, clock);
  const deps = { lifecycle, descriptor, stores: taskStoreRegistry, authority: database, sessions, emitter, clock,
    ids: { uuid: randomUUID }, scheduler: new ManualScheduler(clock), taskDeadlineMs: 60_000, log: recordingLogger().log };
  const writeSequencer = createWriteSequencer({ ...deps, operator: "local-operator" });
  return canonicalChildExecution({ ...deps, writeSequencer,
    taskNotes: createNoteTimelineWriter({ repository: database.authority.timelineEvents, clock }),
    providers: { adapters: {}, configSnapshots: database.authority.configSnapshots, idFactory: { next: randomUUID } },
  }, database, path, resolveDescriptor);
}

const phases = ["draft", "run", "validate", "submit"] as const;

it("recovers an interrupted Save after reopening with the original saved draft", async () => {
  const f = await retainedFixture({ lost: "draft" });
  const initial = await f.run();
  const [parked] = initial.intents;
  assert.ok(parked?.status === "parked" && parked.taskId === SaveSctDraft.id);
  const recovered = await recheckAfterReopen(f, initial);
  expect(recovered.run?.lifecycle).toMatchObject({ state: "terminal", outcome: "done" });
  expect(recovered.events).toEqual(["probe-draft", ...phases.slice(1).flatMap(phase =>
    ["probe-" + phase, "stage-" + phase, "commit-" + phase, "probe-" + phase])]);
  expect(recovered.counts).toEqual({ writeIntents: 4, writeAttempts: 4, confirmedOperations: 4 });
  expect(recovered.recheckedPublication?.ledger.proofSource).toBe("operator-attestation");
  expect(recovered.intents.find(intent => intent.writeIntentId === parked.writeIntentId)).toMatchObject({
    status: "committed", currentAttemptId: parked.currentAttemptId, generation: parked.generation,
    bindingProofDigest: parked.bindingProofDigest, completionProof: { value: { draftId: "SCT900001", observedAt: sctReopenedReadAt } },
  });
});

it.each(["a replaced draft ID", "stale saved membership"] as const)("keeps Save parked after reopening with %s", async change => {
  const f = await retainedFixture({ lost: "draft" });
  const initial = await f.run();
  const [parked] = initial.intents;
  assert.ok(parked?.status === "parked" && parked.taskId === SaveSctDraft.id);
  expect(f.events.filter(event => event.startsWith("commit-"))).toEqual(["commit-draft"]);
  const record = f.remote.savedDraft?.record;
  const search = structuredClone(f.remote.payroll);
  if (change === "a replaced draft ID") {
    f.remote.draft.draftId = "SCT900002";
  } else if (record !== undefined) {
    const [earned, retro] = record.payroll.rows;
    assert.notEqual(earned.payEndDate, retro.payEndDate);
    [earned.payEndDate, retro.payEndDate] = [retro.payEndDate, earned.payEndDate];
  }
  expect(f.remote.saved.has("draft")).toBe(true);
  expect(f.remote.payroll).toEqual(search);

  const held = await recheckAfterReopen(f, initial);
  expect(held.run?.lifecycle).toMatchObject({ state: "parked-write", writeIntentId: parked.writeIntentId });
  assert.ok(record);
  expect(held.events).toEqual(["probe-draft"]);
  expect(held.counts).toEqual({ writeIntents: 1, writeAttempts: 1, confirmedOperations: 0 });
  expect(held.recheckedPublication).toBeUndefined();
  const [retained] = held.intents;
  assert.ok(retained?.status === "parked" && retained.recheck === undefined);
  expect(held.intents).toMatchObject([{
    writeIntentId: parked.writeIntentId, currentAttemptId: parked.currentAttemptId,
    generation: parked.generation, bindingProofDigest: parked.bindingProofDigest,
  }]);
});

function groupBothPayrollMembers() {
  const remote = sctRemote();
  const [first, second] = remote.groups;
  first.members.push(...second.members);
  first.memberCount += second.memberCount;
  remote.groups.pop();
  remote.groupCount = remote.groups.length;
  remote.validation.choices.pop();
  return remote;
}

function swapMemberPeriods([first, second]: { payEndDate: string }[]) {
  assert.notEqual(first.payEndDate, second.payEndDate);
  [first.payEndDate, second.payEndDate] = [second.payEndDate, first.payEndDate];
}

function swapObservedPeriods(remote: ReturnType<typeof sctRemote>) {
  swapMemberPeriods(remote.groups[0].members);
}

it.each(["initial", "reopened"] as const)("keeps Run parked on a same-group member-period swap in the %s observation", async observation => {
  const remote = groupBothPayrollMembers();
  const observedGroups = remote.groups.map(({ groupId, members }) => ({ groupId, members: structuredClone(members) }));
  if (observation === "initial") swapObservedPeriods(remote);
  const f = await retainedFixture(observation === "reopened" ? { lost: "run" } : undefined, remote);
  const initial = await f.run();
  const { settled, intents } = initial;
  const draft = intents.find(intent => intent.taskId === SaveSctDraft.id);
  const parked = intents.find(intent => intent.taskId === CreateSctRedistribution.id);
  assert.ok(draft?.status === "committed" && parked?.status === "parked");
  expect(settled.lifecycle).toMatchObject({ state: "parked-write", writeIntentId: parked.writeIntentId });
  expect(f.events.filter(event => event.startsWith("commit-"))).toEqual(["commit-draft", "commit-run"]);
  const writes = f.h.database.authority.writeIntents;
  const counts = { writeIntents: 2, writeAttempts: 2, confirmedOperations: 1 };
  expect(writes.countDryRunEvidenceByRun(settled.envelope.runId)).toEqual(counts);
  expect(writes.getPublication(parked.writeIntentId)).toBeUndefined();

  if (observation === "reopened") swapObservedPeriods(remote);
  const [{ groupId, members }] = remote.groups;
  const observed = {
    phase: "run" as const,
    draft: SaveSctDraft.writeSafety.completion.proofSchema.parse(draft.completionProof.value),
    groups: observedGroups,
    observedAt: sctReopenedReadAt,
  };
  expect(SctRunProof.parse(observed)).toEqual(observed);
  const aggregate = { rowIds: members.map(member => member.rowId), dates: members.map(member => member.payEndDate) };
  expect(new Set(aggregate.rowIds)).toEqual(new Set(observed.draft.selection.selectedRows.map(row => row.rowId)));
  expect(new Set(aggregate.dates)).toEqual(new Set(observed.draft.selection.selectedRows.map(row => row.payEndDate)));
  expect(SctRunProof.safeParse({ ...observed, groups: [{ groupId, ...aggregate }] }).success).toBe(false);
  const swapped = { ...observed, groups: [{ groupId, members }] };
  expect(SctRunProof.safeParse(swapped).success).toBe(false);
  const validation = { phase: "validate", run: observed, ...remote.validation, observedAt: sctReopenedReadAt };
  const validate = { phase: "validate", run: observed, comments: validation.comments, reasonCode: validation.reasonCode };
  expect(SctTarget.parse(validate)).toEqual(validate);
  expect(SctTarget.safeParse({ ...validate, run: swapped }).success).toBe(false);
  expect(SctTarget.parse({ phase: "submit", validation })).toEqual({ phase: "submit", validation });
  expect(SctTarget.safeParse({ phase: "submit", validation: { ...validation, run: swapped } }).success).toBe(false);
  if (observation === "initial") return;

  const held = await recheckAfterReopen(f, initial);
  expect(held.run?.lifecycle).toMatchObject({ state: "parked-write", writeIntentId: parked.writeIntentId });
  expect(held.events).toEqual(["probe-run"]);
  expect(held.counts).toEqual(counts);
  expect(held.recheckedPublication).toBeUndefined();
  expect(held.intents.find(intent => intent.writeIntentId === draft.writeIntentId)).toEqual(draft);
  const retained = held.intents.find(intent => intent.writeIntentId === parked.writeIntentId);
  assert.ok(retained?.status === "parked" && retained.recheck === undefined);
  expect(retained).toMatchObject({
    currentAttemptId: parked.currentAttemptId, generation: parked.generation, bindingProofDigest: parked.bindingProofDigest,
  });
});

it.each(["run", "validate", "submit"] as const)("authenticates prior receipts before recovering %s once", async lost => {
  const f = await retainedFixture({ lost }, sctRemote({ sameDate: true }));
  const initial = await f.run();
  const parked = initial.intents.find(intent => intent.status === "parked");
  assert.ok(parked);
  const later = phases.slice(phases.indexOf(lost) + 1);
  expect(f.events.filter(event => event === "payroll")).toHaveLength(1);
  expect(f.events.filter(event => event.startsWith("commit-"))).toEqual(
    phases.slice(0, phases.indexOf(lost) + 1).map(phase => "commit-" + phase),
  );
  const recovered = await recheckAfterReopen(f, initial);
  expect(recovered.run?.lifecycle).toMatchObject({ state: "terminal", outcome: "done" });
  expect(recovered.events).toEqual(["probe-" + lost, ...later.flatMap(phase =>
    ["probe-" + phase, "stage-" + phase, "commit-" + phase, "probe-" + phase])]);
  expect(recovered.counts).toEqual({ writeIntents: 4, writeAttempts: 4, confirmedOperations: 4 });
  expect(recovered.recheckedPublication?.ledger.proofSource).toBe("operator-attestation");
  for (const prior of initial.intents.filter(intent => intent.status === "committed")) {
    expect(recovered.intents.find(intent => intent.writeIntentId === prior.writeIntentId)).toEqual(prior);
  }
  expect(recovered.intents.find(intent => intent.writeIntentId === parked.writeIntentId)).toMatchObject({
    status: "committed", currentAttemptId: parked.currentAttemptId, generation: parked.generation,
    bindingProofDigest: parked.bindingProofDigest, resolution: { decision: "present" },
    completionProof: { value: { observedAt: sctReopenedReadAt } },
  });
  const submitted = recovered.intents.find(intent => intent.taskId === SubmitSct.id);
  assert.ok(submitted?.status === "committed");
  const { validation } = SctSubmissionProof.parse(submitted.completionProof.value);
  expect(validation.run.groups).toEqual([
    { groupId: "A", members: [{ rowId: "member-retro", payEndDate: "09/26/2026" }] },
    { groupId: "B", members: [{ rowId: "member-earned", payEndDate: "09/26/2026" }] },
  ]);
  expect(validation.comments).toBe("Retroactively charging Work Study for PPE 09/26/2026.");
});

it.each(["run", "validate", "submit"] as const)("keeps %s parked after reopening with stale saved draft membership", async lost => {
  const f = await retainedFixture({ lost });
  const initial = await f.run();
  const parked = initial.intents.find(intent => intent.status === "parked");
  assert.ok(parked);
  const written = phases.slice(0, phases.indexOf(lost) + 1);
  expect(f.events.filter(event => event.startsWith("commit-"))).toEqual(written.map(phase => "commit-" + phase));
  const counts = { writeIntents: written.length, writeAttempts: written.length, confirmedOperations: written.length - 1 };
  expect(f.h.database.authority.writeIntents.countDryRunEvidenceByRun(initial.settled.envelope.runId)).toEqual(counts);
  const { savedDraft, ...otherEvidence } = f.remote;
  assert.ok(savedDraft.record);
  const unchanged = structuredClone(otherEvidence);
  swapMemberPeriods(savedDraft.record.payroll.rows);
  expect(otherEvidence).toEqual(unchanged);

  const held = await recheckAfterReopen(f, initial);
  expect(held.run?.lifecycle).toMatchObject({ state: "parked-write", writeIntentId: parked.writeIntentId });
  expect(held.events).toEqual(["probe-" + lost]);
  expect(held.counts).toEqual(counts);
  expect(held.recheckedPublication).toBeUndefined();
  for (const prior of initial.intents.filter(intent => intent.status === "committed")) {
    expect(held.intents.find(intent => intent.writeIntentId === prior.writeIntentId)).toEqual(prior);
  }
  const retained = held.intents.find(intent => intent.writeIntentId === parked.writeIntentId);
  assert.ok(retained?.status === "parked" && retained.recheck === undefined);
  expect(retained).toMatchObject({
    currentAttemptId: parked.currentAttemptId, generation: parked.generation, bindingProofDigest: parked.bindingProofDigest,
  });
});

it.each(["run", "validate", "submit"] as const)("holds %s without a probe when an earlier confirmation is missing", async lost => {
  const f = await retainedFixture({ lost });
  const { settled, intents } = await f.run();
  const parked = intents.find(intent => intent.status === "parked");
  assert.ok(parked);
  const before = [...f.events];
  const db = f.h.database;
  expect(resolveWrite(db, f.h.clock, settled, "recheck-write").state).toBe("applied");
  const transaction = db.withAuthorityTransaction.bind(db);
  db.withAuthorityTransaction = work => transaction(repositories => work({ ...repositories,
    writeIntents: { ...repositories.writeIntents, getPublication: () => undefined },
  }));
  const held = await f.h.execute(settled);
  expect(held.lifecycle).toMatchObject({ state: "parked-write", writeIntentId: parked.writeIntentId });
  const original = db.authority.writeIntents.get(parked.writeIntentId);
  assert.ok(original?.status === "parked" && original.recheck === undefined);
  expect(original.currentAttemptId).toBe(parked.currentAttemptId);
  expect(original.generation).toBe(parked.generation);
  expect(f.events).toEqual(before);
});

async function expectSubmitParkedAfterReopen(options: DriverOptions) {
  const f = await retainedFixture({ lost: "submit" }, sctRemote({ sameDate: true }));
  const initial = await f.run();
  const parked = initial.intents.find(intent => intent.status === "parked");
  assert.ok(parked);
  expect(f.events.filter(event => event.startsWith("commit-"))).toEqual(phases.map(phase => "commit-" + phase));
  const held = await recheckAfterReopen(f, initial, options);
  expect(held.run?.lifecycle).toMatchObject({ state: "parked-write", writeIntentId: parked.writeIntentId });
  expect(held.events).toEqual(["probe-submit"]);
  expect(held.counts).toEqual({ writeIntents: 4, writeAttempts: 4, confirmedOperations: 3 });
  expect(held.recheckedPublication).toBeUndefined();
  const retained = held.intents.find(intent => intent.writeIntentId === parked.writeIntentId);
  assert.ok(retained?.status === "parked" && retained.recheck === undefined);
  expect(retained).toMatchObject({
    status: "parked", currentAttemptId: parked.currentAttemptId, generation: parked.generation, bindingProofDigest: parked.bindingProofDigest,
  });
}

it.each(["missing", "extra", "stale"] as const)("keeps Submit parked on a %s redistribution member", async damage => {
  await expectSubmitParkedAfterReopen({ damage });
});

it.each([
  { observation: "a missing member in a retained group", damage: "missing-member" },
  { observation: "a duplicate redistribution member", damage: "duplicate" },
  { observation: "an inconsistent redistribution member count", damage: "counter" },
] as const)("keeps Submit parked after reopening with $observation", async ({ damage }) => {
  await expectSubmitParkedAfterReopen({ damage });
});

it("keeps Submit parked after reopening with an empty recheck", async () => {
  await expectSubmitParkedAfterReopen({ emptyRecheck: true });
});

it.each(["validate", "submit"] as const)("parks the UCPath service error during %s without a second click", async serviceError => {
  const f = await fixture({ serviceError });
  const result = await f.run();
  expect(result.settled.lifecycle.state).toBe("parked-write");
  expect(f.events.filter(event => event === "commit-" + serviceError)).toHaveLength(1);
  if (serviceError === "validate") expect(f.events).not.toContain("commit-submit");
});
it("stops before staging when no trustworthy draft search exists", async () => {
  const f = await fixture({ unknown: true });
  const result = await f.run();
  expect(result.failures.length).toBeGreaterThan(0);
  expect(result.intents).toEqual([]);
  expect(f.events).toEqual(["payroll", "probe-draft"]);
});

it("reopens all four receipts with every payroll member and reconstructs the validated submission", async () => {
  const f = await retainedFixture();
  const { settled, intents } = await f.run();
  assert.equal(intents.length, 4);
  f.h.closeDatabase();
  const reopened = AuthorityDatabase.open({ path: f.h.path, busyTimeoutMs: 250, migrationOwner: "transfer-reopen" }, { clock: f.h.clock });
  try {
    const stored = reopened.authority.writeIntents.listByRun(settled.envelope.runId);
    expect(stored).toEqual(intents);
    const submitted = stored.find(intent => intent.taskId === SubmitSct.id);
    assert.ok(submitted?.status === "committed");
    const completion = SubmitSct.writeSafety.completion;
    expect(submitted.completionProof.schemaHash).toBe(deriveSchemaHash(completion.proofSchema, "output"));
    const proof = SctSubmissionProof.parse(submitted.completionProof.value);
    expect(SubmitSct.output.parse(completion.outputFromProof(proof))).toEqual({ receipt: proof });
    const { validation } = proof;
    const { run } = validation;
    const actions = descriptorRuntimeNodes(descriptor).filter(node => node.kind === "transaction");
    const receipts = [run.draft, run, validation, proof];
    expect(actions).toHaveLength(receipts.length);
    for (const [index, { commit: { uses: task } }] of actions.entries()) {
      const receipt = receipts[index];
      const intent = stored.find(row => row.taskId === task.id);
      assert.ok(intent?.status === "committed");
      const contract = task.writeSafety.completion;
      expect(intent.completionProof.schemaHash).toBe(deriveSchemaHash(contract.proofSchema, "output"));
      const parsed = contract.proofSchema.parse(intent.completionProof.value);
      expect(parsed).toEqual(receipt);
      const output: unknown = Reflect.apply(contract.outputFromProof, undefined, [parsed]);
      expect(task.output.parse(output)).toEqual({ receipt });
    }
    expect(proof.validation.run.groups).toEqual([
      { groupId: "A", members: [{ rowId: "member-retro", payEndDate: "10/10/2026" }] },
      { groupId: "B", members: [{ rowId: "member-earned", payEndDate: "09/26/2026" }] },
    ]);
    expect(proof.validation.run.draft.selection.selectedRows.map(row => row.rowId)).toEqual(["member-earned", "member-retro"]);
    expect(proof.validation.choices.map(choice => choice.groupId)).toEqual(["A", "B"]);
    expect(proof.approval).toBe("Pending");
  } finally { reopened.close(); }
});
