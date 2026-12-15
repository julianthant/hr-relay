import type { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { systemClock } from "../../src/rules/time/clock.js";
import { FingerprintSchema } from "../../src/rules/identity/ids.js";
import { readBenchStream } from "./run-detail-stream.js";
import { benchDatabase } from "./bench-sqlite.js";

const BASE_LIMIT_MS = 60_000;
const LIMIT_MS_PER_NOTIFICATION = 100;
const POLL_MS = 250;
const REPLAY_LOOKBACK = 255;
const IdRows = z.array(z.strictObject({ id: z.string() }));
const CountRow = z.strictObject({ count: z.int() });

export const NotificationBacklog = z.strictObject({ expected: z.int(), published: z.int(), waitedMs: z.number(), streamWaitMs: z.number() });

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

type OpenStream = (signal: AbortSignal, headers?: HeadersInit) => Promise<Response>;

function lastSource(database: DatabaseSync, runIds: readonly string[]) {
  const row = database.prepare(`
    SELECT json_extract(publications_json, '$[#-1].sourceId') AS source
    FROM notifications WHERE run_id IN (SELECT value FROM json_each(?))
    ORDER BY rowid DESC LIMIT 1`).get(JSON.stringify(runIds));
  return FingerprintSchema.parse(row?.source);
}

function replayStart(cursor: string, previous = 1) {
  return Math.max(previous, Number(cursor.slice(3)) - REPLAY_LOOKBACK);
}

async function observePublications(open: OpenStream, signal: AbortSignal, state: { delivered: Set<string>; source?: string }) {
  let generation: number | undefined;
  let cursor = 1;
  for (;;) {
    signal.throwIfAborted();
    const response = await open(signal, generation === undefined ? undefined : {
      "Last-Event-ID": `pc:${String(cursor)}`, "Dashboard-Projection-Generation": String(generation),
    });
    const result = await readBenchStream(response, event => {
      if (event.type === "hello" && event.projectionGeneration !== generation) {
        generation = event.projectionGeneration;
        cursor = replayStart(event.cursor);
        return "replay";
      }
      if (event.type === "reset-required") {
        cursor = replayStart(event.cursor, cursor);
        return "reset";
      }
      if (event.type === "snapshot") {
        const retained = replayStart(event.cursor, cursor);
        cursor = retained > cursor ? retained : Math.floor((cursor + Number(event.cursor.slice(3))) / 2);
        return "gap";
      }
      if (event.type === "notification-publication") {
        cursor = Number(event.cursor.slice(3));
        state.delivered.add(event.publication.sourceId);
        if (state.source === event.publication.sourceId) return "delivered";
      }
      return undefined;
    }, []);
    if (result === "delivered") return;
    if (result !== "replay") await delay(POLL_MS, undefined, { signal });
  }
}

export async function drainSeededRuns(database: DatabaseSync, runIds: readonly string[], open: OpenStream, limitMs = backlogLimitMs(runIds.length)) {
  const expected = runIds.length;
  const controller = new AbortController();
  const state: { delivered: Set<string>; source?: string } = { delivered: new Set() };
  const started = systemClock.monotonicMs();
  const stream = expected === 0 ? undefined : observePublications(open, controller.signal, state).catch((error: unknown) => {
    if (!controller.signal.aborted) controller.abort(error);
  });
  try {
    const backlog = await waitForNotificationBacklog({ expected, limitMs, pollMs: POLL_MS,
      published: () => {
        controller.signal.throwIfAborted();
        return publishedRunCount(database, runIds);
      } });
    if (expected > 0) state.source = lastSource(database, runIds);
    for (;;) {
      controller.signal.throwIfAborted();
      const elapsed = systemClock.monotonicMs() - started;
      if (elapsed >= limitMs) throw new Error(`run-detail-bench-backlog-undrained: ${String(expected)} of ${String(expected)} notifications published but stream delivery unconfirmed after ${elapsed.toFixed(0)} ms of ${String(limitMs)} ms`);
      if (state.source === undefined || state.delivered.has(state.source)) return { ...backlog, streamWaitMs: elapsed - backlog.waitedMs };
      await delay(Math.min(POLL_MS, limitMs - elapsed));
    }
  } finally {
    controller.abort();
    await stream;
  }
}

export function seededNotificationDrain(statePath: string) {
  using before = benchDatabase(statePath, { readOnly: true });
  const runIds = IdRows.parse(before.prepare("SELECT id FROM runs WHERE state='parked-gate'").all().map(row => ({ ...row }))).map(({ id }) => id);
  return async (origin: string, day: string) => {
    using database = benchDatabase(statePath, { readOnly: true });
    const backlog = await drainSeededRuns(database, runIds, (signal, headers) => fetch(`${origin}/events/v1?topics=dashboard-day:${day}`, { signal, headers }));
    process.stderr.write(`Notification backlog: ${String(backlog.published)} published in ${backlog.waitedMs.toFixed(0)} ms, stream delivery in another ${backlog.streamWaitMs.toFixed(0)} ms before the first trial\n`);
    return backlog;
  };
}
