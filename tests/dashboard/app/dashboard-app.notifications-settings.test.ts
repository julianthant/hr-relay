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
const { requested, mountInbox } = notificationMounts(() => {
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  return { host, root };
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
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "/");
});

it("retries a notification after browser Back replaces its dirty Settings confirmation and Keep editing", async () => {
  const runId = RunIdSchema.parse(FIXTURE_IDS.failedRun);
  requested.target = { kind: "run", runId, day: FIXTURE_DAY_WIRE.day };
  let writes = 0;
  const { targetButton, draft } = await mountInbox(false, false, "settings", (path, respond) => {
    if (path === "/api/v1/commands") writes++;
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
  await vi.waitFor(() => assert.equal(document.activeElement === targetButton, true));
  assert.equal(keep() === undefined, true);
  assert.equal(location.search, settingsRoute);
  assert.equal(draft.input.value, draft.value);
  assert.equal(targetButton.closest("li")?.dataset.unread, "true");
  assert.equal(document.querySelector('[role="dialog"][aria-label="Notifications"]') === panel, true);
  assert.equal(writes, 0);
  await act(async () => targetButton.click());
  assert(keep());
  const discard = [...document.querySelectorAll("button")].find(candidate => candidate.textContent === "Discard changes");
  assert(discard);
  await act(async () => discard.click());
  assert.equal(new URLSearchParams(location.search).get("run"), runId);
  assert.equal(document.querySelector('[role="dialog"][aria-label="Notifications"]') === null, true);
  assert.equal(writes, 1);
  assert.deepEqual(go.mock.calls, [[1]]);
});
