// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, it, vi } from "vitest";
import * as search from "../../../src/dashboard/state/search-wiring-adapter.js";
import { RowRevisionSchema } from "../../../src/models/dashboard/primitives.js";
import { RunIdSchema } from "../../../src/rules/identity/ids.js";
import { DashboardCommandRequestSchema, NotificationCommandRequestSchema } from "../../../src/rules/commands/commands.js";
import { notificationTargetRow } from "../../support/fixtures/dashboard/notification-target-row.js";
import { FIXTURE_IDS } from "../../support/fixtures/dashboard/fixture-queue.js";
import { FIXTURE_DAY_WIRE } from "../../support/helpers/dashboard/mock-world/fixture-queue.js";
import { notificationMounts } from "../../support/helpers/dashboard/notification-mounts.js";
let root: Root | undefined;
function createHost() {
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  return { host, root };
}
const { requested, mountInbox } = notificationMounts(createHost);
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
Reflect.set(globalThis, "ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
Reflect.set(globalThis, "requestAnimationFrame", (callback: FrameRequestCallback) => setTimeout(() => callback(performance.now()), 0));
Reflect.set(globalThis, "cancelAnimationFrame", clearTimeout);
Element.prototype.scrollIntoView = () => {};
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  localStorage.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "/");
});
it("retries a notification after browser Back replaces its dirty Settings confirmation and Keep editing", async () => {
  const inbox = notificationMounts(createHost, () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });
  const runId = RunIdSchema.parse(FIXTURE_IDS.failedRun);
  inbox.requested.target = { kind: "run", runId, day: FIXTURE_DAY_WIRE.day };
  const held = Promise.withResolvers<void>();
  const commands: string[] = [];
  let reads = 0;
  let writes = 0;
  const { targetButton, draft } = await inbox.mountInbox(false, false, "settings", async (path, respond, init) => {
    if (path === "/api/v1/commands") {
      writes++;
      assert(typeof init?.body === "string");
      commands.push(DashboardCommandRequestSchema.parse(JSON.parse(init.body)).type);
    }
    if (path === `/api/v1/runs/${runId}` && ++reads === 3) await held.promise;
    return respond();
  });
  const panel = document.querySelector('[role="dialog"][aria-label="Notifications"]');
  assert(panel && draft);
  const keep = () => [...document.querySelectorAll("button")].find(button => button.textContent === "Keep editing");
  targetButton.focus();
  await act(async () => targetButton.click());
  const initialKeep = keep();
  assert(initialKeep);
  const settingsRoute = location.search;
  const go = vi.spyOn(window.history, "go").mockImplementation(() => undefined);
  await act(async () => {
    const state = { hrDashboardRouteCursor: 0 };
    window.history.replaceState(state, "", "/?day=2026-08-02");
    window.dispatchEvent(new PopStateEvent("popstate", { state }));
  });
  assert.deepEqual(go.mock.calls, [[1]]);
  await act(async () => {
    const state = { hrDashboardRouteCursor: 1 };
    window.history.replaceState(state, "", settingsRoute);
    window.dispatchEvent(new PopStateEvent("popstate", { state }));
  });
  const button = keep();
  assert.equal(button === initialKeep, true);
  assert(button);
  await act(async () => button.click());
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  await vi.waitFor(() => assert.equal(document.activeElement === targetButton, true));
  assert.equal(keep() === undefined, true);
  assert.equal(location.search, settingsRoute);
  assert.equal(draft.input.value, draft.value);
  assert.equal(targetButton.closest("li")?.dataset.unread, "true");
  assert.equal(document.querySelector('[role="dialog"][aria-label="Notifications"]') === panel, true);
  assert.equal(writes, 0);
  await act(async () => targetButton.click());
  assert(keep());
  assert.equal(reads, 2);
  const discard = [...document.querySelectorAll("button")].find(candidate => candidate.textContent === "Discard changes");
  assert(discard);
  await act(async () => discard.click());
  assert.equal(reads, 3);
  assert.equal(location.search, settingsRoute);
  assert.equal(draft.input.value, draft.value);
  assert.deepEqual(commands, []);
  await act(async () => { await vi.advanceTimersByTimeAsync(700); });
  const commandsWhilePending = [...commands];
  assert.equal(location.search, settingsRoute);
  await act(async () => held.resolve());
  assert.deepEqual(commandsWhilePending, []);
  assert.equal(new URLSearchParams(location.search).get("run"), runId);
  assert.equal(document.querySelector('[role="dialog"][aria-label="Notifications"]') === null, true);
  assert.equal(writes, 1);
  assert.deepEqual(commands, ["notification-read"]);
  assert.deepEqual(go.mock.calls, [[1]]);
});
it.each(["Keep editing", "Discard changes"])("honors browser Back during the second notification read: %s", async choice => {
  const runId = RunIdSchema.parse(FIXTURE_IDS.failedRun);
  requested.target = { kind: "run", runId, day: FIXTURE_DAY_WIRE.day };
  const held = Promise.withResolvers<void>();
  let reads = 0;
  let writes = 0;
  const { targetButton, draft } = await mountInbox(false, false, "settings", async (path, respond) => {
    if (path === "/api/v1/commands") writes++;
    if (path === `/api/v1/runs/${runId}` && ++reads === 2) await held.promise;
    return respond();
  });
  const panel = document.querySelector('[role="dialog"][aria-label="Notifications"]');
  assert(panel && draft);
  const button = (label: string) => [...document.querySelectorAll("button")].find(candidate => candidate.textContent === label);
  const settingsRoute = location.search;
  targetButton.focus();
  await act(async () => targetButton.click());
  const discard = button("Discard changes");
  assert(discard);
  await act(async () => discard.click());
  assert.equal(reads, 2);
  const go = vi.spyOn(window.history, "go").mockImplementation(() => undefined);
  const backRoute = "?day=2026-08-02";
  await act(async () => {
    const state = { hrDashboardRouteCursor: 0 };
    window.history.replaceState(state, "", backRoute);
    window.dispatchEvent(new PopStateEvent("popstate", { state }));
  });
  assert.deepEqual(go.mock.calls, [[1]]);
  await act(async () => held.resolve());
  assert.equal(location.search, backRoute);
  assert.equal(draft.input.isConnected, true);
  assert.equal(draft.input.value, draft.value);
  assert.equal(targetButton.closest("li")?.dataset.unread, "true");
  assert.equal(panel.isConnected, true);
  assert.equal(writes, 0);
  await act(async () => {
    const state = { hrDashboardRouteCursor: 1 };
    window.history.replaceState(state, "", settingsRoute);
    window.dispatchEvent(new PopStateEvent("popstate", { state }));
  });
  assert.equal(location.search, settingsRoute);
  const backChoice = button(choice);
  assert(backChoice);
  await act(async () => backChoice.click());
  if (choice === "Keep editing") {
    await vi.waitFor(() => assert.equal(document.activeElement === targetButton, true));
    assert.equal(draft.input.value, draft.value);
    assert.equal(location.search, settingsRoute);
    assert.deepEqual(go.mock.calls, [[1]]);
  } else {
    assert.deepEqual(go.mock.calls, [[1], [-1]]);
    await act(async () => {
      const state = { hrDashboardRouteCursor: 0 };
      window.history.replaceState(state, "", backRoute);
      window.dispatchEvent(new PopStateEvent("popstate", { state }));
    });
    assert.equal(location.search, backRoute);
    assert.equal(draft.input.isConnected, false);
  }
  assert.equal(targetButton.closest("li")?.dataset.unread, "true");
  assert.equal(panel.isConnected, true);
  assert.equal(writes, 0);
  if (choice === "Keep editing") {
    await act(async () => targetButton.click());
    const retry = button("Discard changes");
    assert(retry);
    await act(async () => retry.click());
    assert.equal(new URLSearchParams(location.search).get("run"), runId);
    assert.equal(panel.isConnected, false);
    assert.equal(writes, 1);
  }
});
function changeSection(section: string, cursor: number) {
  const state = { hrDashboardRouteCursor: cursor };
  window.history.replaceState(state, "", `/?day=2026-08-02&settings=${section}`);
  window.dispatchEvent(new PopStateEvent("popstate", { state }));
}

function replacementRow() {
  return notificationTargetRow({
    kind: "run", runId: RunIdSchema.parse(FIXTURE_IDS.failedRun), day: FIXTURE_DAY_WIRE.day,
  }, false, FIXTURE_IDS.openGateRun);
}

it.each(["Back", "target replacement", "row removal"])("keeps the Settings draft when %s invalidates notification discard", async change => {
  requested.target = { kind: "run", runId: RunIdSchema.parse(FIXTURE_IDS.failedRun), day: FIXTURE_DAY_WIRE.day };
  let writes = 0;
  const { targetButton, draft, refreshInbox } = await mountInbox(false, false, "settings", (path, respond) => {
    if (path === "/api/v1/commands") writes++;
    return respond();
  });
  const panel = document.querySelector('[role="dialog"][aria-label="Notifications"]');
  assert(panel && draft);
  targetButton.focus();
  await act(async () => targetButton.click());
  const discard = [...document.querySelectorAll("button")].find(button => button.textContent === "Discard changes");
  assert(discard);
  if (change === "Back") await act(async () => changeSection("account", 0));
  else await act(async () => refreshInbox(change === "row removal" ? [] : [replacementRow()]));
  const current = location.search;
  assert.equal(new URLSearchParams(current).get("settings"), change === "Back" ? "account" : "general");
  await act(async () => discard.click());
  const focus = change === "row removal" ? panel : targetButton;
  await vi.waitFor(() => assert.equal(document.activeElement === focus, true));
  assert.equal(location.search, current);
  assert.equal(discard.isConnected, false);
  assert.equal(targetButton.isConnected, change !== "row removal");
  if (change !== "row removal") assert.equal(targetButton.closest("li")?.dataset.unread, "true");
  if (change === "Back") await act(async () => changeSection("general", 1));
  const input = document.querySelector<HTMLInputElement>('[data-settings-path="annualDates.FY2027.jobEndDate"] input[type="date"]');
  assert(input);
  assert.equal(input.value, draft.value);
  assert.equal(writes, 0);
});

async function pendingRun() {
  const runId = RunIdSchema.parse(FIXTURE_IDS.failedRun);
  requested.target = { kind: "run", runId, day: FIXTURE_DAY_WIRE.day };
  const held = Promise.withResolvers<void>();
  const clear = Promise.withResolvers<void>();
  const commands: string[] = [];
  let reads = 0;
  const mounted = await mountInbox(false, false, undefined, async (path, respond, init) => {
    if (path === "/api/v1/commands") {
      assert(typeof init?.body === "string");
      const command = NotificationCommandRequestSchema.parse(JSON.parse(init.body));
      commands.push(command.type);
      if (command.type === "notification-clear") await clear.promise;
    }
    if (path === `/api/v1/runs/${runId}`) {
      reads++;
      await held.promise;
    }
    return respond();
  });
  const panel = document.querySelector('[role="dialog"][aria-label="Notifications"]');
  assert(panel);
  const route = location.search;
  mounted.targetButton.focus();
  await act(async () => mounted.targetButton.click());
  assert.equal(reads, 1);
  return { ...mounted, panel, route, commands, held, clear };
}

it.each(["Erase", "Clear all"])("ignores a pending run read after %s hides the row", async label => {
  const { panel, route, commands, held, clear, targetButton } = await pendingRun();
  const button = panel.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  assert(button);
  await act(async () => button.click());
  assert.equal(targetButton.isConnected, false);
  const header = panel.querySelector(".notice-popover-head");
  assert(header);
  assert.equal(document.activeElement === header, true);
  await act(async () => held.resolve());
  assert.equal(location.search, route);
  assert.equal(panel.isConnected, true);
  assert.equal(document.activeElement === header, true);
  assert.deepEqual(commands, ["notification-clear"]);
  await act(async () => clear.resolve());
});

it.each(["removes", "retargets"])("ignores a pending run read when a refresh %s the row", async change => {
  const { panel, route, commands, held, refreshInbox, targetButton } = await pendingRun();
  await act(async () => refreshInbox(change === "removes" ? [] : [replacementRow()]));
  assert.equal(targetButton.isConnected, change !== "removes");
  const focus = change === "removes" ? panel.querySelector(".notice-popover-head") : targetButton;
  assert(focus);
  assert.equal(document.activeElement === focus, true);
  await act(async () => held.resolve());
  assert.equal(location.search, route);
  assert.equal(panel.isConnected, true);
  assert.equal(document.activeElement === focus, true);
  assert.deepEqual(commands, []);
});

it("opens the current run when a refresh retains the same notification target", async () => {
  const { panel, commands, held, refreshInbox } = await pendingRun();
  const runId = RunIdSchema.parse(FIXTURE_IDS.failedRun);
  const row = notificationTargetRow({ kind: "run", runId, day: FIXTURE_DAY_WIRE.day }, false, undefined);
  assert(row.kind === "notification");
  const revision = RowRevisionSchema.parse(row.revision + 1);
  await act(async () => refreshInbox([{ ...row, revision }]));
  await act(async () => held.resolve());
  assert.equal(new URLSearchParams(location.search).get("run"), runId);
  assert.equal(panel.isConnected, false);
  assert.deepEqual(commands, ["notification-read"]);
});

it.each(["refusal", "abort", "row removal", "route change", "Keep editing", "success"])(
  "settles the Settings discard only with a current second run read: %s", async outcome => {
    const runId = RunIdSchema.parse(FIXTURE_IDS.failedRun);
    requested.target = { kind: "run", runId, day: FIXTURE_DAY_WIRE.day };
    const held = Promise.withResolvers<void>();
    let reads = 0;
    let writes = 0;
    const { targetButton, draft, refreshInbox } = await mountInbox(false, false, "settings", async (path, respond) => {
      if (path === "/api/v1/commands") writes++;
      if (path === `/api/v1/runs/${runId}` && ++reads === 2) {
        await held.promise;
        if (outcome === "abort") throw new DOMException("Synthetic cancellation", "AbortError");
        if (outcome === "refusal") return Response.json({
          state: "error", code: "DASHBOARD_READ_FAILED", message: "Synthetic read failure", retryable: true,
        }, { status: 503 });
      }
      return respond();
    });
    assert(draft);
    const panel = document.querySelector('[role="dialog"][aria-label="Notifications"]');
    assert(panel);
    const settingsRoute = location.search;
    targetButton.focus();
    await act(async () => targetButton.click());
    assert.equal(reads, 1);
    const discard = [...document.querySelectorAll("button")].find(button => button.textContent === "Discard changes");
    assert(discard);
    await act(async () => discard.click());
    assert.equal(reads, 2);
    assert.equal(location.search, settingsRoute);
    const draftWhilePending = draft.input.value;
    assert.equal(writes, 0);
    if (outcome === "row removal") await act(async () => refreshInbox([]));
    if (outcome === "route change") await act(async () => changeSection("account", 0));
    if (outcome === "Keep editing") {
      const keep = [...document.querySelectorAll("button")].find(button => button.textContent === "Keep editing");
      assert(keep);
      await act(async () => keep.click());
    }
    const priorRoute = location.search;
    await act(async () => held.resolve());
    if (outcome === "success") {
      assert.equal(new URLSearchParams(location.search).get("run"), runId);
      assert.equal(panel.isConnected, false);
      assert.equal(draft.input.isConnected, false);
      assert.equal(writes, 1);
    } else {
      assert.equal(location.search, priorRoute);
      assert.equal(discard.isConnected, false);
      assert.equal(panel.isConnected, true);
      assert.equal(writes, 0);
      if (outcome === "refusal" || outcome === "abort") assert.match(panel.textContent ?? "", /Could not open this run/);
      if (outcome === "route change") await act(async () => changeSection("general", 1));
      const input = document.querySelector<HTMLInputElement>('[data-settings-path="annualDates.FY2027.jobEndDate"] input[type="date"]');
      assert(input);
      assert.equal(input.value, draft.value);
    }
    assert.equal(draftWhilePending, draft.value);
  },
);

it("returns focus to Notifications when Keep editing closes over a disabled row", async () => {
  requested.target = { kind: "run", runId: RunIdSchema.parse(FIXTURE_IDS.failedRun), day: FIXTURE_DAY_WIRE.day };
  const { targetButton, draft, refuseInboxStatus } = await mountInbox(false, false, "settings");
  assert(draft);
  const panel = document.querySelector('[role="dialog"][aria-label="Notifications"]');
  assert(panel);
  targetButton.focus();
  await act(async () => targetButton.click());
  const keep = [...document.querySelectorAll("button")].find(button => button.textContent === "Keep editing");
  assert(keep);
  await act(async () => refuseInboxStatus());
  assert.equal(targetButton.disabled && targetButton.isConnected, true);
  await act(async () => keep.click());
  await vi.waitFor(() => assert.equal(document.activeElement === panel, true));
  assert.equal(draft.input.value, draft.value);
});

it.each(["East roster", "Spreadsheets"])("keeps Search and the edited Settings date when leaving for %s is cancelled", async destination => {
  vi.spyOn(search, "useLibrarySheets").mockReturnValue({ sheets: [{ id: "east", name: "East roster", detail: "July" }] });
  requested.target = { kind: "run", runId: RunIdSchema.parse(FIXTURE_IDS.failedRun), day: FIXTURE_DAY_WIRE.day };
  const { draft, bell } = await mountInbox(false, false, "settings");
  assert(draft);
  await act(async () => bell.click());
  const origin = document.querySelector<HTMLButtonElement>('[aria-label="Back to app, Close settings"]');
  assert(origin);
  origin.focus();
  await act(async () => { origin.dispatchEvent(new KeyboardEvent("keydown", { key: "/", code: "Slash", bubbles: true })); });
  const sheet = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(el => el.textContent?.includes(destination));
  assert(sheet);
  const input = document.activeElement;
  assert.ok(input && input.matches('[aria-label="Search Relay"]'));
  await act(async () => sheet.click());
  const keep = [...document.querySelectorAll("button")].find(el => el.textContent === "Keep editing");
  assert(keep);
  await act(async () => keep.click());
  await vi.waitFor(() => assert.ok(document.activeElement === input));
  assert.ok(sheet.isConnected && draft.input.isConnected);
  assert.equal(draft.input.value, draft.value);
  assert.equal(new URLSearchParams(location.search).get("settings"), "general");
  await act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
  await vi.waitFor(() => assert.ok(document.activeElement === origin));
});
