import type { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { systemClock } from "../../src/rules/time/clock.js";
import { benchDatabase } from "./bench-sqlite.js";

const BASE_LIMIT_MS = 60_000;
const LIMIT_MS_PER_NOTIFICATION = 100;
const POLL_MS = 250;
const IdRows = z.array(z.strictObject({ id: z.string() }));
const CountRow = z.strictObject({ count: z.int() });

export const NotificationBacklog = z.strictObject({ expected: z.int(), published: z.int(), waitedMs: z.number() });

export function backlogLimitMs(expected: number) {
  return BASE_LIMIT_MS + expected * LIMIT_MS_PER_NOTIFICATION;
}

export function publishedRunCount(database: DatabaseSync, runIds: readonly string[]) {
  return CountRow.parse({ ...database.prepare(
    "SELECT count(DISTINCT run_id) AS count FROM notifications WHERE run_id IN (SELECT value FROM json_each(?))",
  ).get(JSON.stringify(runIds)) }).count;
}

export async function waitForNotificationBacklog(input: Readonly<{ expected: number; limitMs: number; pollMs: number; published: () => number }>) {
  const started = systemClock.monotonicMs();
  for (;;) {
    const published = input.published();
    const waitedMs = systemClock.monotonicMs() - started;
    if (waitedMs >= input.limitMs) {
      throw new Error(`run-detail-bench-backlog-undrained: ${String(published)} of ${String(input.expected)} notifications published after ${waitedMs.toFixed(0)} ms of ${String(input.limitMs)} ms`);
    }
    if (published === input.expected) return { expected: input.expected, published, waitedMs };
    await delay(Math.min(input.pollMs, input.limitMs - waitedMs));
  }
}

export function seededNotificationDrain(statePath: string) {
  using before = benchDatabase(statePath, { readOnly: true });
  const runIds = IdRows.parse(before.prepare("SELECT id FROM runs WHERE state='parked-gate'").all().map(row => ({ ...row }))).map(({ id }) => id);
  return async () => {
    using database = benchDatabase(statePath, { readOnly: true });
    const backlog = await waitForNotificationBacklog({ expected: runIds.length, limitMs: backlogLimitMs(runIds.length), pollMs: POLL_MS,
      published: () => publishedRunCount(database, runIds) });
    process.stderr.write(`Notification backlog: ${String(backlog.published)} published in ${backlog.waitedMs.toFixed(0)} ms before the first trial\n`);
    return backlog;
  };
}
