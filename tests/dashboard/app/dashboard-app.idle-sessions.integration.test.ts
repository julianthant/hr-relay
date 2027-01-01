// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { afterEach, it, vi } from "vitest";
import { DashboardApp } from "../../../src/dashboard/app/dashboard-app.js";
import { CommandExecutor } from "../../../src/dashboard/app/commands/command-executor.js";
import { serverLocalDay } from "../../../src/dashboard/surfaces/shell/date-navigation-model.js";
import { IDLE_REFRESH_MS } from "../../../src/dashboard/surfaces/sessions/session-idle-model.js";
import { CommandRequestSchema } from "../../../src/rules/commands/commands.js";
import { systemClock } from "../../../src/rules/time/clock.js";
import { createDashboardAppMount } from "../../support/helpers/dashboard/dashboard-app-mount.js";
import { loadLazyPages } from "../../support/helpers/dashboard/lazy-pages.js";
import { createRunJourneyWorld } from "../../support/helpers/dashboard/run-journey-world.js";
import { EXECUTOR_EID } from "../../support/helpers/executor-sessions.js";

const world = createRunJourneyWorld();
const screen = createDashboardAppMount();
afterEach(async () => {
  await screen.dispose();
  vi.restoreAllMocks();
  await world.cleanup();
  vi.useRealTimers();
}, 60_000);

const sessions = () => document.querySelector('[role="region"][aria-label="Sessions"]');
const idleRing = () => sessions()?.querySelector('[aria-label^="Refreshes in"]');
const collapseToggle = () => document.querySelector<HTMLButtonElement>('button[aria-controls="sessions-console-body"]');

function idleTime() {
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const wallNow = Date.now.bind(Date), monotonicNow = performance.now.bind(performance);
  let elapsed = 0;
  vi.spyOn(Date, "now").mockImplementation(() => wallNow() + elapsed);
  vi.spyOn(performance, "now").mockImplementation(() => monotonicNow() + elapsed);
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const beyondDeadline = () => act(async () => {
    elapsed += IDLE_REFRESH_MS + 1000;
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

function holdRefreshReply() {
  const send = globalThis.fetch;
  const release = Promise.withResolvers<void>();
  const posts: string[] = [];
  let heldId: string | undefined;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    const path = new URL(url instanceof Request ? url.url : url).pathname;
    if (path !== "/api/v1/commands" || init?.method !== "POST") return send(url, init);
    assert.ok(typeof init.body === "string");
    const command = CommandRequestSchema.parse(JSON.parse(init.body));
    if (command.family !== "worker-browser" || command.type !== "refresh-browser") return send(url, init);
    posts.push(command.commandId);
    const reply = await send(url, init);
    heldId = command.commandId;
    await release.promise;
    return reply;
  });
  return { posts, held: () => heldId, release: release.resolve };
}

async function confirmedRefresh(relay: Awaited<ReturnType<typeof world.open>>, attempts: ReturnType<typeof refreshes>, index: number, serverBefore: string) {
  const attempt = await relay.waitFor(() => {
    const entry = attempts()[index];
    return entry?.settlement && entry.settlement.type !== "incomplete" ? entry : undefined;
  }, "the idle refresh to settle");
  assert.ok(attempt.settlement?.type === "fulfilled");
  const outcome = attempt.settlement.value;
  assert.equal(outcome.kind, "confirmed", JSON.stringify(outcome));
  assert.equal(attempt.settlement.value.commandId, attempt.command.commandId);
  const recorded = await relay.client.workerCommandResult(attempt.command.commandId);
  assert.ok(recorded.state === "recorded" && recorded.result.state === "applied");
  const serverAfter = (await relay.client.bootstrap()).serverClock.now;
  const { requestedAt } = recorded.request;
  assert.ok(Date.parse(serverBefore) <= Date.parse(requestedAt) && Date.parse(requestedAt) <= Date.parse(serverAfter), "the recorded request uses the server clock");
  assert.equal(requestedAt, serverBefore);
  assert.ok(Date.parse(attempt.command.requestedAt) > Date.parse(requestedAt), "the client clock advances beyond the pinned server time");
  assert.equal(attempt.command.source, "dashboard-sessions");
  assert.deepEqual(recorded.request, { ...attempt.command, source: "dashboard", requestedAt });
  return attempt.command;
}

it("defers idle refresh through closing, collapsing and hiding Sessions, then refreshes once when visible and open", async () => {
  const serverTime = systemClock.now().toISOString();
  const relay = await world.open(undefined, serverTime);
  const runId = await relay.start("person-lookup", { mode: "search", emplId: EXECUTOR_EID,
    crmCheck: false, keepNonHdh: false, includeCrmDates: false });
  await relay.ends(runId, "done");
  assert.equal((await relay.client.readProfileSession()).state, "active");

  const time = idleTime(), attempts = refreshes();
  const toggle = () => relay.press(() => document, /^Sessions console$/u);
  const { serverClock } = await relay.client.bootstrap();
  assert.equal(serverClock.now, serverTime);
  window.history.replaceState(null, "", `/?day=${serverLocalDay(serverClock)}`);
  await screen.mountSurface(relay.client, createElement(DashboardApp));
  await loadLazyPages();
  await toggle();
  await relay.waitFor(idleRing, "the authenticated worker's idle ring");
  await relay.press(() => document, /^Close Sessions$/u);
  assert.ok(sessions() === null);
  await time.beyondDeadline();
  assert.equal(attempts().length, 0);
  const beforeReopen = (await relay.client.bootstrap()).serverClock.now;
  assert.equal(beforeReopen, serverTime);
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
  assert.equal(beforeReveal, serverTime);
  const reply = holdRefreshReply();
  try {
    await time.setVisibility("visible");
    const heldId = await relay.waitFor(reply.held, "the second idle refresh response");
    await act(async () => { collapse.click(); });
    assert.ok(sessions() === null);
    assert.equal(attempts()[1]?.command.commandId, heldId);
    assert.equal(attempts()[1]?.settlement?.type, "incomplete");
    assert.deepEqual(reply.posts, [heldId]);
  } finally {
    reply.release();
  }
  const second = await confirmedRefresh(relay, attempts, 1, beforeReveal);
  assert.ok(sessions() === null);
  await act(async () => { collapse.click(); });
  await relay.waitFor(idleRing, "the idle ring rearmed after confirmation while collapsed");
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  assert.deepEqual(reply.posts, [second.commandId]);
  assert.equal(attempts().length, 2);
  assert.notEqual(first.commandId, second.commandId);
  assert.equal(first.target.browserSessionId, second.target.browserSessionId);
  assert.deepEqual(relay.stored.runs(), [{ runId, state: "terminal", outcome: "done" }]);
  assert.deepEqual(relay.stored.writeAttempts(), []);
  assert.equal(relay.stored.writeIntents(), 0);
}, 180_000);
