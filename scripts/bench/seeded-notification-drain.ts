import type { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { systemClock } from "../../src/rules/time/clock.js";
import { FingerprintSchema } from "../../src/rules/identity/ids.js";
import type { DashboardStreamEnvelope } from "../../src/models/dashboard/subscription.js";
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
    SELECT id, version, rowid AS ordinal, json_extract(publications_json, '$[#-1].sourceId') AS source
    FROM notifications WHERE run_id IN (SELECT value FROM json_each(?))
    ORDER BY rowid DESC LIMIT 1`).get(JSON.stringify(runIds));
  const target = z.strictObject({ id: z.string(), version: z.int(), ordinal: z.int(), source: FingerprintSchema }).parse({ ...row });
  const later = database.prepare("SELECT json_extract(publications_json, '$[#-1].sourceId') AS source FROM notifications WHERE rowid > ?");
  return { ...target, laterGap: (gaps: Set<string>) => gaps.size > 0 && later.all(target.ordinal).some(entry =>
    typeof entry.source === "string" && gaps.has(entry.source)) };
}

function replayStart(cursor: string, previous = 1) {
  return Math.max(previous, Number(cursor.slice(3)) - REPLAY_LOOKBACK);
}

type Delivery = {
  delivered: Set<string>;
  inbox: Map<string, number>;
  gaps: Set<string>;
  target?: ReturnType<typeof lastSource>;
  recovered: boolean;
};

type Replay = { cursor: number; generation?: number; lower?: number; upper?: number; consumed: number };

function gapAt(search: Replay, snapshot: string) {
  const end = Number(snapshot.slice(3));
  search.lower = search.cursor;
  if (search.upper === undefined || search.upper <= search.lower) {
    search.upper = end;
    const retained = replayStart(snapshot, search.cursor);
    if (retained > search.lower) {
      search.cursor = retained;
      return "gap";
    }
  }
  search.cursor = Math.ceil((search.lower + search.upper) / 2);
  return "gap";
}

function replayComplete(search: Replay, state: Delivery) {
  if (search.lower === undefined) return;
  search.upper = search.cursor;
  if (search.upper > search.lower + 1) {
    search.cursor = Math.floor((search.lower + search.upper) / 2);
    return "replay";
  }
  search.lower = undefined;
  search.upper = undefined;
  state.recovered = true;
}

function rememberInbox(event: Extract<DashboardStreamEnvelope, { type: "snapshot" }>, state: Delivery) {
  for (const row of event.rows) {
    if (row.model !== "notification-list" || row.value.state !== "available") continue;
    for (const notice of row.value.value) {
      if (notice.kind === "notification") state.inbox.set(notice.notificationId, notice.revision);
    }
  }
}

function confirmed(state: Delivery) {
  const target = state.target;
  if (!target) return false;
  if (state.delivered.has(target.source)) return true;
  if (!state.recovered || state.inbox.get(target.id) !== target.version) return false;
  return target.laterGap(state.gaps);
}

function beginGeneration(search: Replay, state: Delivery, event: Extract<DashboardStreamEnvelope, { type: "hello" }>) {
  search.generation = event.projectionGeneration;
  search.cursor = replayStart(event.cursor);
  search.consumed = 1;
  search.lower = undefined;
  search.upper = undefined;
  state.recovered = false;
  state.inbox.clear();
  state.gaps.clear();
}

function rememberPublication(search: Replay, state: Delivery, event: Extract<DashboardStreamEnvelope, { type: "notification-publication" }>) {
  if (search.lower === undefined) search.consumed = Math.max(search.consumed, Number(event.cursor.slice(3)));
  state.delivered.add(event.publication.sourceId);
  if (event.publication.notification.kind === "backfill-gap") state.gaps.add(event.publication.sourceId);
}

function consumeReplay(search: Replay, state: Delivery) {
  let head = 0;
  let resumed = false;
  return (event: DashboardStreamEnvelope) => {
    if (event.type === "hello") {
      head = Number(event.cursor.slice(3));
      if (event.projectionGeneration !== search.generation) {
        beginGeneration(search, state, event);
        return "replay";
      }
    }
    if (event.type === "health" && event.state === "live") resumed = true;
    if (event.type === "reset-required") {
      search.cursor = replayStart(event.cursor, search.consumed);
      search.lower = undefined;
      search.upper = undefined;
      return "reset";
    }
    if (event.type === "snapshot" && !resumed) {
      rememberInbox(event, state);
      return gapAt(search, event.cursor);
    }
    if (event.type === "notification-publication") {
      rememberPublication(search, state, event);
      if (confirmed(state)) return "delivered";
    }
    if (event.type === "change" && Number(event.cursor.slice(3)) > head) {
      if (replayComplete(search, state) === "replay") return "replay";
      if (confirmed(state)) return "delivered";
    }
    return undefined;
  };
}

async function observePublications(open: OpenStream, signal: AbortSignal, state: Delivery) {
  const search: Replay = { cursor: 1, consumed: 1 };
  for (;;) {
    signal.throwIfAborted();
    const response = await open(signal, search.generation === undefined ? undefined : {
      "Last-Event-ID": `pc:${String(search.cursor)}`, "Dashboard-Projection-Generation": String(search.generation),
    });
    const result = await readBenchStream(response, consumeReplay(search, state), []);
    if (result === "delivered") return;
    if (result !== "replay") await delay(POLL_MS, undefined, { signal });
  }
}

export async function drainSeededRuns(database: DatabaseSync, runIds: readonly string[], open: OpenStream, limitMs = backlogLimitMs(runIds.length)) {
  const expected = runIds.length;
  const controller = new AbortController();
  const state: Delivery = { delivered: new Set(), inbox: new Map(), gaps: new Set(), recovered: false };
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
    if (expected > 0) state.target = lastSource(database, runIds);
    for (;;) {
      controller.signal.throwIfAborted();
      const elapsed = systemClock.monotonicMs() - started;
      if (elapsed >= limitMs) throw new Error(`run-detail-bench-backlog-undrained: ${String(expected)} of ${String(expected)} notifications published but stream delivery unconfirmed after ${elapsed.toFixed(0)} ms of ${String(limitMs)} ms`);
      if (expected === 0 || confirmed(state)) return { ...backlog, streamWaitMs: elapsed - backlog.waitedMs };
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
