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
const IdRows = z.array(z.strictObject({ id: z.string() }));
const CountRow = z.strictObject({ count: z.int() });

export const NotificationBacklog = z.strictObject({ expected: z.int(), published: z.int(), waitedMs: z.number(), streamWaitMs: z.number(), gapNotices: z.int() });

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
    SELECT rowid AS ordinal, json_extract(publications_json, '$[#-1].sourceId') AS source
    FROM notifications WHERE run_id IN (SELECT value FROM json_each(?))
    ORDER BY rowid DESC LIMIT 1`).get(JSON.stringify(runIds));
  const target = z.strictObject({ ordinal: z.int(), source: FingerprintSchema }).parse({ ...row });
  const notices = database.prepare(`
    SELECT json_extract(publications_json, '$[#-1].sourceId') AS source,
      json_extract(publications_json, '$[#-1].event.requestedCursor') AS cursor,
      json_extract(publications_json, '$[#-1].event.projectionGeneration') AS generation
    FROM notifications WHERE rowid > ? AND json_extract(publications_json, '$[#-1].event.kind') = 'backfill-gap' ORDER BY rowid`);
  return { source: target.source, notices: () => notices.all(target.ordinal) };
}

type Delivery = {
  delivered: Set<string>;
  live?: { generation: number };
  probing: boolean;
  target?: ReturnType<typeof lastSource>;
};

function confirmed(state: Delivery) {
  const target = state.target;
  return target && (state.delivered.has(target.source)
    || target.notices().some(row => state.delivered.has(FingerprintSchema.parse(row.source))));
}

function drained(state: Delivery) {
  if (state.probing || !state.target) return false;
  const newest = state.target.notices().at(-1);
  return state.delivered.has(newest ? FingerprintSchema.parse(newest.source) : state.target.source);
}

function recordPublication(state: Delivery, event: Extract<DashboardStreamEnvelope, { type: "notification-publication" }>) {
  const { sourceId, notification } = event.publication;
  state.delivered.add(sourceId);
  if (state.target?.source !== sourceId && notification.kind !== "backfill-gap") return undefined;
  return drained(state) ? "delivered" : undefined;
}

function consumeListener(state: Delivery) {
  let generation: number | undefined;
  return (event: DashboardStreamEnvelope) => {
    if (event.type === "reset-required") return "reset";
    if (event.type === "hello") generation = event.projectionGeneration;
    if (event.type === "health" && event.state === "live" && generation !== undefined) state.live ??= { generation };
    if (event.type === "notification-publication") return recordPublication(state, event);
    return undefined;
  };
}

function consumeProbe(state: Delivery) {
  let head = 0;
  let live = false;
  return (event: DashboardStreamEnvelope) => {
    if (event.type === "reset-required") return "reset";
    if (event.type === "hello") head = Number(event.cursor.slice(3));
    if (event.type === "health" && event.state === "live") live = true;
    if (event.type === "notification-publication") return recordPublication(state, event);
    if (event.type === "snapshot" && !live) return "gap";
    if (event.type === "change" && Number(event.cursor.slice(3)) > head) return "replayed";
    return undefined;
  };
}

async function followStream(open: OpenStream, signal: AbortSignal, state: Delivery) {
  for (;;) {
    signal.throwIfAborted();
    const response = await open(signal);
    const result = await readBenchStream(response, consumeListener(state), []);
    state.live = undefined;
    if (result === "delivered") return;
    await delay(POLL_MS, undefined, { signal });
  }
}

async function probe(open: OpenStream, signal: AbortSignal, state: Delivery) {
  const nextCursor = new Map<number, number>();
  let lastGapListener: Delivery["live"];
  while (!drained(state)) {
    signal.throwIfAborted();
    const listener = state.live;
    if (listener && (listener !== lastGapListener || !confirmed(state))) {
      const { generation } = listener;
      const cursor = nextCursor.get(generation) ?? 1;
      const requested = `pc:${String(cursor)}`;
      state.probing = true;
      const response = await open(signal, {
        "Last-Event-ID": requested, "Dashboard-Projection-Generation": String(generation),
      });
      const result = await readBenchStream(response, consumeProbe(state), []);
      state.probing = false;
      if (result === "gap" || state.target?.notices().some(row => row.cursor === requested && row.generation === generation)) {
        nextCursor.set(generation, cursor + 1);
        lastGapListener = listener;
      }
    }
    await delay(POLL_MS, undefined, { signal });
  }
}

export async function drainSeededRuns(database: DatabaseSync, runIds: readonly string[], open: OpenStream, limitMs = backlogLimitMs(runIds.length)) {
  const expected = runIds.length;
  const controller = new AbortController();
  const { signal } = controller;
  const state: Delivery = { delivered: new Set(), probing: false };
  const started = systemClock.monotonicMs();
  const fail = (error: unknown) => {
    if (!signal.aborted) controller.abort(error);
  };
  const listener = expected === 0 ? undefined : followStream(open, signal, state).catch(fail);
  let replay: Promise<void> | undefined;
  try {
    const backlog = await waitForNotificationBacklog({ expected, limitMs, pollMs: POLL_MS,
      published: () => {
        signal.throwIfAborted();
        return publishedRunCount(database, runIds);
      } });
    if (expected > 0) {
      state.target = lastSource(database, runIds);
      replay = probe(open, signal, state).catch(fail);
    }
    for (;;) {
      signal.throwIfAborted();
      const elapsed = systemClock.monotonicMs() - started;
      if (elapsed >= limitMs) throw new Error(`run-detail-bench-backlog-undrained: ${String(expected)} of ${String(expected)} notifications published but stream delivery unconfirmed after ${elapsed.toFixed(0)} ms of ${String(limitMs)} ms`);
      const streamWaitMs = elapsed - backlog.waitedMs;
      if (expected === 0) return { ...backlog, streamWaitMs, gapNotices: 0 };
      if (state.target && drained(state)) return { ...backlog, streamWaitMs, gapNotices: state.target.notices().length };
      await delay(Math.min(POLL_MS, limitMs - elapsed));
    }
  } finally {
    controller.abort();
    await Promise.all([listener, replay]);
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
