import { WRITE_FIXTURE_RUN_ID } from "../../fixtures/write-sequencer-contracts.js";
import { PositiveIntSchema } from "../../../../src/rules/identity/ids.js";
import type { RunCheckpointRecord } from "../../../../src/models/workflow/checkpoint.js";
import * as launch from "../../../../src/backend/runs/start/launch-modes.js";
import { selectRunRuntime } from "../../../../src/backend/runs/settings/run-settings.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { vi } from "vitest";
import { queuedCheckControl } from "../../../../src/backend/runs/lifecycle/held-write-recheck.js";
import { coldPreflightRecheckPort } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import type { AuthorityRepositories } from "../../../../src/backend/storage/sqlite/authority-repositories.js";
import type { Clock } from "../../../../src/rules/time/clock.js";
import type { AnyWorkflowDescriptor } from "../../../../src/workflow-kit/workflow.js";
import { testRunService, testWorkerLifetime } from "../../fixtures/run-lifecycle-fixtures.js";
import type { AuthorityDatabase } from "../synthetic-storage-admission.js";
import { resumeCheck } from "./held-check-interrupts.js";

type Damage = "missing replay" | "missing chain" | "missing record" | "changed replay" | "missing original";
type Event = ReturnType<AuthorityRepositories["timelineEvents"]["page"]>[number];

function damaged(ports: AuthorityRepositories, replay: Event, damage: Damage): AuthorityRepositories {
  const { timelineEvents, runCheckpoints } = ports;
  const { payload } = replay;
  assert.ok(payload.kind === "checkpoint-replayed");
  const { nodeId } = payload.checkpoint;
  const hide = (event: Event) => {
    if (damage === "missing replay") return event.eventId === replay.eventId;
    if (damage !== "missing chain" && damage !== "missing original") return false;
    const value = event.payload;
    return (value.kind === "checkpoint-recorded" || value.kind === "checkpoint-replayed") && value.checkpoint.nodeId === nodeId
      && (damage === "missing chain" || value.kind === "checkpoint-recorded");
  };
  const change = (event: Event): Event => damage === "changed replay" && event.eventId === replay.eventId
    ? { ...event, payload: { ...payload, checkpoint: { ...payload.checkpoint, claimGeneration: payload.claimGeneration } } } : event;
  const missing = damage === "missing chain" || damage === "missing record";
  return { ...ports, timelineEvents: { ...timelineEvents,
    page: request => timelineEvents.page(request).filter(event => !hide(event)).map(change),
    get: (id, owner) => {
      const event = timelineEvents.get(id, owner);
      return event && !hide(event) ? change(event) : undefined;
    } }, runCheckpoints: { ...runCheckpoints,
    get: key => missing && key.nodeId === nodeId ? undefined : runCheckpoints.get(key),
    listByAttempt: (...args) => missing && args[2] === nodeId ? [] : runCheckpoints.listByAttempt(...args),
    listByRunAttempt: (...args) => runCheckpoints.listByRunAttempt(...args).filter(row => !missing || row.nodeId !== nodeId),
  } };
}

export function requireReplayProof({ database, clock }: { database: AuthorityDatabase; clock: Clock },
  descriptor: AnyWorkflowDescriptor, runId: string, nodeId: string) {
  const { runs, writeAttempts, writeIntents, timelineEvents } = database.authority;
  const paused = runs.get(runId);
  assert.ok(paused?.pause?.state === "paused");
  const replay = timelineEvents.page({ runId, limit: 1000 }).find(({ payload }) => payload.kind === "checkpoint-replayed"
    && payload.claimGeneration === Number(paused.claimGeneration) && payload.checkpoint.nodeId === nodeId);
  assert.ok(replay);
  const intents = writeIntents.listByRun(runId);
  const attempts = () => intents.map(intent => writeAttempts.listByIntent(intent.writeIntentId));
  const before = attempts();
  const service = testRunService(database, clock, descriptor);
  const transact = database.withAuthorityTransaction.bind(database);
  const intercept = (damage: Damage) => vi.spyOn(database, "withAuthorityTransaction").mockImplementation(
    <Result>(work: (ports: AuthorityRepositories) => Result) => transact(ports => work(damaged(ports, replay, damage))));
  assert.equal(queuedCheckControl(database.authority, paused, descriptor), "resume");
  for (const fault of ["missing replay", "missing chain", "missing record", "changed replay", "missing original"] as const) {
    const spy = intercept(fault);
    try {
      assert.equal(database.withAuthorityTransaction((ports): ReturnType<typeof queuedCheckControl> => queuedCheckControl(ports, paused, descriptor)), "held", fault);
      assert.equal(service.resumePaused({ runId, commandId: randomUUID(), expectedVersion: paused.version }).state, "refused", fault);
      assert.deepEqual(runs.get(runId), paused);
    } finally { spy.mockRestore(); }
  }
  const queued = resumeCheck(database, clock, paused, descriptor);
  const { workerId } = testWorkerLifetime(database, descriptor.id, 1);
  const request = { commandId: randomUUID(), workflow: descriptor.id, workerId, runtimeConfig: selectRunRuntime(database.authority) };
  const hold = vi.spyOn(launch, "launchRefusal").mockReturnValue("Synthetic launch hold");
  const spy = intercept("missing replay");
  try {
    assert.equal(coldPreflightRecheckPort(service).restoreColdPreflightRechecks([queued], descriptor.id), false);
    assert.deepEqual(service.claimNext(request, () => assert.fail("damaged Check executed")), { state: "refused", refusal: { reason: "none-eligible" } });
    assert.deepEqual(runs.get(runId), queued);
    assert.deepEqual(writeIntents.listByRun(runId), intents);
    assert.deepEqual(attempts(), before);
  } finally {
    spy.mockRestore();
    hold.mockRestore();
  }
  assert.equal(coldPreflightRecheckPort(service).restoreColdPreflightRechecks([queued], descriptor.id), true);
  assert.deepEqual(attempts(), before);
}

type HeldInput = { database: AuthorityDatabase; clock: Clock; pause?: "requested" };

export function rejectCheckDamage({ database, clock, pause }: HeldInput, descriptor: AnyWorkflowDescriptor,
  runId: string, damage: Partial<AuthorityRepositories>) {
  const { runs, writeIntents, writeAttempts } = database.authority;
  const paused = runs.get(runId);
  assert.ok(paused?.pause);
  assert.equal(paused.pause.state, pause ?? "paused");
  const pending = writeIntents.listByRun(runId);
  const attempts = () => pending.map(row => writeAttempts.listByIntent(row.writeIntentId));
  const before = attempts();
  const service = testRunService(database, clock, descriptor);
  const transact = database.withAuthorityTransaction.bind(database);
  const spy = vi.spyOn(database, "withAuthorityTransaction").mockImplementation(
    <Result>(work: (ports: AuthorityRepositories) => Result) => transact(ports => work({ ...ports, ...damage })));
  try {
    assert.equal(database.withAuthorityTransaction(ports => queuedCheckControl(ports, paused, descriptor)), "held");
    assert.equal(service.resumePaused({ commandId: randomUUID(), runId, expectedVersion: paused.version }).state, "refused");
  } finally { spy.mockRestore(); }
  assert.deepEqual(runs.get(runId), paused);
  assert.deepEqual(writeIntents.listByRun(runId), pending);
  assert.deepEqual(attempts(), before);
}

export function requireApprovalProof(database: AuthorityDatabase, descriptor: AnyWorkflowDescriptor, runId: string, clock: Clock) {
  const ports = database.authority;
  const paused = ports.runs.get(runId);
  assert.ok(paused?.pause?.state === "paused");
  const reference = paused.envelope.continuation?.gates[0];
  assert.ok(reference && reference.runId !== runId);
  const [gate] = ports.gateResults.listByRun(reference.runId);
  assert.ok(gate);
  assert.equal(queuedCheckControl(ports, paused, descriptor), "resume");
  const intents = ports.writeIntents.listByRun(runId);
  const { timelineEvents, commands } = ports;
  const missing = { ...timelineEvents, get: (id: string, owner?: string) => {
    const row = timelineEvents.get(id, owner);
    return row?.payload.kind === "span" && row.payload.event.t === "gate.resolved" ? undefined : row;
  } };
  rejectCheckDamage({ database, clock }, descriptor, runId, { timelineEvents: missing });
  if ("commandId" in gate) rejectCheckDamage({ database, clock }, descriptor, runId, { commands: { ...commands, matchesGateApproval: () => false } });
  else rejectCheckDamage({ database, clock }, descriptor, runId, { lifecycleJournal: { ...ports.lifecycleJournal, findGatePark: () => undefined } });
  assert.deepEqual(ports.runs.get(runId), paused);
  assert.deepEqual(ports.writeIntents.listByRun(runId), intents);
}

export function interruptedBinding() {
  let armed = false;
  return {
    arm() { armed = true; },
    prepare() {
      if (!armed) return undefined;
      armed = false;
      throw new Error("Synthetic unavailable prepare input before probe");
    },
  };
}

export function rejectChangedRead(input: { database: AuthorityDatabase; clock: Clock }, descriptor: AnyWorkflowDescriptor, changed: RunCheckpointRecord) {
  rejectCheckDamage(input, descriptor, changed.runId, changedRead(changed)(input.database.authority));
}

export function changedRead(changed: RunCheckpointRecord): DamageCase {
  const replace = (row: RunCheckpointRecord) => row.nodeId === changed.nodeId && row.claimGeneration === changed.claimGeneration && row.runId === changed.runId ? changed : row;
  return ({ runCheckpoints }) => ({ runCheckpoints: { ...runCheckpoints,
    get: key => {
      const row = runCheckpoints.get(key);
      return row && replace(row);
    },
    listByAttempt: (...args) => runCheckpoints.listByAttempt(...args).map(replace),
    listByRunAttempt: (...args) => runCheckpoints.listByRunAttempt(...args).map(replace),
  } });
}

type DamageCase = (ports: AuthorityRepositories) => Partial<AuthorityRepositories>;

export function refuseDamagedHistory(input: HeldInput, descriptor: AnyWorkflowDescriptor,
  runId: string, changes: DamageCase[]) {
  input.database.withAuthorityTransaction(() => {
    for (const change of changes) rejectCheckDamage(input, descriptor, runId, change(input.database.authority));
  });
  return (database: AuthorityDatabase) => database.withAuthorityTransaction(() => {
    const { runs, writeAttempts, writeIntents } = database.authority;
    const queued = runs.get(runId);
    assert.ok(queued && !queued.pause);
    const pending = writeIntents.listByRun(runId);
    const attempts = () => pending.map(row => writeAttempts.listByIntent(row.writeIntentId));
    const before = attempts();
    const service = testRunService(database, input.clock, descriptor);
    const { workerId } = testWorkerLifetime(database, descriptor.id, 1);
    const request = { workflow: descriptor.id, workerId, runtimeConfig: selectRunRuntime(database.authority) };
    const transact = database.withAuthorityTransaction.bind(database);
    const hold = vi.spyOn(launch, "launchRefusal").mockReturnValue("Synthetic launch hold");
    try {
      for (const change of changes) {
        const spy = vi.spyOn(database, "withAuthorityTransaction").mockImplementation(
          <Result>(work: (ports: AuthorityRepositories) => Result) => transact(ports => work({ ...ports, ...change(ports) })));
        try {
          assert.equal(coldPreflightRecheckPort(service).restoreColdPreflightRechecks([queued], descriptor.id), false);
          assert.deepEqual(service.claimNext({ ...request, commandId: randomUUID() }, () => assert.fail("damaged Check executed")),
            { state: "refused", refusal: { reason: "none-eligible" } });
          assert.deepEqual(runs.get(runId), queued);
          assert.deepEqual(writeIntents.listByRun(runId), pending);
          assert.deepEqual(attempts(), before);
        } finally { spy.mockRestore(); }
      }
    } finally { hold.mockRestore(); }
  });
}

export function earlierAnswerDamage(commandId: string, generation: number): DamageCase[] {
  return [
    ({ commandAudits }) => ({ commandAudits: { ...commandAudits, findByCommand: id => id === commandId ? undefined : commandAudits.findByCommand(id) } }),
    ({ timelineEvents }) => ({ timelineEvents: { ...timelineEvents, page: request => timelineEvents.page(request).filter(({ payload }) =>
      payload.kind !== "checkpoint-replayed" || payload.claimGeneration !== generation || payload.checkpoint.nodeId !== "eligible") } }),
    ({ runCheckpoints }) => ({ runCheckpoints: { ...runCheckpoints, get: key => {
      const row = runCheckpoints.get(key);
      return row?.nodeId === "eligible" && row.claimGeneration === generation - 1 ? { ...row, provenance: [] } : row;
    } } }),
  ];
}

export const OTHER_EID = "10000002";

export function substituteCheckpoint(database: AuthorityDatabase) {
  const { runCheckpoints, runs } = database.authority;
  const run = runs.get(WRITE_FIXTURE_RUN_ID);
  assert.ok(run);
  const { workflow, itemId, attempt } = run.envelope;
  const original = runCheckpoints.listByAttempt(workflow, itemId, "eligible", attempt).at(-1);
  assert.ok(original);
  assert.equal(runCheckpoints.insert({ ...original, claimGeneration: Number(original.claimGeneration) + 1,
    output: { ...original.output, value: { eid: OTHER_EID } } }).state, "inserted");
}

export function contradictoryRead(runId: string): DamageCase {
  return ({ runs, runStateFacts }) => {
    const run = runs.get(runId);
    assert.ok(run);
    const rows = runStateFacts.list(runId);
    const last = rows.at(-1);
    const execution = `${run.envelope.traceId}/eligible#${run.claimGeneration}.1`;
    const pair = rows.filter(({ fact }) => "execution" in fact && fact.execution === execution);
    assert.ok(last && pair.length === 2 && pair[0]?.fact.kind === "step-started" && pair[1]?.fact.kind === "step-finished" && pair[1].fact.outcome === "done");
    const extra = pair.map((row, index) => {
      const fact = row.fact;
      assert.ok("execution" in fact);
      return { ...row, cursor: PositiveIntSchema.parse(last.cursor + index + 1), fact: { ...fact, execution: execution.replace("/eligible#", "/confirmed#") } };
    });
    return { runStateFacts: { ...runStateFacts, list: id => id === runId ? [...rows, ...extra] : runStateFacts.list(id) } };
  };
}
