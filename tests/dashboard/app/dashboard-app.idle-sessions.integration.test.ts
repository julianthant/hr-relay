// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { afterEach, it, vi } from "vitest";
import { CommandExecutor } from "../../../src/dashboard/app/commands/command-executor.js";
import { IDLE_REFRESH_MS } from "../../../src/dashboard/surfaces/sessions/session-idle-model.js";
import { CommandRequestSchema } from "../../../src/rules/commands/commands.js";
import { createRunJourneyWorld } from "../../support/helpers/dashboard/run-journey-world.js";
import { EXECUTOR_EID } from "../../support/helpers/executor-sessions.js";

const world = createRunJourneyWorld();
const serverTime = "2026-12-22T18:30:00.000Z";
afterEach(async () => {
  vi.restoreAllMocks();
  await world.cleanup();
  vi.useRealTimers();
}, 60_000);

const sessions = () => document.querySelector('[role="region"][aria-label="Sessions"]');
const idleRing = () => sessions()?.querySelector('[aria-label^="Refreshes in"]');
const collapseToggle = () => document.querySelector<HTMLButtonElement>('button[aria-controls="sessions-console-body"]');

function idleTime() {
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const wall = vi.spyOn(Date, "now").mockReturnValue(Date.now());
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const beyondDeadline = () => act(async () => {
    wall.mockReturnValue(Date.now() + IDLE_REFRESH_MS + 1000);
    await vi.advanceTimersByTimeAsync(1000);
  });
  const setVisibility = (state: DocumentVisibilityState) => act(async () => {
    visibility.mockReturnValue(state);
    document.dispatchEvent(new Event("visibilitychange"));
  });
  return { beyondDeadline, setVisibility };
}

function refreshes() {
  const execute = vi.spyOn(CommandExecutor.prototype, "execute");
  const attempts = () => execute.mock.calls.flatMap(([raw], index) => {
    const parsed = CommandRequestSchema.safeParse(raw);
    return parsed.success && parsed.data.family === "worker-browser" && parsed.data.type === "refresh-browser"
      ? [{ command: parsed.data, settlement: execute.mock.settledResults[index] }] : [];
  });
  return attempts;
}

async function confirmedRefresh(relay: Awaited<ReturnType<typeof world.open>>, attempts: ReturnType<typeof refreshes>, index: number, serverBefore: string) {
  const attempt = await relay.waitFor(() => {
    const entry = attempts()[index];
    return entry?.settlement && entry.settlement.type !== "incomplete" ? entry : undefined;
  }, "the idle refresh to settle");
  assert.ok(attempt.settlement?.type === "fulfilled");
  assert.equal(attempt.settlement.value.kind, "confirmed");
  const recorded = await relay.client.workerCommandResult(attempt.command.commandId);
  assert.ok(recorded.state === "recorded" && recorded.result.state === "applied");
  const serverAfter = (await relay.client.bootstrap()).serverClock.now;
  const { requestedAt } = recorded.request;
  assert.ok(Date.parse(serverBefore) <= Date.parse(requestedAt) && Date.parse(requestedAt) <= Date.parse(serverAfter), "the recorded request uses the server clock");
  assert.equal(requestedAt, serverTime);
  assert.notEqual(attempt.command.requestedAt, requestedAt);
  assert.equal(attempt.command.source, "dashboard-sessions");
  assert.deepEqual(recorded.request, { ...attempt.command, source: "dashboard", requestedAt });
  return attempt.command;
}

it("defers idle refresh through closing, collapsing and hiding Sessions, then refreshes once when visible and open", async () => {
  const relay = await world.open(undefined, serverTime);
  const runId = await relay.start("person-lookup", { mode: "search", emplId: EXECUTOR_EID,
    crmCheck: false, keepNonHdh: false, includeCrmDates: false });
  await relay.ends(runId, "done");
  assert.equal((await relay.client.readProfileSession()).state, "active");

  const time = idleTime(), attempts = refreshes();
  const toggle = () => relay.press(() => document, /^Sessions console$/u);
  await relay.show();
  await toggle();
  await relay.waitFor(idleRing, "the authenticated worker's idle ring");
  await relay.press(() => document, /^Close Sessions$/u);
  assert.ok(sessions() === null);
  await time.beyondDeadline();
  assert.equal(attempts().length, 0);
  const beforeReopen = (await relay.client.bootstrap()).serverClock.now;
  await toggle();
  const first = await confirmedRefresh(relay, attempts, 0, beforeReopen);
  await relay.waitFor(idleRing, "the refreshed worker's rearmed ring");

  const collapse = collapseToggle();
  assert.ok(collapse);
  await act(async () => { collapse.click(); });
  assert.ok(sessions() === null);
  await time.setVisibility("hidden");
  await time.beyondDeadline();
  await time.setVisibility("visible");
  assert.equal(attempts().length, 1);
  await time.setVisibility("hidden");
  await act(async () => { collapse.click(); });
  assert.ok(sessions());
  assert.equal(attempts().length, 1);
  const beforeReveal = (await relay.client.bootstrap()).serverClock.now;
  await time.setVisibility("visible");
  const second = await confirmedRefresh(relay, attempts, 1, beforeReveal);
  assert.equal(attempts().length, 2);
  assert.notEqual(first.commandId, second.commandId);
  assert.equal(first.target.browserSessionId, second.target.browserSessionId);
  assert.deepEqual(relay.stored.runs(), [{ runId, state: "terminal", outcome: "done" }]);
  assert.deepEqual(relay.stored.writeAttempts(), []);
  assert.equal(relay.stored.writeIntents(), 0);
}, 180_000);
