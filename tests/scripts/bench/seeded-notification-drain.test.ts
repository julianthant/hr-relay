import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it } from "vitest";
import { hello, PUBLISHED_ROW, publicationEnvelope, snapshotEnvelope } from "../../support/helpers/dashboard/day-subscription-harness.js";
import { drainSeededRuns, backlogLimitMs, publishedRunCount, waitForNotificationBacklog } from "../../../scripts/bench/seeded-notification-drain.js";

it("waits until every seeded run has a published notification and reports the wait", async () => {
  const reads = [0, 2, 2, 3];
  let polls = 0;
  const backlog = await waitForNotificationBacklog({ expected: 3, limitMs: 5_000, pollMs: 1,
    published: () => reads[polls++] ?? 3 });
  expect(polls).toBe(4);
  expect(backlog).toMatchObject({ expected: 3, published: 3 });
  expect(backlog.waitedMs).toBeGreaterThan(0);
});

it.each([
  [0, [0], 1],
  [1, [0, 1], 2],
])("drains a store that expects %i startup notifications", async (expected, reads, expectedPolls) => {
  let polls = 0;
  const backlog = await waitForNotificationBacklog({ expected, limitMs: 5_000, pollMs: 1, published: () => reads[polls++] ?? expected });
  expect(polls).toBe(expectedPolls);
  expect(backlog).toMatchObject({ expected, published: expected });
});

it("counts nothing for a store without waiting runs", () => {
  using database = new DatabaseSync(":memory:");
  database.exec("CREATE TABLE notifications (id TEXT, run_id TEXT); INSERT INTO notifications VALUES ('1', 'other')");
  expect(publishedRunCount(database, [])).toBe(0);
});

it("names the count reached when the backlog does not drain within its limit", async () => {
  await expect(waitForNotificationBacklog({ expected: 3, limitMs: 20, pollMs: 1, published: () => 2 }))
    .rejects.toThrow(/^run-detail-bench-backlog-undrained: 2 of 3 notifications published after \d+ ms of 20 ms$/u);
});

it("fails when the full count is first seen after the limit, without sleeping past it", async () => {
  let reads = 0;
  const published = () => {
    reads += 1;
    if (reads === 1) return 2;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    return 3;
  };
  await expect(waitForNotificationBacklog({ expected: 3, limitMs: 20, pollMs: 60_000, published }))
    .rejects.toThrow(/^run-detail-bench-backlog-undrained: 3 of 3 notifications published after \d+ ms of 20 ms$/u);
  expect(reads).toBe(2);
});

it("counts each seeded run once and ignores notifications for other runs", () => {
  using database = new DatabaseSync(":memory:");
  database.exec("CREATE TABLE notifications (id TEXT, run_id TEXT)");
  const insert = database.prepare("INSERT INTO notifications VALUES (?, ?)");
  for (const [id, runId] of [["1", "seeded-a"], ["2", "seeded-a"], ["3", "other"], ["4", null]] as const) insert.run(id, runId);
  expect(publishedRunCount(database, ["seeded-a", "seeded-b"])).toBe(1);
});

it.each([[0, 60_000], [893, 149_300], [18_240, 1_884_000]])("bounds a backlog of %i at %i ms", (expected, limitMs) => {
  expect(backlogLimitMs(expected)).toBe(limitMs);
});

const GAP_ID = "00000000-0000-4000-8000-000000000222";

function seededDatabase() {
  const database = new DatabaseSync(":memory:");
  database.exec("CREATE TABLE notifications (run_id TEXT, publications_json TEXT, id TEXT, version INTEGER)");
  const insert = database.prepare("INSERT INTO notifications VALUES (?, ?, ?, 1)");
  for (const [run, letter] of [["z", "b"], ["a", "a"], ["other", "c"]] as const) {
    insert.run(run, JSON.stringify([{ sourceId: letter.repeat(64) }]), letter === "a" ? PUBLISHED_ROW.notificationId : run === "other" ? GAP_ID : letter);
  }
  return database;
}

it("retries a reset and waits for the last seeded publication in insertion order after the database matches", async () => {
  using database = seededDatabase();
  let calls = 0;
  const open = () => {
    calls += 1;
    const event = calls === 1 ? { type: "reset-required", reason: "cursor-expired", cursor: "pc:7" } : publicationEnvelope();
    return Promise.resolve(new Response(`data: ${JSON.stringify(event)}\n\n`));
  };
  const result = await drainSeededRuns(database, ["a", "z"], open, 2_000);
  expect(calls).toBe(2);
  expect(result).toMatchObject({ expected: 2, published: 2 });
  expect(result.streamWaitMs).toBeGreaterThanOrEqual(0);
});

it("keeps the original deadline when a different publication arrives after the database matches", async () => {
  using database = seededDatabase();
  const open = (signal: AbortSignal) => Promise.resolve(new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(publicationEnvelope())}\n\n`));
      signal.addEventListener("abort", () => { controller.error(signal.reason); }, { once: true });
    },
  })));
  await expect(drainSeededRuns(database, ["z"], open, 50)).rejects.toThrow(/run-detail-bench-backlog-undrained: 1 of 1 .*stream/u);
});

function gapPublication(cursor: number, sourceId: string) {
  const notification = { kind: "backfill-gap", channel: "ping", count: 1, publicationId: "d".repeat(64), actorId: "local-operator",
    notificationId: GAP_ID, severity: "error", title: "Notification history is incomplete",
    state: "pinned", occurredAt: PUBLISHED_ROW.occurredAt };
  return publicationEnvelope({ cursor: `pc:${String(cursor)}`, listed: notification,
    publication: { sourceId, actorId: notification.actorId, durable: "created", notification } });
}

type Scenario = "small" | "boundary" | "evicted" | "reset" | "stalled" | "replay-gap" | "refused" | "pending";

function retainedStream(database: DatabaseSync, scenario: Scenario) {
  const requests: number[] = [];
  const reported = new Set<number>();
  const log = new Map<number, Record<string, unknown>>();
  const initial = scenario === "evicted" ? 300 : 6;
  let head = initial;
  if (scenario !== "stalled" && scenario !== "pending") log.set(5, publicationEnvelope());
  if (scenario === "replay-gap") {
    log.clear();
    log.set(2, snapshotEnvelope("pc:2", []));
  }
  if (["boundary", "reset", "stalled"].includes(scenario)) log.set(6, snapshotEnvelope("pc:6", []));
  let send: ((event: Record<string, unknown>) => void) | undefined;

  function publishGap(cursor: number) {
    if (reported.has(cursor)) return;
    reported.add(cursor);
    const sourceId = String(reported.size).padStart(64, "0");
    const event = { kind: "backfill-gap", requestedCursor: `pc:${String(cursor)}`, projectionGeneration: 7 };
    database.prepare("INSERT INTO notifications VALUES (NULL, ?, ?, 1)").run(JSON.stringify([{ sourceId, event }]), GAP_ID);
    if (scenario === "stalled") return;
    if (reported.size === 1 && (scenario === "reset" || scenario === "replay-gap")) {
      send?.({ type: "reset-required", reason: "cursor-expired", cursor: `pc:${String(head)}` });
      send = undefined;
    }
    const frame = gapPublication(++head, sourceId);
    log.set(head, frame);
    send?.(frame);
  }

  function listener(signal: AbortSignal) {
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        send = event => { controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`)); };
        signal.addEventListener("abort", () => { controller.error(signal.reason); }, { once: true });
        send(hello(`pc:${String(head)}`));
        send(snapshotEnvelope(`pc:${String(++head)}`, []));
        send({ type: "health", state: "live" });
      },
      cancel() { send = undefined; },
    }));
  }

  function open(signal: AbortSignal, headers?: HeadersInit) {
    const request = new Headers(headers);
    const cursor = Number(request.get("Last-Event-ID")?.slice(3) ?? 0);
    requests.push(cursor);
    if (requests.length === 1 && scenario === "refused") return Promise.resolve(Response.json({
      state: "error", code: "DASHBOARD_SNAPSHOT_OVERTAKEN", message: "Try again", retryable: true,
    }, { status: 503 }));
    if (!cursor) return Promise.resolve(listener(signal));
    expect(request.get("Dashboard-Projection-Generation")).toBe("7");
    expect(send).toBeDefined();
    const replay = [...log].filter(([position]) => position > cursor).map(([, frame]) => frame);
    const frames = [hello(`pc:${String(head)}`)];
    if (cursor < head - 256 || replay.some(frame => frame.type === "snapshot")) {
      publishGap(cursor);
      frames.push(snapshotEnvelope(`pc:${String(++head)}`, []));
    } else {
      frames.push({ type: "health", state: "live" }, ...replay,
        { type: "change", topic: "dashboard-day", after: `pc:${String(cursor)}`, cursor: `pc:${String(++head)}`, position: 0, rows: [] });
      if (scenario === "pending") log.set(++head, publicationEnvelope({ cursor: `pc:${String(head)}` }));
    }
    return Promise.resolve(new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join("")));
  }
  return { open, requests };
}

it.each([
  ["small", [0, 1], 0],
  ["pending", [0, 1, 1], 0],
  ["refused", [0, 0, 1], 0],
  ["boundary", [0, 1], 1],
  ["evicted", [0, 1], 1],
  ["reset", [0, 1, 0, 2], 2],
  ["replay-gap", [0, 1, 0, 2], 1],
] as const)("proves serial delivery with a fresh listener and retained replay (%s)", async (scenario, requests, gapNotices) => {
  using database = seededDatabase();
  const stream = retainedStream(database, scenario);
  const result = await drainSeededRuns(database, ["a"], stream.open, 2_000);
  expect(stream.requests).toEqual(requests);
  expect(result).toMatchObject({ expected: 1, published: 1, gapNotices });
});

it("fails at the deadline when the serial publisher never delivers the stored notices", async () => {
  using database = seededDatabase();
  const stream = retainedStream(database, "stalled");
  await expect(drainSeededRuns(database, ["a"], stream.open, 1_000))
    .rejects.toThrow(/run-detail-bench-backlog-undrained: 1 of 1 .*stream/u);
  expect(stream.requests.slice(0, 3)).toEqual([0, 1, 2]);
});

it.each([false, true])("waits for every queued gap notice after seeded delivery (reset %s)", async reset => {
  using database = seededDatabase();
  const requests: string[] = [];
  const pending: string[] = [];
  let send: (event: Record<string, unknown>) => void;
  let publisher: Promise<void> | undefined;

  async function deliverQueue() {
    while (pending.length > 0) {
      await delay(320);
      const sourceId = pending.shift();
      if (!sourceId) throw new Error("missing queued notice");
      send(gapPublication(30 + requests.length - pending.length, sourceId));
      if (reset && requests.length === 3 && pending.length === 2) {
        send({ type: "reset-required", reason: "cursor-expired", cursor: "pc:34" });
        return;
      }
    }
  }

  async function open(signal: AbortSignal, headers?: HeadersInit) {
    const cursor = new Headers(headers).get("Last-Event-ID");
    if (!cursor) return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        send = event => { controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`)); };
        signal.addEventListener("abort", () => { controller.error(signal.reason); }, { once: true });
        send(hello("pc:19"));
        send(snapshotEnvelope("pc:20", []));
        send({ type: "health", state: "live" });
      },
    }));
    requests.push(cursor);
    if (requests.length === 3) {
      send(publicationEnvelope({ cursor: "pc:25" }));
      await delay(320);
    }
    const sourceId = String(requests.length).padStart(64, "0");
    const event = { kind: "backfill-gap", requestedCursor: cursor, projectionGeneration: 7 };
    database.prepare("INSERT INTO notifications VALUES (NULL, ?, ?, 1)").run(JSON.stringify([{ sourceId, event }]), GAP_ID);
    pending.push(sourceId);
    if (requests.length === 3 || (requests.length === 4 && reset)) publisher = deliverQueue();
    return new Response(`data: ${JSON.stringify(snapshotEnvelope("pc:26", []))}\n\n`);
  }

  try {
    const result = await drainSeededRuns(database, ["a"], open, 4_000);
    expect(pending).toEqual([]);
    expect(requests).toEqual(reset ? ["pc:1", "pc:2", "pc:3", "pc:4"] : ["pc:1", "pc:2", "pc:3"]);
    expect(result.gapNotices).toBe(requests.length);
    expect(result.streamWaitMs).toBeGreaterThanOrEqual(3 * 320);
  } finally {
    await publisher;
  }
});
