// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { afterEach, it, vi } from "vitest";
import { DashboardApp } from "../../../src/dashboard/app/dashboard-app.js";
import { CommandExecutor } from "../../../src/dashboard/app/commands/command-executor.js";
import { serverLocalDay } from "../../../src/dashboard/surfaces/shell/date-navigation-model.js";
import { DashboardCommandRequestSchema } from "../../../src/rules/commands/commands.js";
import { createDashboardAppMount } from "../../support/helpers/dashboard/dashboard-app-mount.js";
import { withholdOpenDayStream } from "../../support/helpers/dashboard/held-day-stream.js";
import { createRunJourneyWorld } from "../../support/helpers/dashboard/run-journey-world.js";
import { EXECUTOR_EID } from "../../support/helpers/executor-sessions.js";

const world = createRunJourneyWorld();
const screen = createDashboardAppMount();
afterEach(async () => {
  await screen.dispose();
  vi.restoreAllMocks();
  await world.cleanup();
}, 60_000);

async function startLookup(relay: Awaited<ReturnType<typeof world.open>>) {
  relay.worker.removeDuoSetup();
  return relay.start("person-lookup", {
    mode: "search", crmCheck: true, keepNonHdh: false, includeCrmDates: true, emplId: EXECUTOR_EID,
  }, { priority: "bulk" });
}

function watchCommands(relay: Awaited<ReturnType<typeof world.open>>, runId: string) {
  const execute = vi.spyOn(CommandExecutor.prototype, "execute");
  const confirm = async (type: string, index?: number) => {
    const result = await relay.waitFor(() => {
      const entries = execute.mock.settledResults;
      const entry = index === undefined ? entries.find(candidate => candidate.type !== "incomplete") : entries[index];
      return entry?.type === "incomplete" ? undefined : entry;
    }, `the Queue ${type} result`);
    assert.equal(result.type, "fulfilled");
    assert.equal(result.value.kind, "confirmed");
    assert.deepEqual(relay.stored.runCommands(runId, type), [{ commandId: result.value.commandId, state: "applied" }]);
  };
  return { execute, confirm };
}

it.each([
  { type: "pause", button: /^Pause$/u },
  { type: "resume", button: /^Resume$/u },
  { type: "rename", button: undefined },
  { type: "bump", button: /^Run next$/u },
] as const)("confirms $type once from the Queue while the day stream is held", async ({ type, button }) => {
  const stream = withholdOpenDayStream();
  const relay = await world.open();
  const runId = await startLookup(relay);
  await relay.show(runId);
  const row = () => document.querySelector<HTMLElement>(`[data-demo-row-id="${runId}"]`);
  await relay.waitFor(() => row()?.querySelector('button[aria-label="Pause"]:enabled'), "the queued lookup");
  if (type === "resume") {
    await relay.press(row, /^Pause$/u);
    await relay.waitFor(() => row()?.querySelector("[data-queue-mark]")?.textContent === "Paused" ? true : undefined, "the served pause");
  }
  const before = await relay.queueRow(runId);
  assert.equal(before.priority, "bulk");
  assert.equal(before.pause !== undefined, type === "resume");
  stream.hold(() => row()?.getAttribute("aria-label") ?? undefined);
  const sent = vi.spyOn(globalThis, "fetch");
  const { confirm } = watchCommands(relay, runId);
  if (button === undefined) {
    const title = row()?.querySelector("[data-demo-row-title]");
    assert.ok(title);
    await act(async () => { title.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); });
    await relay.type(row, "Run name", "April lookup");
    await act(async () => { row()?.querySelector<HTMLInputElement>('input[aria-label="Run name"]')?.blur(); });
  } else await relay.press(row, button);
  await confirm(type);
  const posts = sent.mock.calls.filter(([url, init]) => new URL(url instanceof Request ? url.url : url).pathname === "/api/v1/commands" && init?.method === "POST");
  assert.equal(posts.length, 1);
  assert.deepEqual(stream.reloads(), []);
  assert.equal(relay.stored.writeIntents(), 0);
}, 180_000);

it("requires a fresh Queue Resume after a date check hides the pending Pause on Today", async () => {
  const relay = await world.open();
  const runId = await startLookup(relay);
  const row = () => document.querySelector<HTMLElement>(`[data-demo-row-id="${runId}"]`);
  const receipt = Promise.withResolvers<void>();
  const wake = Promise.withResolvers<void>();
  const sent: { type: string; runId: string; expectedVersion: number }[] = [];
  const { execute, confirm } = watchCommands(relay, runId);
  const visible = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  let checking = false;
  const client = {
    ...relay.client,
    async bootstrap(signal?: AbortSignal) {
      if (checking) await wake.promise;
      return relay.client.bootstrap(signal);
    },
    async executeCommand(input: unknown) {
      const command = DashboardCommandRequestSchema.parse(input);
      assert.equal(command.family, "run");
      sent.push({ type: command.type, runId: command.target.runId, expectedVersion: command.target.expectedVersion });
      const reply = await relay.client.executeCommand(input);
      if (command.type === "pause") await receipt.promise;
      return reply;
    },
  };
  window.history.replaceState(null, "", `/?run=${runId}`);
  await screen.mountSurface(client, createElement(DashboardApp));
  const columns = await relay.waitFor(() => row()?.closest(".dashboard-panel-columns"), "Today’s Queue");
  const before = await client.dashboardDay(serverLocalDay((await client.bootstrap()).serverClock));
  const initial = before.queueSurfaces.find(candidate => candidate.runId === runId);
  assert.ok(initial);
  const pause = { type: "pause", runId, expectedVersion: initial.rowRevision };
  try {
    await relay.press(row, /^Pause$/u);
    await relay.press(row, /^Resume$/u);
    assert.deepEqual(sent, [pause]);
    await act(async () => {
      visible.mockReturnValue("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    checking = true;
    const wall = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => wall() + 86_400_000);
    await act(async () => {
      visible.mockReturnValue("visible");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    assert.equal(columns.getAttribute("aria-hidden"), "true");
    assert.equal(columns.hasAttribute("inert"), true);
    assert.ok(row()?.closest("[inert]") === columns);
    assert.equal(execute.mock.settledResults[0]?.type, "incomplete");
    wake.resolve();
    await relay.waitFor(() => !columns.hasAttribute("inert") && columns.getAttribute("aria-hidden") === null
      && row()?.querySelector("[data-queue-mark]")?.textContent === "Paused" || undefined, "the restored paused row");
    assert.ok(row()?.closest(".dashboard-panel-columns") === columns);
    await act(async () => receipt.resolve());
    await confirm("pause", 0);
    assert.deepEqual(sent, [pause]);
    assert.deepEqual(relay.stored.runCommands(runId, "resume"), []);
    const paused = (await client.dashboardDay(before.day)).queueSurfaces.find(candidate => candidate.runId === runId);
    assert.ok(paused?.pause);
    await relay.press(row, /^Resume$/u);
    await relay.waitFor(() => row()?.querySelector('button[aria-label="Pause"]:enabled'), "the resumed row");
    assert.deepEqual(sent, [pause, { type: "resume", runId, expectedVersion: paused.rowRevision }]);
    await confirm("resume", 1);
    assert.equal(relay.stored.writeIntents(), 0);
    assert.deepEqual(relay.stored.writeAttempts(), []);
  } finally {
    wake.resolve();
    receipt.resolve();
  }
}, 180_000);
