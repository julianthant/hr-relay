// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { it, vi } from "vitest";
import { DashboardApp } from "../../../../src/dashboard/app/dashboard-app.js";
import { useDashboardNavigation, type SettingsExitGuard } from "../../../../src/dashboard/app/navigation/navigation-model.js";
import type { NativeRouteHistory, PopstateRouteHandler, RouteHistoryTarget } from "../../../../src/dashboard/app/navigation/route-history-model.js";
import { createDashboardClient, type DashboardClient } from "../../../../src/dashboard/client/index.js";
import { DashboardClientProvider } from "../../../../src/dashboard/state/client-context.js";
import { createPersonPreferences } from "../../../../src/dashboard/state/person-preferences-model.js";
import { PublicProfileStateSchema, type DuoReenrolState } from "../../../../src/models/profiles/public-profile.js";
import { createFixtureBff } from "../../../support/helpers/dashboard/fixture-bff.js";
import { loadLazyPages } from "../../../support/helpers/dashboard/lazy-pages.js";
import { FIXTURE_DAY_WIRE } from "../../../support/helpers/dashboard/mock-world/fixture-queue.js";
import { MOCK_WORKFLOW_COMPOSITION } from "../../../support/helpers/dashboard/mock-world/workflow-composition.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

it("accepts browser Back from Settings while Duo setup is open", async () => {
  const profileId = "00000000-0000-4000-8000-000000000001";
  const session = PublicProfileStateSchema.parse({ state: "active", profileId, epoch: 1, duoState: "ready",
    account: { name: "Jordan Lee", initials: "JL", timekeeper: "Jordan Lee", timekeeperInitials: "JL", lastSignedInAt: "2026-11-10T08:30:00-08:00" } });
  const setup: DuoReenrolState = { state: "duo-reenrol", profileId, operationId: "00000000-0000-4000-8000-000000000002",
    step: "duo", browser: { state: "open", generation: 1 }, methods: { key: { state: "idle",
      ceremonyObserved: false, portalAccepted: false, operatorConfirmed: false, exactCredentialRequestObserved: false } } };
  const { app } = createFixtureBff();
  const client: DashboardClient = {
    ...createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => app.request(url, init) }),
    readProfileSession: async () => session,
    readProfileDuoKeys: async () => ({ revision: 1, keys: [] }),
    beginProfileDuoReenrol: async () => setup,
    readProfileDuoReenrol: async () => setup,
    cancelProfileDuoReenrol: async () => session,
    subscribeDay: options => {
      options.onDay(FIXTURE_DAY_WIRE);
      options.onState({ state: "live" });
      return { select() {}, close() {} };
    },
  };
  const previousUrl = window.location.href;
  const previousState: unknown = window.history.state;
  window.history.replaceState({ hrDashboardRouteCursor: 0 }, "", "/");
  window.history.pushState({ hrDashboardRouteCursor: 1 }, "", "/?settings=account");
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const button = (label: string) => [...host.querySelectorAll("button")].find(control => (control.getAttribute("aria-label") ?? control.textContent) === label);
  const settings = () => host.querySelector('nav[aria-label="Settings sections"]');
  const errors: Error[] = [];
  const captureError = (event: ErrorEvent) => {
    errors.push(event.error instanceof Error ? event.error : new Error(event.message));
    event.preventDefault();
  };
  window.addEventListener("error", captureError);
  try {
    await act(async () => root.render(createElement(DashboardClientProvider, { client,
      children: createElement(DashboardApp, { workflowComposition: MOCK_WORKFLOW_COMPOSITION,
        previewPreferences: createPersonPreferences("preview") }),
    })));
    await loadLazyPages();
    const openSetup = await vi.waitFor(() => {
      assert.ok(settings());
      const control = button("Set up");
      assert.ok(control);
      return control;
    });
    await act(async () => openSetup.click());
    assert.equal(host.querySelector("h1")?.textContent, "Set up Duo again");
    assert.ok(settings() === null, "Duo setup unmounts Settings");

    await act(async () => {
      const popped = new Promise<void>(resolve => window.addEventListener("popstate", () => resolve(), { once: true }));
      window.history.back();
      await popped;
    });

    const cancelSetup = button("Cancel setup");
    assert.ok(cancelSetup);
    await act(async () => cancelSetup.click());
    await vi.waitFor(() => assert.ok(errors.length > 0 || host.querySelector('[data-settings-takeover="false"]')));
    const [error] = errors;
    if (error !== undefined) throw error;
    assert.ok(settings() === null, "Back leaves Settings closed");
    assert.equal(window.location.search, "");
  } finally {
    window.removeEventListener("error", captureError);
    await act(async () => root.unmount());
    host.remove();
    window.history.replaceState(previousState, "", previousUrl);
  }
});

it("restores Settings before running its exit guard on a dirty popstate", async () => {
  const accept = vi.fn<NativeRouteHistory["accept"]>();
  const restore = vi.fn<NativeRouteHistory["restore"]>();
  const replay = vi.fn<NativeRouteHistory["replay"]>();
  const nativeHistory: NativeRouteHistory = { accept, restore, replay };
  const guard = vi.fn<SettingsExitGuard>();
  const onPopstateRef: { current: PopstateRouteHandler | undefined } = { current: undefined };
  const target: RouteHistoryTarget = { route: { start: false }, cursor: 0 };

  function Harness() {
    const { onSettingsExitGuardChange } = useDashboardNavigation({
      route: { start: false, settings: "account" },
      onPopstateRef,
      nativeHistory,
    });
    useLayoutEffect(() => {
      onSettingsExitGuardChange(guard);
    }, [onSettingsExitGuardChange]);
    return null;
  }

  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(createElement(Harness)));
    const popstate = onPopstateRef.current;
    assert.ok(popstate);
    popstate(target);

    assert.equal(restore.mock.calls.length, 1);
    const [restoreCall] = restore.mock.calls;
    assert.ok(restoreCall);
    const [restoredTarget, afterRestore] = restoreCall;
    assert.equal(restoredTarget, target);
    assert.equal(guard.mock.calls.length, 0);
    assert.equal(replay.mock.calls.length, 0);

    afterRestore();
    assert.equal(guard.mock.calls.length, 1);
    const [guardCall] = guard.mock.calls;
    assert.ok(guardCall);
    const [proceed] = guardCall;
    assert.equal(replay.mock.calls.length, 0);

    proceed();
    assert.equal(replay.mock.calls.length, 1);
    assert.equal(replay.mock.calls[0]?.[0], target);
    assert.equal(accept.mock.calls.length, 0);
  } finally {
    await act(async () => root.unmount());
  }
});
