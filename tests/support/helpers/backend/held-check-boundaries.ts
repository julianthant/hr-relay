import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { vi } from "vitest";
import { lifecycleCommandId, RunLifecycleRefusedError } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import type { AuthorityRepositories } from "../../../../src/backend/storage/sqlite/authority-repositories.js";
import type { RunRecord } from "../../../../src/models/run/record.js";
import type { createEmergencyContactSaveWorld } from "./emergency-contact-save-world.js";
import { IsoInstantSchema, PositiveIntSchema } from "../../../../src/rules/identity/ids.js";
import type { refuseDamagedHistory } from "./held-check-replays.js";
import { resumeCheck } from "./held-check-interrupts.js";
import { checkAndRollBack } from "./held-check-renewal.js";
import { answerParkedSave, parkedSaveOf } from "./parked-save-answer.js";

type Member = Awaited<ReturnType<ReturnType<typeof createEmergencyContactSaveWorld>["memberFixture"]>>;
type Fixture = Pick<Member, "database" | "execution" | "clock" | "run">;
type Options = {
  choice: "Saved" | "resolve-write-absent" | "recheck-write";
  release: "pause" | "loss";
  stepped: boolean;
  tick?: boolean;
  resume?: Parameters<typeof resumeCheck>[3];
};
type Boundary = { target: string; sameInstant?: boolean; entered?: string | undefined };
export type InterruptedCheck = { parked: RunRecord; paused: RunRecord; originalVersion: number; enteredAt: string };

function interrupt({ database, execution, clock }: Fixture, run: RunRecord, release: Options["release"], copied: boolean) {
  assert.ok(run.lifecycle.state === "running");
  const { runId } = run.envelope;
  const claim = { workerId: run.lifecycle.workerId, claimGeneration: run.claimGeneration };
  if (release === "loss") {
    const lost = execution.lifecycle.requeue({ commandId: randomUUID(), runId, claim, expectedVersion: run.version, cause: "recovery" });
    assert.ok(lost.state === "recovery-required" && lost.parked);
    if (!copied) throw new RunLifecycleRefusedError({ state: "refused", refusal: { reason: "lost" } });
    return;
  }
  const commandId = randomUUID();
  const pause = execution.kernel.execute({ commandId, family: "run", type: "pause", source: "dashboard", requestedBy: "local-operator",
    requestedAt: clock.now().toISOString(), target: { runId, expectedVersion: run.version } });
  assert.equal(pause.state, "applied");
  if (!copied) return;
  const pending = database.authority.runs.get(runId)?.pause;
  assert.ok(pending?.state === "requested");
  assert.equal(pending.commandId, lifecycleCommandId("operator-pause", commandId));
  const id = lifecycleCommandId("executor-pause", { runId, generation: run.claimGeneration, commandId: pending.commandId });
  assert.equal(execution.lifecycle.acknowledgePause({ commandId: id, runId, claim }).state, "applied");
}

function startCheck({ database, execution, clock, run }: Fixture, { choice, resume, release }: Options) {
  const { runId } = run.envelope;
  const answer = () => assert.equal(answerParkedSave({ database, kernel: execution.kernel, clock }, runId, choice).state, "applied");
  const original = parkedSaveOf(database, runId).run;
  function pauseQueued() {
    const queued = database.authority.runs.get(runId);
    assert.ok(queued?.lifecycle.state === "queued");
    assert.equal(execution.lifecycle.pause({ commandId: randomUUID(), runId, expectedVersion: queued.version, origin: "shutdown" }).state, "applied");
  }
  answer();
  if (resume) {
    pauseQueued();
    const held = database.authority.runs.get(runId);
    assert.ok(held?.pause?.state === "paused");
    assert.ok(resumeCheck(database, clock, held, resume).envelope.continuation);
  }
  return (enteredAt: string): InterruptedCheck => {
    const parked = release === "loss" ? parkedSaveOf(database, runId).run : original;
    if (release === "loss") {
      answer();
      pauseQueued();
    }
    const paused = database.authority.runs.get(runId);
    assert.ok(paused?.pause?.state === "paused" && paused.lifecycle.state === "queued");
    return { parked, paused, originalVersion: original.version, enteredAt };
  };
}

function advanceOnRead(clock: Fixture["clock"], now: () => Date, remaining: readonly Boundary[]) {
  return vi.spyOn(clock, "now").mockImplementation(() => {
    if (!remaining[0]?.sameInstant) clock.advanceWall(1);
    return now();
  });
}

function finishedBoundary({ database, clock }: Fixture, run: RunRecord, boundary: Boundary, stepped: boolean) {
  const { runId, traceId } = run.envelope;
  const last = database.authority.runStateFacts.list(runId).at(-1)?.fact;
  if (last?.kind !== "step-finished") return false;
  if (stepped) clock.advanceWall(2);
  return last.execution === `${traceId}/${boundary.target}#${run.claimGeneration}.1`;
}

export async function walkCheck<T extends Boundary>(f: Fixture, options: Options, boundaries: readonly T[],
  check: (boundary: T, result: InterruptedCheck) => void) {
  const { database, clock } = f;
  const { runId } = f.run.envelope;
  const settle = startCheck(f, options);
  const transact = database.withAuthorityTransaction.bind(database);
  const now = clock.now.bind(clock);
  const remaining = [...boundaries];
  const tick = options.tick ? advanceOnRead(clock, now, remaining) : undefined;
  let final: { boundary: T; at: string } | undefined;
  let checking = false;
  const spy = vi.spyOn(database, "withAuthorityTransaction").mockImplementation(<Result>(work: (ports: AuthorityRepositories) => Result) => {
    const result = transact(work);
    if (checking || final || database.hasOpenTransaction()) return result;
    const run = database.authority.runs.get(runId);
    if (run?.lifecycle.state !== "running") return result;
    const boundary = remaining[0];
    const stepped = options.stepped && !boundary?.sameInstant;
    if (!boundary || !finishedBoundary(f, run, boundary, stepped)) return result;
    assert.equal(run.lifecycle.currentNodeId, boundary.entered);
    const at = run.lifecycle.heartbeatAt;
    const wall = now();
    if (!stepped) clock.advanceWall(2);
    if (remaining.length === 1) {
      final = { boundary, at };
      interrupt(f, run, options.release, false);
    } else {
      checking = true;
      checkAndRollBack(database, () => {
        interrupt(f, run, options.release, true);
        check(boundary, settle(at));
      });
      clock.setWall(wall);
      assert.deepEqual(database.authority.runs.get(runId), run);
      remaining.shift();
      checking = false;
    }
    return result;
  });
  try {
    await f.execution.execute(f.run, new AbortController().signal);
  } finally {
    tick?.mockRestore();
    spy.mockRestore();
  }
  assert.ok(final, `Check stopped before reaching ${remaining.map(row => row.target).join(", ")}`);
  check(final.boundary, settle(final.at));
}

export type Row = ReturnType<AuthorityRepositories["runStateFacts"]["list"]>[number];
export type Damage = Parameters<typeof refuseDamagedHistory>[3][number];
export const prerequisites = [
  { nodeId: "reference-fields-start", name: "Compare reference fields" },
  { nodeId: "reference-field-review-start", name: "reference-field-review-start" },
  { nodeId: "reference-fields-map-contact", name: "Compare reference fields" },
  { nodeId: "reference-field-review-map-contact", name: "reference-field-review-map-contact" },
];

export function changePair(runId: string, execution: string, change: (start: Row, finish: Row, rows: Row[]) => Row[]): Damage {
  return ({ runStateFacts }) => {
    const rows = runStateFacts.list(runId);
    const pair = rows.filter(row => "execution" in row.fact && row.fact.execution === execution);
    const [start, finish] = pair;
    assert.ok(pair.length === 2 && start?.fact.kind === "step-started" && finish?.fact.kind === "step-finished");
    const changed = change(start, finish, rows);
    return { runStateFacts: { ...runStateFacts, list: id => id === runId ? changed : runStateFacts.list(id) } };
  };
}

export function extraSkips(runId: string, traceId: string, generation: number, count = prerequisites.length): Damage[] {
  const reasons = ["condition-false", "operator-asserted", "required-evidence-unavailable", "step-omitted"] as const;
  const changes: Damage[] = [];
  for (const [index, { nodeId }] of prerequisites.slice(0, count).entries()) {
    const positions = index === count - 1 ? [0, 1, 2] : [0, 1];
    for (const offset of positions) changes.push(...reasons.map(notRunReason =>
      changePair(runId, `${traceId}/${nodeId}#${generation}.1`, (start, finish, rows) => {
        assert.ok(start.fact.kind === "step-started" && finish.fact.kind === "step-finished");
        const execution = `${traceId}/unplanned#${generation}.1`;
        const changed = [...rows];
        changed.splice(rows.indexOf(start) + offset, 0,
          { ...start, fact: { ...start.fact, execution } },
          { ...finish, fact: { ...finish.fact, execution, notRunReason } });
        return changed.map((row, i) => ({ ...row, cursor: PositiveIntSchema.parse(i + 1) }));
      })));
  }
  return changes;
}

export function splitFinish(runId: string, execution: string) {
  return changePair(runId, execution, (_start, finish, rows) => rows.map(row => row === finish && row.fact.kind === "step-finished"
    ? { ...row, fact: { ...row.fact, at: IsoInstantSchema.parse(new Date(Date.parse(row.fact.at) + 1).toISOString()) } } : row));
}

export function prefixDamage(runId: string, traceId: string, generation: number, count: number) {
  const changes = extraSkips(runId, traceId, generation, count);
  changes.push(splitFinish(runId, `${traceId}/${prerequisites[count - 1]?.nodeId}#${generation}.1`));
  for (const [index, { nodeId }] of prerequisites.slice(0, count).entries()) {
    const pair = (change: Parameters<typeof changePair>[2]) => changePair(runId, `${traceId}/${nodeId}#${generation}.1`, change);
    if (index + 1 < count) changes.push(pair((start, finish, rows) => rows.filter(row => row !== start && row !== finish)));
    changes.push(
      pair((start, _finish, rows) => rows.filter(row => row !== start)),
      pair((_start, finish, rows) => rows.filter(row => row !== finish)),
      pair((start, _finish, rows) => rows.map(row => row === start && row.fact.kind === "step-started" ? { ...row, fact: { ...row.fact, name: "wrong" } } : row)),
      pair((_start, finish, rows) => rows.map(row => row === finish && row.fact.kind === "step-finished"
        ? { ...row, fact: { ...row.fact, notRunReason: "condition-false" } } : row)),
      pair((start, finish, rows) => rows.map(row => row === start || row === finish ? { ...row, cursor: PositiveIntSchema.parse(1) } : row)),
    );
  }
  return changes;
}

export function insertSkip(execution: string, notRunReason: "condition-false" | "operator-asserted", after = false) {
  return (start: Row, finish: Row, rows: Row[]) => {
    assert.ok(start.fact.kind === "step-started" && finish.fact.kind === "step-finished");
    const changed = [...rows];
    const at = after ? finish.fact.at : start.fact.at;
    changed.splice(after ? rows.indexOf(finish) + 1 : rows.indexOf(start), 0,
      { ...start, fact: { ...start.fact, execution, at } },
      { ...finish, fact: { ...finish.fact, execution, at, outcome: "skipped", notRunReason } });
    return changed.map((row, index) => ({ ...row, cursor: PositiveIntSchema.parse(3 * (index + 1)) }));
  };
}

export const releases = ["pause", "loss"] as const;
