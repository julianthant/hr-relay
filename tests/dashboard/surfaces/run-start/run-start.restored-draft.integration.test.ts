// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { afterEach, it, onTestFinished, vi } from "vitest";
import { DashboardApp } from "../../../../src/dashboard/app/dashboard-app.js";
import { parseRoute, routeToSearch } from "../../../../src/dashboard/app/navigation/url-state.js";
import { systemClock } from "../../../../src/rules/time/clock.js";
import { createDashboardAppMount } from "../../../support/helpers/dashboard/dashboard-app-mount.js";
import { loadLazyPages } from "../../../support/helpers/dashboard/lazy-pages.js";
import { buttonsIn, createRunJourneyWorld } from "../../../support/helpers/dashboard/run-journey-world.js";
import { EXECUTOR_EID } from "../../../support/helpers/executor-sessions.js";

const world = createRunJourneyWorld();
const screen = createDashboardAppMount();
afterEach(async () => {
  await screen.dispose();
  await world.cleanup();
}, 60_000);

const dialog = () => document.querySelector(".launch-dialog");
const effectiveDate = () => dialog()?.querySelector<HTMLInputElement>('input[aria-label="Effective date"]');
const typed = () => dialog()?.querySelector<HTMLTextAreaElement>("textarea");
const activeStage = () => dialog()?.querySelector('[aria-current="step"] button')?.getAttribute("aria-label");

async function back() {
  await act(async () => {
    const arrived = new Promise<void>(resolve => window.addEventListener("popstate", () => resolve(), { once: true }));
    window.history.back();
    await arrived;
  });
}

async function enterEmployee() {
  const input = typed();
  assert.ok(input);
  const descriptor: { set?: (this: HTMLTextAreaElement, value: string) => void } | undefined = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value");
  const setValue = descriptor?.set;
  assert.ok(setValue);
  await act(async () => {
    setValue.call(input, "10812345");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("restores Start for a different workflow and only reports a draft after an edit", async () => {
  const relay = await world.open();
  const view = { workflow: "person-lookup", launchServed: "work-study", launchStage: "Input" } as const;
  window.history.replaceState(null, "", `/${routeToSearch({ start: true, view })}`);
  await screen.mountSurface(relay.client, createElement(DashboardApp));
  await loadLazyPages();
  const date = await relay.waitFor(effectiveDate, "the restored Work-Study effective date");
  assert.equal(parseRoute(window.location.search).view?.workflow, "person-lookup");
  const expectedDate = date.value;
  assert.match(expectedDate, /^\d{2}\/\d{2}\/\d{4}$/u);

  const reopen = async () => {
    await relay.press(dialog, /^Close$/u);
    await relay.waitFor(() => dialog() === null ? true : undefined, "the Start dialog to close");
    assert.equal(parseRoute(window.location.search).start, false);
    await back();
    const returnedDate = await relay.waitFor(effectiveDate, "the returned Work-Study effective date");
    assert.equal(parseRoute(window.location.search).view?.launchServed, "work-study");
    assert.equal(returnedDate.value, expectedDate);
  };
  await reopen();
  assert.equal(typed()?.value, "");
  assert.doesNotMatch(dialog()?.textContent ?? "", /Draft kept/u);

  await enterEmployee();
  await reopen();
  assert.equal(typed()?.value, "10812345");
  assert.match(dialog()?.textContent ?? "", /Draft kept/u);
  assert.deepEqual([relay.stored.startOutcomes(), relay.stored.runs(), relay.stored.writeAttempts()], [[], [], []]);
  assert.equal(relay.stored.writeIntents(), 0);
});

it("does not report a kept draft when Rerun opens for the same workflow", async () => {
  const relay = await world.open();
  relay.breakUcpath();
  const source = await relay.start("person-lookup", { mode: "search", emplId: EXECUTOR_EID, crmCheck: true, keepNonHdh: false, includeCrmDates: true });
  await relay.ends(source, "failed");
  const stored = () => [relay.stored.runs(), relay.stored.failures(), relay.stored.startOutcomes(), relay.stored.writeAttempts(), relay.stored.writeIntents()];
  const before = stored();
  window.history.replaceState(null, "", `/${routeToSearch({ start: false, day: systemClock.todayLocal(), run: source, view: { workflow: "person-lookup" } })}`);
  await screen.mountSurface(relay.client, createElement(DashboardApp));
  await loadLazyPages();

  const openStart = async () => {
    await relay.press(() => document.querySelector('[aria-label="Queue header"]'), /^Start run$/u);
    return relay.waitFor(typed, "the Person Lookup input");
  };
  const close = async () => {
    await relay.press(dialog, /^Close$/u);
    await relay.waitFor(() => dialog() === null ? true : undefined, "the Start dialog to close");
  };
  await openStart();
  assert.equal(parseRoute(window.location.search).view?.launchServed, "person-lookup");
  await enterEmployee();
  await close();
  const timers = vi.spyOn(window, "setTimeout");
  onTestFinished(() => timers.mockRestore());
  const noticeTimers = () => timers.mock.calls.filter(([, ms]) => ms === 6000).length;
  assert.equal((await openStart()).value, "10812345");
  assert.match(dialog()?.textContent ?? "", /Draft kept/u);
  assert.equal(noticeTimers(), 1);
  await close();

  await relay.press(() => document.querySelector(`[data-demo-row-id="${source}"]`), /^Rerun$/u);
  const rerun = await relay.waitFor(() => {
    const opened = document.querySelector(".launch-rerun");
    const ready = opened?.querySelector("#run-start-steps") && buttonsIn(opened).some(button => button.textContent === "Next" && !button.disabled);
    return ready ? opened : undefined;
  }, "the failed run's steps");
  assert.equal(parseRoute(window.location.search).view?.launchRerun?.runId, source);
  assert.doesNotMatch(rerun.textContent ?? "", /Draft kept/u);
  assert.equal(noticeTimers(), 1);
  assert.deepEqual(stored(), before);
}, 180_000);

it("shows Input for unavailable Steps without adding a history entry and keeps edits across Back", async () => {
  const relay = await world.open();
  const view = { workflow: "person-lookup", launchServed: "person-lookup", launchStage: "Steps", launchCustomize: false } as const;
  window.history.replaceState(null, "", `/${routeToSearch({ start: true, view })}`);
  await screen.mountSurface(relay.client, createElement(DashboardApp));
  await loadLazyPages();
  await relay.waitFor(typed, "the restored input");
  assert.equal(activeStage(), "1 Input");
  assert.ok(dialog()?.querySelector('button[aria-label="3 Steps"]') === null);
  assert.equal(parseRoute(window.location.search).view?.launchStage, "Steps");

  await enterEmployee();
  await relay.press(dialog, /^Next$/u);
  assert.equal(activeStage(), "2 Start");
  const customize = await relay.waitFor(() => [...dialog()?.querySelectorAll<HTMLInputElement>('[role="switch"]') ?? []]
    .find(node => node.closest("label")?.textContent === "Customize steps"), "Customize steps");
  await act(async () => { customize.click(); });
  assert.equal(activeStage(), "2 Start");
  assert.equal(dialog()?.querySelector<HTMLButtonElement>('button[aria-label="3 Steps"]')?.disabled, true);
  await relay.press(dialog, /^Next$/u);
  assert.equal(activeStage(), "3 Steps");
  await back();
  assert.equal(activeStage(), "2 Start");
  await back();
  assert.equal(activeStage(), "2 Start");
  assert.ok(dialog()?.querySelector('button[aria-label="3 Steps"]') === null);
  await back();
  assert.equal(activeStage(), "1 Input");
  assert.equal(typed()?.value, "10812345");
  assert.deepEqual([relay.stored.startOutcomes(), relay.stored.runs(), relay.stored.writeAttempts()], [[], [], []]);
  assert.equal(relay.stored.writeIntents(), 0);
});
