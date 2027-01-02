import { randomUUID } from "node:crypto";
import { vi } from "vitest";
import { lifecycleCommandId, RunLifecycleRefusedError, type RunRecordService } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import type { AuthorityDatabase } from "../synthetic-storage-admission.js";
import type { AuthorityRepositories } from "../../../../src/backend/storage/sqlite/authority-repositories.js";
import { IsoInstantSchema, PositiveIntSchema } from "../../../../src/rules/identity/ids.js";
import type { RunRecord } from "../../../../src/models/run/record.js";
import type { WriteIntentRecord } from "../../../../src/rules/write-safety/write-safety.js";
import { timelineCheckpointReference } from "../../../../src/models/events/timeline.js";
import type { refuseDamagedHistory } from "./held-check-replays.js";
import { WRITE_FIXTURE_RUN_ID } from "../../fixtures/write-sequencer-contracts.js";
import assert from "node:assert/strict";

type Fact = ReturnType<AuthorityRepositories["runStateFacts"]["list"]>[number];
type Damage = Parameters<typeof refuseDamagedHistory>[3][number];

function changeTail(change: (rows: Fact[], last: Fact) => Fact[]): Damage {
  return ({ runStateFacts }) => {
    const rows = [...runStateFacts.list(WRITE_FIXTURE_RUN_ID)];
    const last = rows.pop();
    assert.ok(last);
    const changed = change(rows, last);
    return { runStateFacts: { ...runStateFacts, list: id => id === WRITE_FIXTURE_RUN_ID ? changed : runStateFacts.list(id) } };
  };
}

function changedStop(command: string): Damage[] {
  return [
    ({ commands }) => ({ commands: { ...commands, get: id => id === command ? undefined : commands.get(id) } }),
    ({ commandAudits }) => ({ commandAudits: { ...commandAudits, findByCommand: id => {
      const audit = commandAudits.findByCommand(id);
      if (!audit || id !== command) return audit;
      return { ...audit, versionChanges: audit.versionChanges.map(change => ({ ...change, after: PositiveIntSchema.parse(change.before) })) };
    } } }),
  ];
}

export const histories = ["lost read", "lost prepare", "failed read", "stopped lookup", "lost stopped lookup", "lost commit", "stopped commit", "failed commit", "aborted read", "aborted commit"] as const;

export function damagedRenewal({ runStateFacts }: AuthorityRepositories, { run, intent }: { run: RunRecord; intent: WriteIntentRecord }, history: typeof histories[number], stop: string) {
  const runId = WRITE_FIXTURE_RUN_ID;
  const facts = runStateFacts.list(runId);
  assertRenewalTail(facts, run, history);
  const probe = run.envelope.traceId + "/" + run.envelope.startAt + "/probe#2";
  const damage = changedRenewal(intent.writeIntentId, run.version);
  if (history === "lost read") damage.push(changeTail((rows, row) => {
    assert.ok(row.fact.kind === "step-started");
    return [...rows, { ...row, fact: { ...row.fact, name: "foreign read" } }];
  }));
  if (history === "lost prepare") {
    const end = facts.at(-2)?.fact;
    assert.ok(end?.kind === "step-finished" && end.execution === probe && end.outcome === "done");
    damage.push(changeTail((rows, row) => [...rows.slice(0, -2), row]));
    damage.push(changeTail((rows, row) => [...rows.map(step => step.fact.kind === "step-finished" && step.fact.execution === probe
      ? { ...step, fact: { ...step.fact, outcome: "failed" as const } } : step), row]));
  }
  if (history === "failed read") damage.push(changeTail((rows, row) => {
    assert.ok(row.fact.kind === "step-finished");
    return [...rows, { ...row, fact: { ...row.fact, outcome: "cancelled" } }];
  }));
  if (history.startsWith("aborted")) damage.push(unauditedCancellation());
  if (history.endsWith("commit")) {
    checkCommit(facts, history === "lost commit" ? undefined : history === "stopped commit" ? "cancelled" : "failed");
    damage.push(...commitDamage());
  }
  if (history.includes("stopped")) damage.push(...changedStop(stop));
  return damage;
}

function assertRenewalTail(facts: readonly Fact[], run: RunRecord, history: typeof histories[number]) {
  const last = facts.at(-1)?.fact;
  assert.ok(last && "execution" in last);
  const path = run.envelope.traceId + "/";
  const read = history.endsWith("read");
  const role = history.endsWith("commit") ? "commit" : history === "lost prepare" ? "prepare" : "probe";
  assert.equal(last.execution, read ? path + "confirmed#2.1" : path + run.envelope.startAt + "/" + role + "#2");
  assert.equal(last.kind, history.startsWith("lost") ? "step-started" : "step-finished");
  if (history === "failed read" || history === "aborted read") assert.ok(last.kind === "step-finished" && last.outcome === "failed");
}

function changedRenewal(writeIntentId: string, parkVersion: number): Damage[] {
  const runId = WRITE_FIXTURE_RUN_ID;
  return [
    ({ writeAttempts }) => ({ writeAttempts: { ...writeAttempts, listByIntent: id => {
      const attempts = writeAttempts.listByIntent(id);
      const current = attempts.at(-1);
      if (!current || id !== writeIntentId) return attempts;
      return [...attempts, { ...current, generation: PositiveIntSchema.parse(current.generation + 1), outcome: { state: "attempting" as const } }];
    } } }),
    changeTail((rows, row) => {
      assert.ok("execution" in row.fact);
      return [...rows, { ...row, fact: { ...row.fact, execution: row.fact.execution + "2" } }];
    }),
    changeTail((rows, row) => [...rows, row, { ...row, cursor: PositiveIntSchema.parse(row.cursor + 1) }]),
    ({ lifecycleJournal }) => ({ lifecycleJournal: { ...lifecycleJournal, findRunRevision: (id, version, paused) =>
      id === runId && version === parkVersion ? undefined : lifecycleJournal.findRunRevision(id, version, paused) } }),
  ];
}

export function checkCommit(facts: readonly Fact[], outcome?: "failed" | "cancelled") {
  const tail = facts.slice(outcome ? -6 : -5).map(({ fact }) => fact.kind === "step-started" ? fact.name
    : fact.kind === "step-finished" ? fact.outcome : fact.kind);
  assert.deepEqual(tail, ["probe", "done", "prepare", "done", "commit", ...(outcome ? [outcome] : [])]);
}

export function commitDamage(): Damage[] {
  return [
    changeTail((rows, row) => [...rows, row].map(step => step.fact.kind === "step-started" && step.fact.execution.endsWith("/commit#2")
      ? { ...step, fact: { ...step.fact, at: IsoInstantSchema.parse("2000-01-01T00:00:00.000Z") } } : step)),
    changeTail((rows, row) => [...rows, row].map(step => step.fact.kind === "step-finished" && step.fact.execution.endsWith("/prepare#2")
      ? { ...step, fact: { ...step.fact, outcome: "failed" as const } } : step)),
    changeTail((rows, row) => [...rows, row].map(step => step.fact.kind === "step-started" && step.fact.execution.endsWith("/commit#2")
      ? { ...step, fact: { ...step.fact, name: "verify" } } : step)),
    changeTail((rows, row) => {
      assert.ok("execution" in row.fact);
      const { execution, attempt, at } = row.fact;
      const start = row.fact.kind === "step-started" ? [row] : [];
      return [...rows, ...start, { ...row, cursor: PositiveIntSchema.parse(row.cursor + start.length),
        fact: { kind: "step-finished", execution, attempt, at, outcome: "done", notRunReason: null } }];
    }),
  ];
}

type EntryPrerequisite = { nodeId: string; name: string };

function assertEntryPrefix(database: AuthorityDatabase, run: RunRecord, prerequisites: readonly EntryPrerequisite[]) {
  assert.ok(run.lifecycle.state === "running");
  const { runId, traceId, attempt } = run.envelope;
  const { workerId, claimedAt } = run.lifecycle;
  const facts = database.authority.runStateFacts.list(runId);
  const claims = facts.filter(row => row.fact.kind === "claimed");
  assert.equal(claims.length, Number(run.claimGeneration));
  const claim = facts.at(-1 - prerequisites.length * 2);
  assert.equal(claim?.fact.kind, "claimed");
  assert.deepEqual(claim, claims.at(-1));
  assert.ok(claim);
  assert.deepEqual(claim.fact, { kind: "claimed", workerId, attempt, at: claimedAt });
  const steps = facts.filter(row => row.cursor > claim.cursor);
  assert.deepEqual(steps.map(({ fact }) => {
    assert.ok("at" in fact);
    const { at, ...event } = fact;
    assert.ok(Date.parse(at) >= Date.parse(claimedAt));
    return event;
  }), prerequisites.flatMap(({ nodeId, name }) => {
    const identity = { attempt, execution: `${traceId}/${nodeId}#${run.claimGeneration}.1` };
    return [{ kind: "step-started", ...identity, name }, { kind: "step-finished", ...identity, outcome: "skipped", notRunReason: "step-omitted" }];
  }));
  for (const [index, row] of steps.entries()) {
    const previous: Fact = steps[index - 1] ?? claim;
    assert.equal(row.runId, runId);
    assert.ok(row.cursor > previous.cursor);
    assert.ok("at" in row.fact && "at" in previous.fact && Date.parse(row.fact.at) >= Date.parse(previous.fact.at));
  }
  return facts;
}

export async function loseCheckAtEntry({ database, execution: { lifecycle } }: { database: AuthorityDatabase; execution: { lifecycle: RunRecordService } },
  { runId, nodeId, boundary, prerequisites = [] }: { runId: string; nodeId: string; boundary: "entry" | "replay";
    prerequisites?: readonly EntryPrerequisite[] }, execute: () => Promise<unknown>) {
  const transact = database.withAuthorityTransaction.bind(database);
  let released = false;
  let factsAtLoss: readonly Fact[] = [];
  const initial = database.authority.runs.get(runId);
  assert.ok(initial);
  const { workflow, itemId } = initial.envelope;
  const checkpoint = database.authority.runCheckpoints.latest(workflow, itemId, nodeId);
  const release = () => {
    const run = database.authority.runs.get(runId);
    assert.ok(run?.lifecycle.state === "running" && run.lifecycle.currentNodeId === nodeId);
    factsAtLoss = assertEntryPrefix(database, run, prerequisites);
    released = true;
    const claim = { workerId: run.lifecycle.workerId, claimGeneration: run.claimGeneration };
    const result = lifecycle.requeue({ commandId: randomUUID(), runId, claim, expectedVersion: run.version, cause: "recovery" });
    assert.ok(result.state === "recovery-required" && result.parked);
    throw new RunLifecycleRefusedError({ state: "refused", refusal: { reason: "lost" } });
  };
  const intercept = vi.spyOn(database, "withAuthorityTransaction").mockImplementation(<Result>(work: (ports: AuthorityRepositories) => Result) => {
    if (released || database.hasOpenTransaction()) return transact(work);
    if (boundary === "replay") {
      const current = database.authority.runs.get(runId);
      assert.ok(current);
      const key = { runId, nodeId, claimGeneration: current.claimGeneration };
      if (database.authority.timelineEvents.get(lifecycleCommandId("timeline-checkpoint-replayed", key))) release();
    }
    const result = transact(work);
    const current = database.authority.runs.get(runId);
    if (boundary === "entry" && current?.lifecycle.state === "running" && current.lifecycle.currentNodeId === nodeId) release();
    return result;
  });
  try {
    await execute();
  } finally { intercept.mockRestore(); }
  assert.equal(released, true);
  return assertLostCheck(database, initial, { nodeId, boundary }, { checkpoint, factsAtLoss });
}

function assertLostCheck(database: AuthorityDatabase, initial: RunRecord, { nodeId, boundary }: { nodeId: string; boundary: "entry" | "replay" },
  { checkpoint, factsAtLoss }: { checkpoint: ReturnType<AuthorityRepositories["runCheckpoints"]["latest"]>; factsAtLoss: readonly Fact[] }) {
  const { runId, workflow, itemId } = initial.envelope;
  const parked = database.authority.runs.get(runId);
  assert.ok(parked?.lifecycle.state === "parked-write");
  const id = lifecycleCommandId("timeline-checkpoint-replayed", { runId, nodeId, claimGeneration: parked.claimGeneration });
  const replay = database.authority.timelineEvents.get(id);
  assert.equal(Boolean(replay), boundary === "replay");
  if (boundary === "replay") {
    assert.ok(checkpoint?.assertion);
    assert.deepEqual(replay?.payload, { kind: "checkpoint-replayed", runId, workflow: parked.envelope.workflow,
      attempt: parked.envelope.attempt, claimGeneration: parked.claimGeneration, checkpoint: timelineCheckpointReference(checkpoint) });
  }
  assert.deepEqual(database.authority.runCheckpoints.latest(workflow, itemId, nodeId), checkpoint);
  assert.deepEqual(database.authority.runStateFacts.list(runId), factsAtLoss);
  return parked;
}

function finishDamage(): Damage[] {
  return [
    changeTail((rows, row) => [...rows, row, { ...row, cursor: PositiveIntSchema.parse(row.cursor + 1) }]),
    changeTail((rows, row) => {
      assert.ok(row.fact.kind === "step-finished");
      return [...rows, { ...row, fact: { ...row.fact, attempt: PositiveIntSchema.parse(row.fact.attempt + 1) } }];
    }),
  ];
}

export function unauditedCancellation(): Damage {
  return changeTail((rows, row) => {
    assert.ok(row.fact.kind === "step-finished" && row.fact.outcome === "failed");
    return [...rows, { ...row, fact: { ...row.fact, outcome: "cancelled" } }];
  });
}

export function probeFinishDamage(): Damage[] {
  return [...finishDamage(), changeTail(rows => rows)];
}

export function commitFinishDamage(): Damage[] {
  return [...finishDamage(), ...commitDamage(), changeTail((rows, row) => {
    assert.ok(row.fact.kind === "step-finished");
    return [...rows, { ...row, fact: { ...row.fact, outcome: "done" } }];
  })];
}

export function interruptDamage(): Damage[] {
  return [
    ({ lifecycleJournal }) => ({ lifecycleJournal: { ...lifecycleJournal, findRunPause: () => undefined } }),
    ({ commands }) => ({ commands: { ...commands, listRunPauses: () => [] } }),
  ];
}

export async function beforeHold(database: AuthorityDatabase, role: "probe" | "commit", act: () => void, execute: () => Promise<unknown>) {
  const transact = database.withAuthorityTransaction.bind(database);
  let reached = false;
  const finished = () => {
    const run = database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
    const last = database.authority.runStateFacts.list(WRITE_FIXTURE_RUN_ID).at(-1)?.fact;
    return run?.lifecycle.state === "running" && last?.kind === "step-finished" && last.execution.endsWith(`/${role}#${run.claimGeneration}`);
  };
  const intercept = vi.spyOn(database, "withAuthorityTransaction").mockImplementation(<Result>(work: (ports: AuthorityRepositories) => Result) => {
    if (!reached && !database.hasOpenTransaction() && finished()) {
      reached = true;
      act();
    }
    return transact(work);
  });
  try {
    await execute();
  } finally { intercept.mockRestore(); }
  assert.equal(reached, true);
}

export function checkAndRollBack(database: AuthorityDatabase, check: () => void) {
  const rollback = new Error("discard synthetic Check branch");
  try {
    database.withAuthorityTransaction(() => {
      check();
      throw rollback;
    });
  } catch (error) {
    if (error !== rollback) throw error;
    return;
  }
  assert.fail("Check branch committed");
}
