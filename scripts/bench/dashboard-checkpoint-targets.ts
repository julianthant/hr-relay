import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { CheckpointTargets } from "./dashboard-checkpoint-screens.js";
import type { SeededStoreSize } from "./seeded-store-options.js";

const TargetSchema = z.strictObject({ runId: z.uuid(), day: z.iso.date(), enqueuedAt: z.string() });
const CountSchema = z.strictObject({ runs: z.int(), paused: z.int() });
type CheckpointSize = SeededStoreSize & { logPush?: boolean };
type Reader = Pick<DatabaseSync, "prepare">;
type Target = z.infer<typeof TargetSchema>;

function latest(databases: readonly Reader[], filter: string): Target | undefined {
  return databases.flatMap(database => {
    const row = TargetSchema.safeParse(database.prepare(`SELECT id AS runId, local_day AS day, enqueued_at AS enqueuedAt FROM runs
      WHERE state = 'terminal' AND outcome = 'done' AND ${filter}
      ORDER BY enqueued_at DESC, id DESC LIMIT 1`).get());
    return row.success ? [row.data] : [];
  }).sort((a, b) => b.enqueuedAt.localeCompare(a.enqueuedAt) || b.runId.localeCompare(a.runId))[0];
}

export function checkpointTargets(databases: readonly Reader[], data: "copy" | "seeded"): CheckpointTargets {
  const logs = latest(databases, "parent_id IS NULL AND workflow IS NOT 'ocr'");
  if (logs === undefined) throw new Error("checkpoint-logs-run-missing");
  const review = latest(data === "seeded" ? databases.slice(0, 1) : databases, "workflow IS 'ocr'");
  if (review === undefined) throw new Error("checkpoint-review-run-missing");
  return { data, logs: { runId: logs.runId, day: logs.day }, review: { runId: review.runId, day: review.day } };
}

export function assertSeededCounts(databases: Readonly<{ state: Reader; archive: Reader }>, size: CheckpointSize): void {
  for (const database of [databases.state, databases.archive]) {
    const counts = CountSchema.parse(database.prepare("SELECT count(*) AS runs, count(*) FILTER (WHERE pause_state = 'paused') AS paused FROM runs").get());
    const expectedRuns = database === databases.state ? size.runs + 2 + Number(size.logPush === true) : size.runs;
    if (counts.runs !== expectedRuns) throw new Error("checkpoint-seeded-runs-mismatch");
    if (counts.paused !== size.pausedRuns) throw new Error("checkpoint-seeded-paused-mismatch");
  }
}

export async function readCheckpointTargets(stateRoot: string, seeded?: CheckpointSize): Promise<CheckpointTargets> {
  const { openReadOnlyDatabase } = await import("../../src/backend/storage/sqlite/readonly-authority-snapshot.js");
  const state = openReadOnlyDatabase(join(stateRoot, "state.db"), 250);
  try {
    if (seeded === undefined) return checkpointTargets([state], "copy");
    const archive = openReadOnlyDatabase(join(stateRoot, "files", "imported-history.sqlite"), 250);
    try {
      assertSeededCounts({ state, archive }, seeded);
      return checkpointTargets([state, archive], "seeded");
    } finally { archive.close(); }
  } finally { state.close(); }
}
