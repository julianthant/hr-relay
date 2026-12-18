// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, it, vi } from "vitest";
import { DashboardApp } from "../../../src/dashboard/app/dashboard-app.js";
import { createDashboardClient, type DashboardClient } from "../../../src/dashboard/client/index.js";
import { DashboardClientProvider } from "../../../src/dashboard/state/client-context.js";
import { createPersonPreferences } from "../../../src/dashboard/state/person-preferences-model.js";
import { createFixtureBff } from "../../support/helpers/dashboard/fixture-bff.js";
import { FIXTURE_DAY_WIRE } from "../../support/helpers/dashboard/mock-world/fixture-queue.js";
import { MOCK_WORKFLOW_COMPOSITION } from "../../support/helpers/dashboard/mock-world/workflow-composition.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
Reflect.set(globalThis, "ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
let root: Root | undefined;
afterEach(async () => { await act(async () => root?.unmount()); root = undefined; document.body.replaceChildren(); window.history.replaceState(null, "", "/"); });

const ACTIVE_PROFILE = { state: "active", profileId: "00000000-0000-4000-8000-000000000001", epoch: 1, duoState: "ready",
  account: { name: "Jordan Lee", initials: "JL", ucpathUsername: "jordan.lee@ucsd.edu", timekeeper: "Jordan Lee", timekeeperInitials: "JL", lastSignedInAt: "2026-11-10T08:30:00-08:00" } };

async function mountWorkspace(): Promise<HTMLElement> {
  const { app } = createFixtureBff();
  const transport = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) =>
    new URL(url).pathname === "/api/v1/profile/state" ? Response.json(ACTIVE_PROFILE) : app.request(url, init) });
  const client: DashboardClient = { ...transport, subscribeDay: options => {
    options.onDay(FIXTURE_DAY_WIRE); options.onState({ state: "live" }); return { select() {}, close() {} };
  } };
  window.history.replaceState(null, "", `/?day=${FIXTURE_DAY_WIRE.day}`);
  const host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => root?.render(createElement(DashboardClientProvider, { client, children: createElement(DashboardApp, {
    workflowComposition: MOCK_WORKFLOW_COMPOSITION, previewPreferences: createPersonPreferences("preview"),
  }) })));
  let rail: HTMLElement | null = null;
  await vi.waitFor(() => { rail = document.querySelector<HTMLElement>('aside[aria-label="Workspace"]'); assert.ok(rail); });
  assert.ok(rail);
  return rail;
}

function assertFooterEndsWithSettings(rail: HTMLElement): void {
  const footer = rail.querySelector(".workspace-rail-footer");
  assert.ok(footer);
  assert.equal(footer.querySelector(".workspace-rail-profile"), null);
  assert.doesNotMatch(footer.textContent ?? "", /Jordan Lee|jordan\.lee@ucsd\.edu|\bJL\b/u);
  const labels = [...footer.querySelectorAll("button")].map(button => button.getAttribute("aria-label"));
  assert.equal(labels.includes("Log out"), false);
  const [first] = footer.querySelectorAll(".workspace-rail-icon-group");
  assert.ok(first);
  assert.deepEqual([...first.querySelectorAll("button")].map(button => button.getAttribute("aria-label")), ["Settings"]);
  assert.equal(labels[0], "Settings");
  assert.equal(document.querySelector(".hub-logout"), null);
  assert.doesNotMatch(document.body.textContent ?? "", /Log out\?/u);
}

it("ends the rail footer's account controls with Settings and shows no account block or Log out, expanded and collapsed", async () => {
  const rail = await mountWorkspace();
  const toggle = [...rail.querySelectorAll("button")].find(button => /sidebar$/u.test(button.getAttribute("aria-label") ?? ""));
  assert.ok(toggle);
  const startedCollapsed = rail.dataset.collapsed !== undefined;
  assertFooterEndsWithSettings(rail);
  await act(async () => toggle.click());
  assert.equal(rail.dataset.collapsed !== undefined, !startedCollapsed);
  assertFooterEndsWithSettings(rail);
});
