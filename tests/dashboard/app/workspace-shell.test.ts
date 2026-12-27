// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, it, vi } from "vitest";
import { notificationsSample } from "../../support/fixtures/dashboard/notifications-sample.js";
import { sampleInbox } from "../../support/fixtures/dashboard/notifications-preview.js";
import { applyNotificationReads } from "../../../src/dashboard/surfaces/notifications/notifications-view-model.js";
import * as main from "../../../src/dashboard/app/workspace-main.js";
import { RunHistoryTargetSchema } from "../../../src/models/dashboard/run-history.js";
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
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  window.history.replaceState(null, "", "/");
});

const ACTIVE_PROFILE = { state: "active", profileId: "00000000-0000-4000-8000-000000000001", epoch: 1, duoState: "ready",
  account: { name: "Jordan Lee", initials: "JL", timekeeper: "Jordan Lee", timekeeperInitials: "JL" } };

async function mountWorkspace(workflowComposition = MOCK_WORKFLOW_COMPOSITION, needsYou: number | Promise<number> = 0): Promise<HTMLElement> {
  const { app } = createFixtureBff();
  const transport = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) =>
    new URL(url).pathname === "/api/v1/profile/state" ? Response.json(ACTIVE_PROFILE) : app.request(url, init) });
  const history = transport.assistantHistory?.bind(transport);
  assert.ok(history);
  const client: DashboardClient = { ...transport, assistantHistory: async signal => ({ ...await history(signal), needsYou: await needsYou }), subscribeDay: options => {
    options.onDay(FIXTURE_DAY_WIRE);
    options.onState({ state: "live" });
    return { select() {}, close() {} };
  } };
  window.history.replaceState(null, "", `/?day=${FIXTURE_DAY_WIRE.day}`);
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root?.render(createElement(DashboardClientProvider, { client, children: createElement(DashboardApp, {
    workflowComposition, previewPreferences: createPersonPreferences("preview"),
  }) })));
  let rail: HTMLElement | null = null;
  await vi.waitFor(() => {
    rail = document.querySelector<HTMLElement>('aside[aria-label="Workspace"]');
    assert.ok(rail);
  });
  assert.ok(rail);
  return rail;
}

function assertFooterEndsWithSettings(rail: HTMLElement): void {
  const footer = rail.querySelector(".workspace-rail-footer");
  assert.ok(footer);
  assert.equal(footer.querySelector(".workspace-rail-profile") === null, true);
  assert.doesNotMatch(footer.textContent ?? "", /Jordan Lee|\bJL\b/u);
  const labels = [...footer.querySelectorAll("button")].map(button => button.getAttribute("aria-label"));
  assert.equal(labels.includes("Log out"), false);
  const [first] = footer.querySelectorAll(".workspace-rail-icon-group");
  assert.ok(first);
  assert.deepEqual([...first.querySelectorAll("button")].map(button => button.getAttribute("aria-label")), ["Settings"]);
  assert.equal(labels[0], "Settings");
  assert.equal(document.querySelector(".hub-logout") === null, true);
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

it("remounts the launcher only when the workspace profile changes", async () => {
  const Original = main.WorkspaceMain;
  const first = RunHistoryTargetSchema.parse({ profileId: ACTIVE_PROFILE.profileId, epoch: 1 });
  let change: (target: typeof first) => void;
  const wrapper = vi.spyOn(main, "WorkspaceMain").mockImplementation(function WithProfile({ workspace, input }) {
    const [target, setTarget] = useState(first);
    change = setTarget;
    return createElement(Original, { workspace, input: { ...input, profile: { ...input.profile, target } } });
  });
  const launcher = () => {
    const button = document.querySelector("[data-assistant-launcher]");
    assert.ok(button);
    return button;
  };
  try {
    await mountWorkspace();
    const before = await vi.waitFor(launcher);
    await act(async () => change({ ...first, epoch: 2 }));
    assert.ok(launcher() === before);
    const other = RunHistoryTargetSchema.parse({ profileId: "00000000-0000-4000-8000-000000000002", epoch: 2 });
    await act(async () => change(other));
    assert.ok(launcher() !== before);
    assert.equal(before.isConnected, false);
  } finally {
    wrapper.mockRestore();
  }
});

it("adds only unread priority items to the workspace launcher and keeps served attention after reading", async () => {
  const base = notificationsSample("centre");
  let readAll: () => Promise<void>;
  function useInbox() {
    const [reads, setReads] = useState<Readonly<Record<string, boolean>>>({});
    const inbox = sampleInbox(applyNotificationReads(base, reads), base, setReads);
    readAll = () => inbox.readAll();
    return inbox;
  }
  const withInbox: typeof MOCK_WORKFLOW_COMPOSITION = workflows => {
    const composition = MOCK_WORKFLOW_COMPOSITION(workflows);
    return { ...composition, harness: { ...composition.harness, useInbox } };
  };
  await mountWorkspace(withInbox, 2);
  const buttons = document.querySelectorAll("[data-assistant-launcher]");
  assert.equal(buttons.length, 1);
  const button = buttons.item(0);
  await vi.waitFor(() => assert.equal(button.getAttribute("aria-label"), "Assistant, 5 needs you"));
  assert.equal(button.querySelectorAll('[data-state="needs-you"]').length, 1);
  await act(async () => readAll());
  assert.equal(button.isConnected, true);
  assert.equal(button.getAttribute("aria-label"), "Assistant, 2 needs you");
  assert.equal(button.querySelectorAll('[data-state="needs-you"]').length, 1);

  await act(async () => root?.unmount());
  const pending = Promise.withResolvers<number>();
  await mountWorkspace(withInbox, pending.promise);
  const replacement = document.querySelector("[data-assistant-launcher]");
  assert.ok(replacement);
  assert.equal(replacement.getAttribute("aria-label"), "Assistant, 3 needs you");
  await act(async () => pending.resolve(1));
  await vi.waitFor(() => assert.equal(replacement.getAttribute("aria-label"), "Assistant, 4 needs you"));
});
