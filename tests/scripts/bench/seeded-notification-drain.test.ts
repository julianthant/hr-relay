import { DatabaseSync } from "node:sqlite";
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

it("recovers the last publication from replay when a fresh connection missed it", async () => {
  using database = seededDatabase();
  const requests: (HeadersInit | undefined)[] = [];
  const open = (_signal: AbortSignal, headers?: HeadersInit) => {
    requests.push(headers);
    const events = [hello("pc:6")];
    if (headers !== undefined) events.push(publicationEnvelope());
    return Promise.resolve(new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("")));
  };
  await drainSeededRuns(database, ["z", "a"], open, 2_000);
  expect(requests).toEqual([undefined, { "Last-Event-ID": "pc:1", "Dashboard-Projection-Generation": "7" }]);
});

function frames(...events: Record<string, unknown>[]) {
  return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""));
}

it("keeps replay through a same-generation reset and a retryable refusal", async () => {
  using database = seededDatabase();
  const requests: string[] = [];
  const open = (_signal: AbortSignal, headers?: HeadersInit) => {
    requests.push(new Headers(headers).get("Last-Event-ID") ?? "fresh");
    if (requests.length === 1) return Promise.resolve(frames(hello("pc:6")));
    if (requests.length === 2) return Promise.resolve(frames(hello("pc:7"),
      { type: "reset-required", reason: "cursor-expired", cursor: "pc:400" }));
    if (requests.length === 3) return Promise.resolve(Response.json({
      state: "error", code: "DASHBOARD_SNAPSHOT_OVERTAKEN", message: "Try again", retryable: true,
    }, { status: 503 }));
    if (requests.at(-1) !== "pc:145") throw new Error("missing retained replay");
    return Promise.resolve(frames(hello("pc:402"), publicationEnvelope({ cursor: "pc:401" })));
  };
  await drainSeededRuns(database, ["a"], open, 3_000);
  expect(requests).toEqual(["fresh", "pc:1", "pc:145", "pc:145"]);
});

it("replays inside retention when pc:1 is evicted and advances after a fresh snapshot fallback", async () => {
  using database = seededDatabase();
  const requests: string[] = [];
  const open = (_signal: AbortSignal, headers?: HeadersInit) => {
    requests.push(new Headers(headers).get("Last-Event-ID") ?? "fresh");
    if (requests.length === 1) return Promise.resolve(frames(hello("pc:500")));
    if (requests.length === 2) return Promise.resolve(frames(hello("pc:800"), snapshotEnvelope("pc:801", [])));
    if (requests.at(-1) !== "pc:546") throw new Error("stale replay cursor");
    return Promise.resolve(frames(hello("pc:802"), publicationEnvelope({ cursor: "pc:799" })));
  };
  await drainSeededRuns(database, ["a"], open, 3_000);
  expect(requests).toEqual(["fresh", "pc:245", "pc:546"]);
});

function gapPublication(cursor: number) {
  const notification = { kind: "backfill-gap", channel: "ping", count: 1, publicationId: "d".repeat(64), actorId: "local-operator",
    notificationId: GAP_ID, severity: "error", title: "Notification history is incomplete",
    state: "pinned", occurredAt: PUBLISHED_ROW.occurredAt };
  return publicationEnvelope({ cursor: `pc:${String(cursor)}`, listed: notification,
    publication: { sourceId: "c".repeat(64), actorId: notification.actorId, durable: "created", notification } });
}

function retainedStream(boundary: number, options: { live?: boolean; includeInbox?: boolean; gapNotice?: boolean } = {}) {
  const requests: number[] = [];
  const log = options.live ? [] : [
    { cursor: boundary, kind: "snapshot" },
    { cursor: 11, kind: "publication" },
  ];
  let head = 16;
  function open(_signal: AbortSignal, headers?: HeadersInit) {
    const cursor = Number(new Headers(headers).get("Last-Event-ID")?.slice(3) ?? 0);
    requests.push(cursor);
    const events = [hello(`pc:${String(head)}`)];
    const replay = log.filter(entry => entry.cursor > cursor);
    if (cursor === 0 || replay.some(entry => entry.kind === "snapshot")) {
      if (cursor > 0 && options.gapNotice) log.push({ cursor: head + 1, kind: "gap" });
      head += 3;
      const rows = options.includeInbox ? [{ model: "notification-list", key: "local-operator", value: { state: "available", value: [PUBLISHED_ROW] } }] : [];
      events.push({ ...snapshotEnvelope(`pc:${String(head)}`, []), rows });
    } else {
      events.push({ type: "health", state: "live" });
      if (options.live) events.push(snapshotEnvelope(`pc:${String(++head)}`, []));
      if (replay.some(entry => entry.kind === "publication") || options.live) {
        events.push(publicationEnvelope({ cursor: options.live ? `pc:${String(++head)}` : "pc:11" }));
      }
      for (const entry of replay) if (entry.kind === "gap") events.push(gapPublication(entry.cursor));
      events.push({ type: "change", topic: "dashboard-day", after: `pc:${String(cursor)}`, cursor: `pc:${String(++head)}`, position: 0, rows: [] });
    }
    return Promise.resolve(frames(...events));
  }
  return { open, requests };
}

it("searches back to the snapshot boundary immediately before the final publication", async () => {
  using database = seededDatabase();
  const stream = retainedStream(10);
  await drainSeededRuns(database, ["a"], stream.open, 4_000);
  expect(stream.requests.slice(0, stream.requests.indexOf(10)).some(cursor => cursor > 10)).toBe(true);
  expect(stream.requests).toContain(10);
  expect(stream.requests.length).toBeLessThanOrEqual(10);
});

it("recognises a delivered inbox row when a later boundary prevents replay of its publication", async () => {
  using database = seededDatabase();
  const stream = retainedStream(12, { includeInbox: true, gapNotice: true });
  await drainSeededRuns(database, ["a"], stream.open, 4_000);
  expect(stream.requests).toContain(12);
});

it("does not take an inbox row alone as proof that the serial publisher caught up", async () => {
  using database = seededDatabase();
  const stream = retainedStream(12, { includeInbox: true });
  await expect(drainSeededRuns(database, ["a"], stream.open, 4_000)).rejects.toThrow("run-detail-bench-stream-closed");
});

it("keeps reading a resumed live stream through a snapshot and its queued publication", async () => {
  using database = seededDatabase();
  const stream = retainedStream(0, { live: true });
  await drainSeededRuns(database, ["a"], stream.open, 2_000);
  expect(stream.requests).toEqual([0, 1]);
});
