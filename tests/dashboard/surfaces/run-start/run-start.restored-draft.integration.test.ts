// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { afterEach, it } from "vitest";
import { DashboardApp } from "../../../../src/dashboard/app/dashboard-app.js";
import { parseRoute, routeToSearch } from "../../../../src/dashboard/app/navigation/url-state.js";
import { createDashboardAppMount } from "../../../support/helpers/dashboard/dashboard-app-mount.js";
import { loadLazyPages } from "../../../support/helpers/dashboard/lazy-pages.js";
import { createRunJourneyWorld } from "../../../support/helpers/dashboard/run-journey-world.js";

const world = createRunJourneyWorld();
const screen = createDashboardAppMount();
afterEach(async () => {
  await screen.dispose();
  await world.cleanup();
}, 60_000);

const dialog = () => document.querySelector(".launch-dialog");
const effectiveDate = () => dialog()?.querySelector<HTMLInputElement>('input[aria-label="Effective date"]');
const typed = () => dialog()?.querySelector<HTMLTextAreaElement>("textarea");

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
