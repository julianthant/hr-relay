// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, it, vi } from "vitest";
import { RunIdSchema } from "../../../src/rules/identity/ids.js";
import { FIXTURE_IDS } from "../../support/fixtures/dashboard/fixture-queue.js";
import { FIXTURE_DAY_WIRE } from "../../support/helpers/dashboard/mock-world/fixture-queue.js";
import { notificationMounts } from "../../support/helpers/dashboard/notification-mounts.js";

let root: Root | undefined;
const inbox = notificationMounts(() => {
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  return { host, root };
}, () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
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

function button(label: string) {
  const found = [...document.querySelectorAll("button")].find(candidate => candidate.textContent === label);
  assert(found, label);
  return found;
}

function confirmation() {
  const dialog = button("Discard changes").closest('[role="dialog"]');
  assert(dialog);
  return dialog;
}

function arriveAt(cursor: number, route: string) {
  const state = { hrDashboardRouteCursor: cursor };
  window.history.replaceState(state, "", route);
  window.dispatchEvent(new PopStateEvent("popstate", { state }));
}

const runQueuedTimers = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });

async function leaveDirtySettings() {
  const runId = RunIdSchema.parse(FIXTURE_IDS.failedRun);
  inbox.requested.target = { kind: "run", runId, day: FIXTURE_DAY_WIRE.day };
  const held = Promise.withResolvers<void>();
  let reads = 0;
  let writes = 0;
  const { targetButton, draft } = await inbox.mountInbox(false, false, "settings", async (path, respond) => {
    if (path === "/api/v1/commands") writes++;
    const second = path === `/api/v1/runs/${runId}` && ++reads === 2;
    const response = await respond();
    if (second) await held.promise;
    return response;
  });
  const panel = document.querySelector('[role="dialog"][aria-label="Notifications"]');
  assert(draft && panel);
  const settingsRoute = location.search;
  const go = vi.spyOn(window.history, "go").mockImplementation(() => undefined);
  targetButton.focus();
  await act(async () => targetButton.click());
  const keepEditingReturnsTo = async (origin: HTMLElement) => {
    await act(async () => button("Keep editing").click());
    await runQueuedTimers();
    assert.equal(document.activeElement === origin, true);
    assert.equal(document.body.textContent?.includes("Discard changes?"), false);
    assert.equal(panel.isConnected, true);
    assert.equal(targetButton.isConnected && !targetButton.disabled, true);
    assert.equal(targetButton.closest("li")?.dataset.unread, "true");
    assert.equal(draft.input.isConnected, true);
    assert.equal(draft.input.value, draft.value);
    assert.equal(location.search, settingsRoute);
    assert.deepEqual(go.mock.calls, [[1]]);
    assert.equal(writes, 0);
  };
  return { targetButton, panel, settingsRoute, held, readCount: () => reads, keepEditingReturnsTo };
}

it.each(["the notification", "a control focused since"])(
  "returns focus to %s when Back opens a new Settings confirmation before the closed one returns focus", async expected => {
    const { targetButton, panel, settingsRoute, held, readCount, keepEditingReturnsTo } = await leaveDirtySettings();
    const first = confirmation();
    let focusReturns = 0;
    first.addEventListener("focusScope.autoFocusOnUnmount", () => { focusReturns++; });
    await act(async () => button("Discard changes").click());
    assert.equal(readCount(), 2);
    await act(async () => arriveAt(0, "/?day=2026-08-02"));
    await act(async () => held.resolve());
    assert.equal(first.isConnected, false);
    const filter = panel.querySelector<HTMLInputElement>('input[type="radio"][value="unread"]');
    assert(filter);
    if (expected === "a control focused since") filter.focus();
    await act(async () => arriveAt(1, settingsRoute));
    const replacement = confirmation();
    assert.equal(replacement === first, false);
    assert.equal(focusReturns, 0);
    await runQueuedTimers();
    assert.equal(focusReturns, 1);
    assert.equal(replacement.contains(document.activeElement), true);
    await keepEditingReturnsTo(expected === "the notification" ? targetButton : filter);
  },
);

it("returns focus to the notification when Back asks again before the cancelled Settings confirmation leaves the screen", async () => {
  const { targetButton, settingsRoute, keepEditingReturnsTo } = await leaveDirtySettings();
  const first = confirmation();
  await act(async () => arriveAt(0, "/?day=2026-08-02"));
  await act(async () => {
    button("Keep editing").click();
    arriveAt(1, settingsRoute);
  });
  assert.equal(confirmation() === first, true);
  assert.equal(first.contains(document.activeElement), true);
  await keepEditingReturnsTo(targetButton);
});
