import type { RunRecord } from "../../src/models/run/record.js";
import { personLookupDescriptor } from "../support/helpers/registered-workflows.js";
import { enqueueRun, startRunning, type SeedContext } from "./dashboard-run-seed.js";
import { cancel, claimOf, taskSpan, terminalizeDone, terminalizeFailed } from "./dashboard-run-outcomes.js";

export const PERF_FIXTURE_PROFILE = Object.freeze({
  day: "2026-08-12",
  neighbouringDays: Object.freeze(["2026-08-10", "2026-08-11", "2026-08-13"] as const),
  dayRunCount: 1240,
  neighbouringDayRunCount: 120,
  operationMemberCount: 108,
  daySingles: Object.freeze({
    done: 700,
    failed: 180,
    cancelled: 60,
    running: 5,
    awaitingApproval: 3,
    queued: 183,
  }),

  receiptRunCount: 175,
  factRunCount: 350,

  notesPerRun: 13,
  noteBearingRunCount: 1600,
  minimumNoteLines: 20_000,
} as const);

const PERF_FIXTURE_WORKFLOW = personLookupDescriptor.id;

export const SEEDS = Object.freeze({
  done: 1_000,
  failed: 2_000,
  cancelled: 3_000,
  running: 4_000,
  awaitingApproval: 4_100,
  queued: 5_000,
  operation: 6_000,
  operationMember: 6_001,
  neighbouring: 10_000,
});

const TERMINAL_WORKERS = Object.freeze(["perf-worker-1", "perf-worker-2", "perf-worker-3"] as const);

interface SeededRun {
  readonly runId: string;
  readonly day: string;
  readonly traceId: string;
  readonly workflow: string;
  readonly attempt: number;
}

export interface SeedTally {
  readonly all: SeededRun[];
  readonly doneRunIds: string[];
  dayRunCount: number;
  neighbouringRunCount: number;
}

function remember(tally: SeedTally, run: RunRecord, day: string): void {
  tally.all.push({
    runId: run.envelope.runId,
    day,
    workflow: run.envelope.workflow,
    traceId: run.envelope.traceId,
    attempt: run.envelope.attempt,
  });
  if (day === PERF_FIXTURE_PROFILE.day) tally.dayRunCount += 1;
  else tally.neighbouringRunCount += 1;
}

export function seedClaimedRuns(context: SeedContext, tally: SeedTally): void {
  const { day, daySingles } = PERF_FIXTURE_PROFILE;
  let workerTurn = 0;
  const nextWorker = (): string => {
    const worker = TERMINAL_WORKERS[workerTurn % TERMINAL_WORKERS.length];
    workerTurn += 1;
    return worker;
  };

  for (let index = 0; index < daySingles.done; index += 1) {
    const seed = SEEDS.done + index;
    const run = startRunning(context, { seed, day, title: `EID 108${String(70000 + index)}` }, nextWorker(), "active-status");
    taskSpan(context, run, "searching", "done");
    taskSpan(context, run, "cross-verify", "done");
    taskSpan(context, run, "active-status", "done");
    const { runId, traceId, attempt, enqueuedAt } = run.envelope;
    context.database.authority.runStateFacts.step(runId, claimOf(run), {
      kind: "step-finished", attempt, execution: `${traceId}/active-status#1`, at: enqueuedAt, outcome: "done", notRunReason: null,
      queueFacts: index % 2 === 0 ? [{ key: "hr-status", value: "Active" }] : [],
    });
    terminalizeDone(context, run);
    tally.doneRunIds.push(run.envelope.runId);
    remember(tally, run, day);
  }
  for (let index = 0; index < daySingles.failed; index += 1) {
    const seed = SEEDS.failed + index;
    const run = startRunning(context, { seed, day, title: `EID 106${String(90000 + index)}` }, nextWorker(), "crm-dates");
    taskSpan(context, run, "searching", "done");
    taskSpan(context, run, "crm-dates", "failed");
    terminalizeFailed(context, run, seed);
    remember(tally, run, day);
  }
  for (let index = 0; index < daySingles.cancelled; index += 1) {
    const seed = SEEDS.cancelled + index;
    const run = startRunning(context, { seed, day, title: `EID 102${String(20000 + index)}` }, nextWorker(), "searching");
    taskSpan(context, run, "searching", "done");
    cancel(context, run);
    remember(tally, run, day);
  }
  seedApprovalRuns(context, tally);
  seedNeighbouringRuns(context, tally, nextWorker);
  seedRunningRuns(context, tally);
}

function seedApprovalRuns(context: SeedContext, tally: SeedTally) {
  const { day, daySingles } = PERF_FIXTURE_PROFILE;
  for (let index = 0; index < daySingles.awaitingApproval; index += 1) {
    const seed = SEEDS.awaitingApproval + index;
    const run = startRunning(
      context,
      { seed, day, title: `EID 105${String(50000 + index)}` },
      TERMINAL_WORKERS[index],
      "cross-verify",
    );
    taskSpan(context, run, "searching", "done");
    context.spans.emit({
      t: "gate.opened",
      ts: run.envelope.enqueuedAt,
      workflow: PERF_FIXTURE_WORKFLOW,
      runId: run.envelope.runId,
      attempt: 1,
      traceId: run.envelope.traceId,
      spanPath: `${run.envelope.traceId}/cross-verify#1`,
      gate: "identity-review",
    });
    const parked = context.database.authority.runs.transition({
      runId: run.envelope.runId, expectedVersion: run.version, claim: claimOf(run),
      now: run.envelope.enqueuedAt,
      lifecycle: { state: "parked-gate", gateId: "identity-review", resumeAt: "cross-verify",
        parkedAt: run.envelope.enqueuedAt },
    });
    if (parked.state !== "applied") throw new Error(`perf gate fixture did not park: ${parked.state}`);
    remember(tally, run, day);
  }
}

function seedNeighbouringRuns(context: SeedContext, tally: SeedTally, nextWorker: () => string) {
  const { neighbouringDays } = PERF_FIXTURE_PROFILE;
  for (const [dayIndex, neighbouringDay] of neighbouringDays.entries()) {
    const base = SEEDS.neighbouring + dayIndex * 1_000;
    for (let index = 0; index < PERF_FIXTURE_PROFILE.neighbouringDayRunCount / 2; index += 1) {
      const seed = base + index;
      const run = startRunning(
        context,
        { seed, day: neighbouringDay, title: `EID 109${String(10000 + seed)}` },
        nextWorker(),
        "active-status",
      );
      taskSpan(context, run, "searching", "done");
      taskSpan(context, run, "active-status", "done");
      terminalizeDone(context, run);
      tally.doneRunIds.push(run.envelope.runId);
      remember(tally, run, neighbouringDay);
    }
  }
}

function seedRunningRuns(context: SeedContext, tally: SeedTally) {
  const { day, daySingles } = PERF_FIXTURE_PROFILE;
  for (let index = 0; index < daySingles.running; index += 1) {
    const seed = SEEDS.running + index;
    const run = startRunning(
      context,
      { seed, day, title: `EID 104${String(40000 + index)}`, separations: index >= 3 },
      index < 3 ? TERMINAL_WORKERS[index] : `perf-separation-worker-${String(index - 2)}`,
      index < 3 ? "searching" : "kuali-extraction",
    );
    taskSpan(context, run, index < 3 ? "searching" : "kuali-extraction");
    remember(tally, run, day);
  }
}

export function seedQueuedRuns(context: SeedContext, tally: SeedTally): void {
  const { day, neighbouringDays, daySingles, operationMemberCount } = PERF_FIXTURE_PROFILE;
  for (let index = 0; index < daySingles.queued; index += 1) {
    const seed = SEEDS.queued + index;
    remember(tally, enqueueRun(context, { seed, day, title: `EID 103${String(30000 + index)}` }), day);
  }
  remember(
    tally,
    enqueueRun(context, {
      seed: SEEDS.operation,
      day,
      title: `Onboarding packet — ${String(operationMemberCount)} people`,
      shape: "operation",
    }),
    day,
  );
  for (let index = 0; index < operationMemberCount; index += 1) {
    remember(
      tally,
      enqueueRun(context, {
        seed: SEEDS.operationMember + index,
        day,
        title: `Member ${String(index + 1)}`,
        shape: "operation-member",
        parentSeed: SEEDS.operation,
      }),
      day,
    );
  }
  for (const [dayIndex, neighbouringDay] of neighbouringDays.entries()) {
    const base = SEEDS.neighbouring + dayIndex * 1_000 + 500;
    for (let index = 0; index < PERF_FIXTURE_PROFILE.neighbouringDayRunCount / 2; index += 1) {
      const seed = base + index;
      remember(
        tally,
        enqueueRun(context, { seed, day: neighbouringDay, title: `EID 107${String(70000 + seed)}` }),
        neighbouringDay,
      );
    }
  }
}

const NOTE_LEVELS = Object.freeze(["step", "step", "step", "warn", "step", "step", "error"] as const);

export function seedNotes(context: SeedContext, tally: SeedTally): number {
  const { notesPerRun, noteBearingRunCount } = PERF_FIXTURE_PROFILE;
  let lines = 0;
  for (const run of tally.all.slice(0, noteBearingRunCount)) {
    context.clock.setWall(new Date(`${run.day}T09:30:00.000-07:00`));
    for (let index = 0; index < notesPerRun; index += 1) {
      context.notes.emitNote({
        workflow: run.workflow,
        address: {
          runId: run.runId,
          attempt: run.attempt,
          traceId: run.traceId,
          spanPath: run.traceId,
        },
        level: NOTE_LEVELS[index % NOTE_LEVELS.length],
        message: `step ${String(index + 1)} of the person lookup — UCPath person search page ${String(index)}`,
      });
      lines += 1;
    }
  }
  return lines;
}
