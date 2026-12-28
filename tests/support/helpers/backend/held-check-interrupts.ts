import type { AuthorityRepositories } from "../../../../src/backend/storage/sqlite/authority-repositories.js";
import { queuedCheckControl } from "../../../../src/backend/runs/lifecycle/held-write-recheck.js";
import { vi } from "vitest";
import { createOperatorQueueProjection } from "../../../../src/backend/app/composition/dashboard/operator-projection.js";
import { createTransactionHistory } from "../../../../src/backend/storage/sqlite/transaction-history.js";
import { coldPreflightRecheckPort, RunRecordService } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import * as launch from "../../../../src/backend/runs/start/launch-modes.js";
import { AuthorityDatabase } from "../synthetic-storage-admission.js";
import type { Clock } from "../../../../src/rules/time/clock.js";
import type { RunRecord } from "../../../../src/models/run/record.js";
import type { AnyWorkflowDescriptor } from "../../../../src/workflow-kit/workflow.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createCommandKernel } from "../../../../src/backend/runs/commands/command-kernel.js";
import { unusedWorkerPool } from "./unused-worker-pool.js";
import { lifecycleCommandId, requireLifecycleApplied } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { selectRunRuntime } from "../../../../src/backend/runs/settings/run-settings.js";
import { testRunService, testWorkerLifetime } from "../../fixtures/run-lifecycle-fixtures.js";
import { WRITE_FIXTURE_RUN_ID as runId } from "../../fixtures/write-sequencer-contracts.js";
import { writeFixtureDescriptor } from "../../fixtures/write-sequencer-descriptors.js";
import type { createParkedWriteRoundTripTestWorld } from "./parked-write-round-trip-world.js";

type Harness = Awaited<ReturnType<ReturnType<typeof createParkedWriteRoundTripTestWorld>["roundTrip"]>>;

export function operatorEdit({ kernel, database, clock }: Harness, type: "pause" | "resume") {
  const current = database.authority.runs.get(runId);
  assert.ok(current);
  const result = kernel.execute({ family: "run", type, commandId: randomUUID(), target: { runId, expectedVersion: current.version },
    requestedAt: clock.now().toISOString(), requestedBy: "local-operator", source: "dashboard" });
  assert.equal(result.state, "applied");
  const next = database.authority.runs.get(runId);
  assert.ok(next);
  assert.equal(next.version, current.version + 1);
  assert.deepEqual(next.envelope, current.envelope);
  assert.equal(next.claimGeneration, current.claimGeneration);
  assert.deepEqual(next.lifecycle, current.lifecycle);
  if (type === "resume") assert.equal(next.pause, undefined);
  if (type === "pause") assert.equal(next.pause?.commandId, lifecycleCommandId("operator-pause", result.commandId));
  return next;
}

export function historicalRelease(harness: Harness, boundary: "raced" | "released" | "overlap", fault?: "preclaim" | "stale release") {
  const { database, clock } = harness;
  const service = testRunService(database, clock);
  const workflow = writeFixtureDescriptor.id;
  const { workerId } = testWorkerLifetime(database, workflow, 1);
  const claimed = requireLifecycleApplied(service.claimNext({ commandId: randomUUID(), workerId, workflow, runtimeConfig: selectRunRuntime(database.authority) }));
  assert.ok(claimed.lifecycle.state === "claimed");
  const { lifecycle: { claimedAt }, claimGeneration: generation } = claimed;
  const claim = { workerId, claimGeneration: generation };
  const advance = (state: "validating" | "running", version: number, currentNodeId?: string) => requireLifecycleApplied(service.workerTransition({
    commandId: lifecycleCommandId("executor-transition", { runId, generation, version }), runId, claim,
    lifecycle: { state, claimedAt, workerId, heartbeatAt: claimedAt, ...(currentNodeId ? { currentNodeId } : {}) },
  }));
  if (boundary === "raced") operatorEdit(harness, "pause");
  let current = advance("validating", claimed.version - Number(fault === "preclaim"));
  let withdrawn: string | undefined;
  if (boundary !== "raced") {
    current = advance("running", current.version);
    const pending = operatorEdit(harness, "pause");
    if (boundary === "released") {
      withdrawn = pending.pause?.commandId;
      current = operatorEdit(harness, "resume");
    } else {
      advance("running", current.version, claimed.envelope.startAt);
      current = requireLifecycleApplied(service.renewClaim({ commandId: randomUUID(), runId, claim }));
      assert.equal(current.pause?.commandId, pending.pause?.commandId);
    }
  }
  assert.equal(Boolean(current.pause), boundary !== "released");
  const pauseId = fault === "stale release" ? withdrawn : current.pause?.commandId;
  const commandId = lifecycleCommandId("executor-pause", { runId, generation, ...(pauseId ? { commandId: pauseId } : {}) });
  const released = requireLifecycleApplied(service.acknowledgePause({ commandId, runId, claim }));
  assert.deepEqual(released.lifecycle, { state: "queued", requeuedFrom: "recovery" });
  assert.equal(released.pause?.commandId, current.pause?.commandId);
  return released;
}

export async function withdrawWorkerPause(harness: Harness, withdraw = true) {
  const { database, clock } = harness;
  const { workerId } = testWorkerLifetime(database, writeFixtureDescriptor.id, 1);
  const run = database.authority.runs.get(runId);
  assert.ok(run?.lifecycle.state === "running");
  const { configSnapshotId, configFingerprint } = run.envelope;
  const unused = (): never => assert.fail("unexpected write resolution");
  const directives: string[] = [];
  const kernel = createCommandKernel({ authority: database, clock, ids: { uuid: randomUUID }, lifecycle: testRunService(database, clock),
    appVersion: "0.1.0", configIdentity: { configSnapshotId, configFingerprint }, descriptors: { resolve: () => writeFixtureDescriptor },
    writeResolution: { recheck: unused, resolveAbsent: unused },
    workerRuntime: { pool: { ...unusedWorkerPool(), admit: async () => undefined, assertMember: () => "running",
      direct: async (id, directive) => {
        assert.equal(id, workerId);
        directives.push(directive);
      } } } });
  const target = { workerId, workflowId: writeFixtureDescriptor.id, lifetimeId: randomUUID(), expectedVersion: 1 };
  const control = (type: "pause-worker" | "resume-worker") => kernel.executeWorkerPool({ family: "worker-browser", type, target,
    commandId: randomUUID(), requestedBy: "local-operator", source: "dashboard", requestedAt: clock.now().toISOString() });
  assert.equal((await control("pause-worker")).state, "applied");
  assert.equal(database.authority.runs.get(runId)?.pause?.state, "requested");
  const resume = async () => {
    assert.equal((await control("resume-worker")).state, "applied");
    assert.deepEqual(directives, ["pause", "run"]);
  };
  if (withdraw) {
    operatorEdit(harness, "resume");
    await resume();
  }
  return resume;
}

export function resumeCheck(database: Harness["database"], clock: Clock, run: RunRecord,
  descriptor: AnyWorkflowDescriptor = writeFixtureDescriptor) {
  const { configSnapshotId, configFingerprint, runId } = run.envelope;
  const unused = (): never => assert.fail("unexpected write resolution");
  const kernel = createCommandKernel({ authority: database, clock, ids: { uuid: randomUUID }, lifecycle: testRunService(database, clock, descriptor),
    appVersion: "0.1.0", configIdentity: { configSnapshotId, configFingerprint }, descriptors: { resolve: () => descriptor },
    writeResolution: { recheck: unused, resolveAbsent: unused }, workerRuntime: { pool: unusedWorkerPool() } });
  const result = kernel.execute({ family: "run", type: "resume", commandId: randomUUID(), target: { runId, expectedVersion: run.version },
    requestedAt: clock.now().toISOString(), requestedBy: "local-operator", source: "dashboard" });
  assert.equal(result.state, "applied");
  assert.equal(database.authority.commandAudits.findByCommand(result.commandId)?.result.state, "applied");
  const resumed = database.authority.runs.get(runId);
  assert.ok(resumed && !resumed.pause);
  assert.equal(resumed.version, run.version + 1);
  return resumed;
}

export function recoverInterruptedCheck(input: { beforeRestore?: (database: AuthorityDatabase) => void; pause?: "requested";
  database: Harness["database"]; clock: Clock; profile: { stateRoot: string; path: string } },
  parked: RunRecord, descriptor: AnyWorkflowDescriptor, recovery: "cold" | "held") {
  assert.ok(parked.lifecycle.state === "parked-write");
  const { runId, workflow, contractFingerprint } = parked.envelope;
  const { writeIntentId } = parked.lifecycle;
  const { clock, profile } = input;
  const attempts = input.database.authority.writeAttempts.listByIntent(writeIntentId);
  assert.equal(attempts.length, 1);
  const pending = input.database.authority.writeIntents.get(writeIntentId);
  assert.ok(pending?.status === "parked" && pending.recheck && pending.currentAttemptId === attempts[0]?.writeAttemptId);
  const children = input.database.authority.runs.listChildren(runId);
  const database = AuthorityDatabase.open({ path: profile.path, busyTimeoutMs: 250, migrationOwner: "interrupted-check" }, { clock });
  try {
    const service = testRunService(database, clock, descriptor);
    const paused = database.authority.runs.get(runId);
    assert.ok(paused?.pause);
    assert.equal(paused.pause.state, input.pause ?? "paused");
    const projection = createOperatorQueueProjection({ database, clock, reader: service, stateRoot: profile.stateRoot, appVersion: "0.1.0",
      descriptorSetHash: contractFingerprint, ledger: createTransactionHistory(database.authority),
      descriptors: { resolve: id => id === workflow ? descriptor : undefined } });
    const row = database.withAuthorityReadSnapshot(() => projection.queueSurface(runId));
    assert.equal(row?.pauseControl?.command, "resume");
    const queued = resumeCheck(database, clock, paused, descriptor);
    input.beforeRestore?.(database);
    if (recovery === "cold") assert.equal(coldPreflightRecheckPort(service).restoreColdPreflightRechecks([queued], workflow), true);
    else {
      const hold = vi.spyOn(launch, "launchRefusal").mockReturnValue("Synthetic launch hold");
      try {
        const { workerId } = testWorkerLifetime(database, workflow, 1);
        const claim = { commandId: randomUUID(), workerId, workflow, runtimeConfig: selectRunRuntime(database.authority) };
        assert.deepEqual(service.claimNext(claim, () => assert.fail("held Check executed")), { state: "refused", refusal: { reason: "none-eligible" } });
      } finally { hold.mockRestore(); }
    }
    const restored = database.authority.runs.get(runId);
    assert.deepEqual(restored?.lifecycle, parked.lifecycle);
    assert.equal(restored?.claimGeneration, queued.claimGeneration);
    assert.deepEqual(database.authority.runs.listChildren(runId), children);
    assert.deepEqual(database.authority.writeAttempts.listByIntent(writeIntentId), attempts);
    const after = database.authority.writeIntents.get(writeIntentId);
    assert.ok(after?.status === "parked" && !after.recheck && after.currentAttemptId === pending.currentAttemptId);
  } finally { database.close(); }
}

export function checkResumeSources(input: { clock: Clock; path: string; recovery?: "cold" | "held"; resolve: (id: string) => AnyWorkflowDescriptor | undefined },
  run: RunRecord, home: string, commands: readonly string[]) {
  const { clock, path, resolve } = input;
  const database = AuthorityDatabase.open({ path, busyTimeoutMs: 250, migrationOwner: "resume-source" }, { clock });
  const { runId, workflow } = run.envelope;
  const service = new RunRecordService({ database, clock, ids: { uuid: randomUUID }, resolveDescriptor: resolve,
    publishQueued: () => assert.fail("unexpected queue publication") });
  const transact = database.withAuthorityTransaction.bind(database);
  const hold = vi.spyOn(launch, "launchRefusal").mockReturnValue("Synthetic launch hold");
  try {
    const { workerId } = testWorkerLifetime(database, home, 1);
    const claim = () => {
      const request = { commandId: randomUUID(), workerId, workflow: home, runtimeConfig: selectRunRuntime(database.authority) };
      assert.deepEqual(service.claimNext(request, () => assert.fail("held Check executed")), { state: "refused", refusal: { reason: "none-eligible" } });
    };
    assert.deepEqual(database.authority.runs.get(runId), run);
    const intents = database.authority.writeIntents.listByRun(runId);
    const siblings = database.authority.runs.listChildren(run.envelope.parent?.runId ?? runId);
    if (run.pause) assert.equal(queuedCheckControl(database.authority, run, resolve(workflow)), "resume");
    for (const command of commands) {
      const intercept = vi.spyOn(database, "withAuthorityTransaction").mockImplementation(
        <Result>(work: (repositories: AuthorityRepositories) => Result) => transact(repositories => work({
          ...repositories, commandAudits: { ...repositories.commandAudits, findByCommand: id =>
            id === command ? undefined : repositories.commandAudits.findByCommand(id) },
        })));
      try {
        if (run.pause) {
          assert.equal(database.withAuthorityTransaction(repos => queuedCheckControl(repos, run, resolve(workflow))), "held");
          assert.equal(service.resumePaused({ commandId: randomUUID(), runId, expectedVersion: run.version }).state, "refused");
        } else {
          claim();
          assert.equal(coldPreflightRecheckPort(service).restoreColdPreflightRechecks([run], home), false);
        }
        assert.deepEqual(database.authority.runs.get(runId), run);
        assert.deepEqual(database.authority.writeIntents.listByRun(runId), intents);
        assert.deepEqual(database.authority.runs.listChildren(run.envelope.parent?.runId ?? runId), siblings);
      } finally { intercept.mockRestore(); }
    }
    if (input.recovery === "held") claim();
    if (input.recovery === "cold") assert.equal(coldPreflightRecheckPort(service).restoreColdPreflightRechecks([run], home), true);
    if (input.recovery) {
      const restored = database.authority.runs.get(runId);
      assert.equal(restored?.lifecycle.state, "parked-write");
      assert.equal(restored?.claimGeneration, run.claimGeneration);
      const others = database.authority.runs.listChildren(run.envelope.parent?.runId ?? runId);
      assert.deepEqual(others.filter(row => row.envelope.runId !== runId), siblings.filter(row => row.envelope.runId !== runId));
    }
  } finally {
    hold.mockRestore();
    database.close();
  }
}

export async function pauseAtPrerequisite(kernel: Pick<Harness["kernel"], "execute">, clock: Clock, nodes: readonly string[], execute: () => Promise<unknown>) {
  const transition = Reflect.get(RunRecordService.prototype, "workerTransition");
  assert.ok(transition);
  const observed: string[] = [];
  const spy = vi.spyOn(RunRecordService.prototype, "workerTransition").mockImplementation(function (this: RunRecordService, input) {
    const result = transition.call(this, input);
    if (result.state !== "applied") return result;
    const { lifecycle } = result.run;
    if (nodes.length === 0 && lifecycle.state !== "validating") return result;
    if (nodes.length) {
      if (lifecycle.state !== "running" || !lifecycle.currentNodeId) return result;
      observed.push(lifecycle.currentNodeId);
    }
    if (observed.length === nodes.length) {
      const { envelope, version } = result.run;
      const pause = kernel.execute({ commandId: randomUUID(), family: "run", type: "pause", source: "dashboard", requestedBy: "local-operator",
        requestedAt: clock.now().toISOString(), target: { runId: envelope.runId, expectedVersion: version } });
      assert.equal(pause.state, "applied");
    }
    return result;
  });
  try {
    await execute();
    assert.deepEqual(observed, nodes);
  } finally { spy.mockRestore(); }
}

export function requireTaskProof({ database, clock }: { database: Harness["database"]; clock: Clock }, descriptor: AnyWorkflowDescriptor, parked: RunRecord, node: string) {
  const repositories = database.authority;
  const { runStateFacts, timelineEvents, runCheckpoints } = repositories;
  const paused = repositories.runs.get(parked.envelope.runId);
  assert.ok(paused?.pause?.state === "paused");
  const { claimGeneration, envelope } = paused;
  const control = (overrides: Partial<AuthorityRepositories>, run = paused) => queuedCheckControl({ ...repositories, ...overrides }, run, descriptor);
  assert.equal(control({}), "resume");
  const facts = runStateFacts.list(envelope.runId);
  const execution = `${envelope.traceId}/${node}#${claimGeneration}.1`;
  const end = facts.find(({ fact }) => fact.kind === "step-finished" && fact.execution === execution);
  assert.ok(end?.fact.kind === "step-finished");
  const asserted = envelope.stepOmissions !== undefined;
  assert.equal(end.fact.outcome, asserted ? "skipped" : "done");
  assert.equal(end.fact.notRunReason, asserted ? "operator-asserted" : null);
  const without = facts.filter(row => row.cursor !== end.cursor);
  assert.equal(control({ runStateFacts: { ...runStateFacts, list: () => without } }), "held");
  assert.equal(control({ runStateFacts: { ...runStateFacts, list: () => [...facts, end] } }), "held");
  const wrong = { ...end, fact: { ...end.fact, outcome: "skipped" as const, notRunReason: "condition-false" as const } };
  assert.equal(control({ runStateFacts: { ...runStateFacts, list: () => [...without, wrong] } }), "held");
  assert.equal(control({ timelineEvents: { ...timelineEvents, get: id => {
    const event = timelineEvents.get(id);
    const payload = event?.payload;
    if ((payload?.kind === "checkpoint-recorded" || payload?.kind === "checkpoint-replayed")
      && payload.claimGeneration === claimGeneration && payload.checkpoint.nodeId === node) return undefined;
    return event;
  } } }), "held");
  assert.equal(control({ runCheckpoints: { ...runCheckpoints, get: key => key.nodeId === node ? undefined : runCheckpoints.get(key) } }), "held");
  if (asserted) {
    assert.equal(control({}, { ...paused, envelope: { ...envelope, stepOmissions: undefined } }), "held");
    if (node === "reference-fields-read-contacts") {
      const stepOmissions = [{ step: "reference-check", facts: { referenceResult: "Unconfirmed" } }];
      assert.equal(control({}, { ...paused, envelope: { ...envelope, stepOmissions } }), "held");
    }
    assert.equal(control({ runCheckpoints: { ...runCheckpoints, listByAttempt: (...args) => runCheckpoints.listByAttempt(...args)
      .map(row => row.nodeId === node && row.assertion ? { ...row, assertion: { ...row.assertion, step: "foreign" } } : row) } }), "held");
  }
  const service = testRunService(database, clock, descriptor);
  const transact = database.withAuthorityTransaction.bind(database);
  const intercept = vi.spyOn(database, "withAuthorityTransaction").mockImplementation(
    <Result>(work: (ports: AuthorityRepositories) => Result) => transact(ports => work({
      ...ports, runStateFacts: { ...ports.runStateFacts, list: () => without },
    })));
  try {
    assert.equal(service.resumePaused({ commandId: randomUUID(), runId: envelope.runId, expectedVersion: paused.version }).state, "refused");
  } finally { intercept.mockRestore(); }
  assert.deepEqual(repositories.runs.get(envelope.runId), paused);
}
