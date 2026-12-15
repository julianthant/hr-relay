import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { hello, publicationEnvelope, snapshotEnvelope } from "../../support/helpers/dashboard/day-subscription-harness.js";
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

function seededDatabase() {
  const database = new DatabaseSync(":memory:");
  database.exec("CREATE TABLE notifications (run_id TEXT, publications_json TEXT)");
  const insert = database.prepare("INSERT INTO notifications VALUES (?, ?)");
  for (const [run, letter] of [["z", "b"], ["a", "a"], ["other", "c"]] as const) {
    insert.run(run, JSON.stringify([{ sourceId: letter.repeat(64) }]));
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
