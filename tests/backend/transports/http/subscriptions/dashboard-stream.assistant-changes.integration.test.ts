import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, it } from "vitest";
import { createAssistantChangeFeed, reportHistoryChanges } from "../../../../../src/backend/assistant/change-feed.js";
import { createDashboardStreamHub, type DashboardStreamHub } from "../../../../../src/backend/transports/http/subscriptions/dashboard-stream.js";
import { DAY, makeWorld, type DashboardWorld } from "../../../../support/helpers/backend/dashboard-harness.js";
import { assistantHistoryServer } from "../../../../support/helpers/dashboard/assistant-history-server.js";

const worlds: DashboardWorld[] = [];
const hubs: DashboardStreamHub[] = [];
afterEach(async () => {
  for (const hub of hubs.splice(0)) hub.close();
  for (const world of worlds.splice(0)) await world.dispose();
});

it("sends chat changes as numbers only, in the snapshot and as a change", async () => {
  const world = await makeWorld();
  worlds.push(world);
  const tasks: (() => void)[] = [];
  const feed = createAssistantChangeFeed((_delayMs, task) => { tasks.push(task); });
  const hub = createDashboardStreamHub({
    projection: world.projection,
    backfillGaps: { detected: () => { throw new Error("no gap is expected"); } },
    assistantChanges: feed,
  });
  hubs.push(hub);
  const server = assistantHistoryServer();
  try {
    const { serverId } = feed.read();
    const connection = await hub.connect({ day: DAY });
    const snapshot = connection.initial.find(envelope => envelope.type === "snapshot");
    assert(snapshot?.type === "snapshot");
    assert.deepEqual(snapshot.rows, [{ model: "assistant", key: "chats", value: { state: "available", value: { serverId, change: 0, chats: [] } } }]);
    const conversationId = randomUUID();
    const history = reportHistoryChanges(server.repository, feed.changed);
    history.apply({ operation: "create", conversationId, title: "MARKER TITLE" }, server.now());
    for (const task of tasks.splice(0)) task();
    const change = await connection.next();
    assert(change?.type === "change");
    assert.equal(change.day, undefined);
    assert.deepEqual(change.rows, [{ model: "assistant", key: "chats",
      value: { state: "available", value: { serverId, change: 1, chats: [{ id: conversationId, change: 1 }] } } }]);
    assert.doesNotMatch(JSON.stringify(change), /MARKER/u);
    connection.close();
  } finally { server.close(); }
});
