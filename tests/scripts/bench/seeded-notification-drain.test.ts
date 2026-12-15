import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { backlogLimitMs, publishedRunCount, waitForNotificationBacklog } from "../../../scripts/bench/seeded-notification-drain.js";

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
