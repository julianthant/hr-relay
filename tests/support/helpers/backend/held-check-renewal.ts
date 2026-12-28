import type { AuthorityRepositories } from "../../../../src/backend/storage/sqlite/authority-repositories.js";
import { PositiveIntSchema } from "../../../../src/rules/identity/ids.js";
import type { RunRecord } from "../../../../src/models/run/record.js";
import type { WriteIntentRecord } from "../../../../src/rules/write-safety/write-safety.js";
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

export const histories = ["lost read", "lost prepare", "failed read", "stopped lookup", "lost stopped lookup", "lost commit", "stopped commit", "failed commit"] as const;

export function damagedRenewal({ runStateFacts }: AuthorityRepositories, { run, intent }: { run: RunRecord; intent: WriteIntentRecord }, history: typeof histories[number], stop: string) {
  const runId = WRITE_FIXTURE_RUN_ID;
  const read = history.endsWith("read");
  const facts = runStateFacts.list(runId);
  const last = facts.at(-1)?.fact;
  assert.ok(last && "execution" in last);
  const path = run.envelope.traceId + "/";
  const probe = path + run.envelope.startAt + "/probe#2";
  const role = history.endsWith("commit") ? "commit" : history === "lost prepare" ? "prepare" : "probe";
  assert.equal(last.execution, read ? path + "confirmed#2.1" : path + run.envelope.startAt + "/" + role + "#2");
  assert.equal(last.kind, history.startsWith("lost") ? "step-started" : "step-finished");
  if (history === "failed read") assert.ok(last.kind === "step-finished" && last.outcome === "failed");
  const damage: Damage[] = [
    ({ writeAttempts }) => ({ writeAttempts: { ...writeAttempts, listByIntent: id => {
      const attempts = writeAttempts.listByIntent(id);
      const current = attempts.at(-1);
      if (!current || id !== intent.writeIntentId) return attempts;
      return [...attempts, { ...current, generation: PositiveIntSchema.parse(current.generation + 1), outcome: { state: "attempting" as const } }];
    } } }),
    changeTail((rows, row) => {
      assert.ok("execution" in row.fact);
      return [...rows, { ...row, fact: { ...row.fact, execution: row.fact.execution + "2" } }];
    }),
    changeTail((rows, row) => [...rows, row, { ...row, cursor: PositiveIntSchema.parse(row.cursor + 1) }]),
    ({ lifecycleJournal }) => ({ lifecycleJournal: { ...lifecycleJournal, findRunRevision: (id, version, paused) =>
      id === runId && version === run.version ? undefined : lifecycleJournal.findRunRevision(id, version, paused) } }),
  ];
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
  if (history.endsWith("commit")) {
    checkCommit(facts, history === "lost commit" ? undefined : history === "failed commit" ? "failed" : "cancelled");
    damage.push(...commitDamage());
  }
  if (history.includes("stopped")) damage.push(...changedStop(stop));
  return damage;
}

export function checkCommit(facts: readonly Fact[], outcome?: "failed" | "cancelled") {
  const tail = facts.slice(outcome ? -6 : -5).map(({ fact }) => fact.kind === "step-started" ? fact.name
    : fact.kind === "step-finished" ? fact.outcome : fact.kind);
  assert.deepEqual(tail, ["probe", "done", "prepare", "done", "commit", ...(outcome ? [outcome] : [])]);
}

export function commitDamage(): Damage[] {
  return [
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
