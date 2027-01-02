// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { it, vi } from "vitest";
import * as resources from "../../../src/dashboard/state/async-resource.js";
import { DashboardApp } from "../../../src/dashboard/app/dashboard-app.js";
import { createDashboardClient } from "../../../src/dashboard/client/index.js";
import { DashboardClientProvider } from "../../../src/dashboard/state/client-context.js";
import { DashboardClientError } from "../../../src/dashboard/client/errors.js";
import { ApplicationLifecycleSchema, QuitCheckSchema, type QuitCheck } from "../../../src/models/dashboard/application-lifecycle.js";
import { CommandRequestSchema, CommandResultSchema, type CommandRequest, type CommandResult } from "../../../src/rules/commands/commands.js";
import { MOCK_WORKFLOW_COMPOSITION } from "../../support/helpers/dashboard/mock-world/workflow-composition.js";
import { FIXTURE_DAY_WIRE } from "../../support/helpers/dashboard/mock-world/fixture-queue.js";
import { pickedRunWorld } from "../../support/helpers/dashboard/picked-dashboard.js";
import { createFixtureBff } from "../../support/helpers/dashboard/fixture-bff.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
Reflect.set(globalThis, "ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });

const PAUSED_AT = "2026-08-03T00:00:00.000Z";
type QuitCheckSource = QuitCheck | Error | ((signal?: AbortSignal) => Promise<QuitCheck>);

async function mount(pause: "running" | "pause-pending" | "paused" = "running", day: typeof FIXTURE_DAY_WIRE = FIXTURE_DAY_WIRE, check?: QuitCheckSource) {
  const { app } = createFixtureBff();
  const transport = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => app.request(url, init) });
  let lifecycle = ApplicationLifecycleSchema.parse({ runtimeGeneration: 17, state: "ready", pause, update: "installer-unavailable",
    targets: [{ runId: FIXTURE_DAY_WIRE.queueSurfaces[0].runId, expectedVersion: 7 },
      { runId: "00000000-0000-4000-8000-000000000099", expectedVersion: 11 }].map(target => pause !== "paused" ? target : { ...target,
        pause: { origin: "operator", state: "paused", requestedAt: PAUSED_AT, pausedAt: PAUSED_AT, commandId: "00000000-0000-4000-8000-0000000000aa" } }) });
  const reply = Promise.withResolvers<CommandResult>();
  const sent: CommandRequest[] = [];
  const client = { ...transport, applicationLifecycle: async () => lifecycle,
    async quitCheck(signal?: AbortSignal) {
      if (check instanceof Error) throw check;
      return typeof check === "function" ? check(signal) : check ?? lifecycle;
    },
    subscribeDay(input: Parameters<typeof transport.subscribeDay>[0]) {
      input.onDay(day); input.onState({ state: "live" }); return { select() {}, close() {} };
    },
    async executeCommand(raw: unknown) { sent.push(CommandRequestSchema.parse(raw)); return reply.promise; },
  };
  window.history.replaceState(null, "", `/?day=${FIXTURE_DAY_WIRE.day}`);
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(createElement(DashboardClientProvider, { client,
    children: createElement(DashboardApp, { workflowComposition: MOCK_WORKFLOW_COMPOSITION }) })));
  const button = (name: string) => {
    const button = [...document.querySelectorAll<HTMLButtonElement>("button")].find(button => button.getAttribute("aria-label") === name || button.textContent === name);
    assert.ok(button, `missing ${name}`); return button;
  };
  return { host, sent, reply, button,
    get lifecycle() { return lifecycle; },
    set lifecycle(value) { lifecycle = value; },
    async close() { await act(async () => root.unmount()); host.remove(); localStorage.clear(); window.history.replaceState(null, "", "/"); },
  };
}

it("requests Windows quit only for unused Ctrl+Q", async () => {
  const system = vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
  const f = await mount();
  try {
    for (const shiftKey of [true, false]) {
      const key = new KeyboardEvent("keydown", { key: "q", ctrlKey: true, shiftKey, cancelable: true });
      if (!shiftKey) key.preventDefault();
      await act(async () => { window.dispatchEvent(key); });
      assert.ok(!document.querySelector('[role="dialog"]'));
    }
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "q", ctrlKey: true, cancelable: true })); });
    assert.ok(f.button("Keep working"));
  } finally {
    system.mockRestore();
    await f.close();
  }
});

it("keyboard quit confirms without a run list and retains an uncertain request without a second dispatch", async () => {
  const f = await mount();
  try {
    await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "q", metaKey: true, cancelable: true })));
    assert.equal(f.sent.length, 0);
    const dialog = document.querySelector('[role="dialog"]'); assert.ok(dialog);
    assert.equal(dialog.querySelector("ul, table") === null, true);
    assert.ok(!dialog.textContent?.includes(f.lifecycle.targets[0].runId));
    await act(async () => f.button("Keep working").click());
    assert.equal(f.sent.length, 0);
    await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "q", ctrlKey: true, cancelable: true })));
    await act(async () => f.button("Quit").click());
    assert.equal(f.sent.length, 1);
    const request = f.sent[0]; assert.ok(request.family === "application" && request.type === "pause-all-and-quit");
    assert.equal(request.payload.confirmed, true);
    assert.match(f.host.textContent ?? "", /Relay quits after runs pause/);
    await act(async () => f.reply.reject(new Error("lost response")));
    await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "q", metaKey: true, cancelable: true })));
    assert.equal(document.querySelector('[role="dialog"]') === null, true);
    assert.equal(f.sent.length, 1);
  } finally { await f.close(); }
});

it("a pause-pending run shows an enabled Resume from the served command and pressing it sends resume", async () => {
  const world = pickedRunWorld("pausing");
  const f = await mount("pause-pending", world.day);
  try {
    const resume = f.button("Resume");
    assert.equal(resume.disabled, false);
    await act(async () => resume.click());
    assert.equal(f.sent.length, 1);
    const request = f.sent[0]; assert.ok(request.family === "run" && !("targets" in request));
    assert.equal(request.type, "resume");
    assert.equal(request.target.runId, world.row.runId);
    assert.equal(request.target.expectedVersion, world.row.rowRevision);
  } finally { await f.close(); }
});

it("shows a refused sample Pause as one toast and leaves the bell count alone", async () => {
  const world = pickedRunWorld("running");
  const f = await mount("running", world.day);
  try {
    const bell = document.querySelector('button[aria-label^="Notifications,"]');
    assert.ok(bell);
    const previousCount = bell.getAttribute("aria-label");
    await act(async () => f.button("Pause").click());
    const request = f.sent[0];
    assert.ok(request.family === "run" && request.type === "pause" && !("targets" in request));
    assert.equal(request.target.runId, world.row.runId);
    const message = "Sample run: nothing runs.";
    await act(async () => f.reply.resolve(CommandResultSchema.parse({
      state: "rejected", commandId: request.commandId, code: "SAMPLE_RUN_REFUSED", message,
    })));
    assert.deepEqual([...document.querySelectorAll('[data-slot="toast"]')].map(toast => toast.textContent), ["Sample run: nothing runs"]);
    assert.doesNotMatch(f.host.textContent ?? "", /Could not pause/u);
    assert.equal(bell.getAttribute("aria-label"), previousCount);
  } finally { await f.close(); }
});

it("paused runs show no banner and send nothing on mount", async () => {
  const f = await mount("paused");
  try {
    assert.doesNotMatch(f.host.textContent ?? "", /runs? paused|Resume all/u);
    assert.equal(f.sent.length, 0);
  } finally { await f.close(); }
});

it("quit stays disabled while a pause is pending", async () => {
  const f = await mount("pause-pending");
  try {
    await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "q", metaKey: true, cancelable: true })));
    assert.equal(f.button("Quit").disabled, true);
  } finally { await f.close(); }
});

it("quit says that the saves could not be checked and stays disabled", async () => {
  const f = await mount("running", FIXTURE_DAY_WIRE, new DashboardClientError({ kind: "network", message: "Synthetic quit check refusal" }));
  try {
    await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "q", metaKey: true, cancelable: true })));
    assert.equal(document.querySelector('[role="dialog"] [role="alert"]')?.textContent, "Could not check the saves");
    assert.equal(f.button("Quit").disabled, true);
  } finally { await f.close(); }
});

function requestQuit() {
  return act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "q", metaKey: true, cancelable: true })));
}

it("keeps Quit disabled when an earlier save check succeeds after the latest check failed", async () => {
  const first = Promise.withResolvers<QuitCheck>();
  const latest = Promise.withResolvers<QuitCheck>();
  const read = vi.fn(() => latest.promise).mockReturnValueOnce(first.promise);
  const f = await mount("running", FIXTURE_DAY_WIRE, read);
  try {
    await requestQuit();
    await requestQuit();
    assert.equal(read.mock.calls.length, 2);
    await act(async () => latest.reject(new DashboardClientError({ kind: "network", message: "Check failed" })));
    assert.equal(f.button("Quit").disabled, true);
    await act(async () => first.resolve(f.lifecycle));
    assert.equal(f.button("Quit").disabled, true);
    assert.equal(document.querySelector('[role="dialog"] [role="alert"]')?.textContent, "Could not check the saves");
    await act(async () => f.button("Quit").click());
    assert.equal(f.sent.length, 0);
  } finally { await f.close(); }
});

it.each([
  ["Keep working", "success"],
  ["unmount", "success"],
  ["unmount", "failure"],
])("discards a pending save check after %s on late %s", async (action, outcome) => {
  const pending = Promise.withResolvers<QuitCheck>();
  const read = vi.fn<(signal?: AbortSignal) => Promise<QuitCheck>>(() => pending.promise);
  const f = await mount("running", FIXTURE_DAY_WIRE, read);
  const observe = resources.observeAsyncResource;
  const published = vi.fn();
  const spy = vi.spyOn(resources, "observeAsyncResource").mockImplementationOnce((load, settle) =>
    observe(load, result => {
      published(result);
      settle(result);
    }));
  let closed = false;
  try {
    await requestQuit();
    assert.ok(spy.mock.calls.length > 0);
    assert.equal(read.mock.calls.length, 1);
    assert.equal(f.button("Quit").disabled, true);
    if (action === "unmount") {
      await f.close();
      closed = true;
    } else await act(async () => f.button("Keep working").click());
    await act(async () => {
      if (outcome === "failure") pending.reject(new DashboardClientError({ kind: "network", message: "Check failed" }));
      else pending.resolve(f.lifecycle);
    });
    assert.equal(published.mock.calls.length, 0);
    assert.equal(read.mock.calls[0]?.[0]?.aborted, true);
    assert.equal(document.querySelector('[role="dialog"]') === null, true);
    assert.equal(f.sent.length, 0);
  } finally {
    spy.mockRestore();
    if (!closed) await f.close();
  }
});

it("quit names the run whose Mark as failed record is damaged and quits only on Quit anyway", async () => {
  const runId = "00000000-0000-4000-8000-000000000099";
  const f = await mount("running", FIXTURE_DAY_WIRE, QuitCheckSchema.parse({ unreadableWriteRunId: runId }));
  const askToQuit = () => act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "q", metaKey: true, cancelable: true })));
  try {
    await askToQuit();
    const quit = f.button("Quit anyway");
    const dialog = quit.closest('[role="dialog"]');
    assert.ok(dialog);
    const warning = dialog.querySelector('[role="alert"]');
    assert.ok(warning);
    assert.equal(warning.textContent,
      `Could not quit: the Mark as failed record for run ${runId} is damaged. If you quit, Relay cannot open this workspace again until the record is repaired.`);
    const description = document.getElementById(quit.getAttribute("aria-describedby") ?? "");
    assert.ok(description && description.contains(warning));
    assert.ok(dialog.contains(description));
    assert.equal(description.textContent, warning.textContent);
    assert.equal(document.activeElement === f.button("Keep working"), true);
    await act(async () => f.button("Keep working").click());
    assert.equal(document.querySelector('[role="dialog"]') === null, true);
    await askToQuit();
    await act(async () => document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    assert.equal(document.querySelector('[role="dialog"]') === null, true);
    assert.equal(f.sent.length, 0);
    await askToQuit();
    await act(async () => f.button("Quit anyway").click());
    assert.deepEqual(f.sent.map(request => request.type), ["pause-all-and-quit"]);
  } finally { await f.close(); }
});
