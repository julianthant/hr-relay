// @vitest-environment jsdom
import assert from "node:assert/strict";
import { afterEach, it, vi } from "vitest";
import { RunCommandRequestSchema } from "../../../../../src/rules/commands/commands.js";
import { createRunJourneyWorld } from "../../../../support/helpers/dashboard/run-journey-world.js";
import { EXECUTOR_EID } from "../../../../support/helpers/executor-sessions.js";

const world = createRunJourneyWorld();
afterEach(world.cleanup, 60_000);

it("queues Resume on the same Queue row until the real Pause reply arrives", async () => {
  const relay = await world.open();
  const release = Promise.withResolvers<void>();
  const sent: unknown[] = [];
  let runId: string;
  let initialRevision: number;
  let pausedRevision: number;
  relay.worker.holdSearch();
  try {
    runId = await relay.start("person-lookup", {
      mode: "search", crmCheck: true, keepNonHdh: false, includeCrmDates: true, emplId: EXECUTOR_EID,
    });
    await relay.waitFor(() => relay.worker.searchHeld() || undefined, "the worker to reach the search");
    await relay.show(runId);
    const row = () => document.querySelector(`[data-demo-row-id="${runId}"]`);
    const before = await relay.queueRow(runId);
    const send = globalThis.fetch;
    vi.stubGlobal("fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
      const href = typeof url === "string" ? url : "url" in url ? url.url : url.href;
      if (!href.endsWith("/api/v1/commands") || typeof init?.body !== "string") return send(url, init);
      const command = RunCommandRequestSchema.parse(JSON.parse(init.body));
      sent.push([command.type, command.target]);
      const response = await send(url, init);
      if (command.type === "pause") await release.promise;
      return response;
    });
    initialRevision = before.rowRevision;
    const pause = ["pause", { runId, expectedVersion: initialRevision }];
    await relay.press(row, /^Pause$/u);
    await relay.press(row, /^Resume$/u);
    await relay.waitFor(() => document.querySelector('[aria-label="Run timeline"] [aria-label^="Search for person · Paused"]'), "the paused step");
    assert.deepEqual(relay.stored.runs(), [{ runId, state: "queued", outcome: null }]);
    const paused = await relay.queueRow(runId);
    assert.equal(paused.pauseControl?.state, "paused");
    pausedRevision = paused.rowRevision;
    assert.ok(pausedRevision > before.rowRevision);
    assert.deepEqual(sent, [pause]);
  } finally {
    release.resolve();
    relay.worker.releaseSearch();
  }
  await relay.ends(runId, "done");
  assert.deepEqual(relay.stored.runs(), [{ runId, state: "terminal", outcome: "done" }]);
  assert.deepEqual(relay.stored.failures(), []);
  assert.equal(relay.stored.writeIntents(), 0);
  assert.equal(relay.stored.writeAttempts().length, 0);
  assert.deepEqual(sent, [
    ["pause", { runId, expectedVersion: initialRevision }],
    ["resume", { runId, expectedVersion: pausedRevision }],
  ]);
}, 180_000);
