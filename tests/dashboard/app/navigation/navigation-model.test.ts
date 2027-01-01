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
import { settingsStoryServer } from "../../../support/fixtures/dashboard/settings-story-fixtures.js";
import { active, dashboardServer, start } from "../startup/startup-harness.js";
import { appClient, createDashboardAppMount } from "../../../support/helpers/dashboard/dashboard-app-mount.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

async function traverse(direction: "back" | "forward"): Promise<void> {
  await act(async () => {
    const popped = new Promise<void>(resolve => window.addEventListener("popstate", () => resolve(), { once: true }));
    window.history[direction]();
    await popped;
  });
}

it("replaces retired setup coordinates during Back and preserves Forward", async () => {
  const { dispose, mountSurface } = createDashboardAppMount();
  const legacy = "/?onboarding=ready&onboardingSetup=duo&day=2026-08-27";
  window.history.replaceState({ hrDashboardRouteCursor: 0 }, "", "/");
  window.history.pushState({ hrDashboardRouteCursor: 1 }, "", legacy);
  window.history.pushState({ hrDashboardRouteCursor: 2 }, "", "/?day=2026-08-28");
  const length = window.history.length;
  try {
    await mountSurface(appClient(), createElement(DashboardApp, { workflowComposition: MOCK_WORKFLOW_COMPOSITION }));
    await vi.waitFor(() => assert.ok(document.querySelector(".dashboard-shell")));
    assert.equal(window.location.search, "?day=2026-08-28");
    await traverse("back");
    assert.equal(window.location.search, "?day=2026-08-27");
    assert.equal(window.history.length, length);
    await traverse("back");
    assert.equal(window.location.search, "");
    await traverse("forward");
    assert.equal(window.location.search, "?day=2026-08-27");
    await traverse("forward");
    assert.equal(window.location.search, "?day=2026-08-28");
  } finally {
    await dispose();
  }
});

async function backDuringDuo(launch: boolean) {
  const profileId = "00000000-0000-4000-8000-000000000001";
  const session = PublicProfileStateSchema.parse({ state: "active", profileId, epoch: 1, duoState: "ready",
    account: { name: "Jordan Lee", initials: "JL", timekeeper: "Jordan Lee", timekeeperInitials: "JL" } });
  const setup: DuoReenrolState = { state: "duo-reenrol", profileId, operationId: "00000000-0000-4000-8000-000000000002",
    step: "duo", browser: { state: "open", generation: 1 }, methods: { key: { state: "idle",
      ceremonyObserved: false, portalAccepted: false, operatorConfirmed: false, exactCredentialRequestObserved: false } } };
  const { app } = createFixtureBff();
  const begin = vi.fn(async () => setup);
  const client: DashboardClient = {
    ...createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => app.request(url, init) }),
    readProfileSession: async () => session,
    readProfileDuoKeys: async () => ({ revision: 1, keys: [] }),
    beginProfileDuoReenrol: begin,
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
  const accountUrl = launch ? "/?start=1&settings=account&settingsFrom=run" : "/?settings=account";
  const accountEntry = { hrDashboardRouteCursor: 1, marker: "account" };
  window.history.replaceState({ hrDashboardRouteCursor: 0 }, "", launch ? "/?start=1" : "/");
  window.history.pushState(accountEntry, "", accountUrl);
  const length = window.history.length;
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
    const workspace = host.querySelector(".dashboard-shell");
    const mountedEntry: unknown = window.history.state;
    assert.deepEqual(mountedEntry, { hrDashboardRouteCursor: 1, hrDashboardLaunchOwner: `${profileId}:1` });
    await act(async () => openSetup.click());
    assert.equal(host.querySelector("h1")?.textContent, "Set up Duo again");
    assert.ok(settings() === null, "Duo setup unmounts Settings");

    const ceremony = host.querySelector(".hub-duo-setup");
    await traverse("back");
    if (launch) {
      await vi.waitFor(() => assert.equal(window.location.pathname + window.location.search, accountUrl));
      const [error] = errors;
      if (error !== undefined) throw error;
      assert.deepEqual(window.history.state, mountedEntry);
      assert.equal(window.history.length, length);
      assert.ok(workspace);
      assert.equal(host.querySelector(".dashboard-shell") === workspace, true);
      assert.ok(ceremony);
      assert.equal(host.querySelector(".hub-duo-setup") === ceremony, true);
      assert.equal(begin.mock.calls.length, 1);
      return;
    }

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
}

it("accepts browser Back from Settings while Duo setup is open", () => backDuringDuo(false));
it("keeps the launch Account history entry on Back during Duo setup", () => backDuringDuo(true));

function accountButton(label: string) {
  const control = [...document.querySelectorAll("button")].find(node => (node.getAttribute("aria-label") ?? node.textContent) === label);
  assert.ok(control, label);
  return control;
}

async function editUsername() {
  await act(async () => accountButton("Edit UCSD username").click());
  const input = document.querySelector<HTMLInputElement>('[role="dialog"] input[name="ucpathUserId"]');
  assert.ok(input);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "synthetic-draft");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return input;
}

async function editAndRejectUsername(late: boolean, setupLabel: string, commands: readonly unknown[]) {
  if (late) await act(async () => accountButton(setupLabel).click());
  const input = await editUsername();
  await act(async () => accountButton("Save").click());
  await vi.waitFor(() => assert.equal(commands.length, 1));
  await vi.waitFor(() => {
    assert.match(document.body.textContent ?? "", /Credentials weren't saved\. Your draft is kept\./u);
    assert.equal(accountButton("Edit UCSD username").disabled, false);
  });
  if (!late) await act(async () => accountButton(setupLabel).click());
  return input;
}

it.each([
  { first: true, late: true, discard: false }, { first: true, late: true, discard: true },
  { first: false, late: false, discard: false }, { first: false, late: false, discard: true },
  { first: false, late: true, discard: false }, { first: false, late: true, discard: true },
])("guards a Duo takeover with a UCSD draft (first=$first, late=$late, discard=$discard)", async ({ first, late, discard }) => {
  const story = settingsStoryServer({ save: "rejected" });
  const fresh = Promise.withResolvers<void>();
  const begin = Promise.withResolvers<Response>();
  const setupLabel = first ? "Set up Duo" : "Set up again";
  const setup = { state: "duo-reenrol", profileId: active.profileId, operationId: "00000000-0000-4000-8000-000000000003",
    step: "duo", browser: { state: "open", generation: 1 }, methods: { key: { state: "idle",
      ceremonyObserved: false, portalAccepted: false, operatorConfirmed: false, exactCredentialRequestObserved: false } } };
  const prefix = "/api/v1/profile/duo/reenrol/";
  let reads = 0;
  let holdRead = false;
  const fallback = dashboardServer();
  const app = await start({
    "/api/v1/profile/state": () => Response.json({ ...active, duoState: first ? "not-set-up" : "ready" }),
    "/api/v1/profile/account/duo-keys": () => Response.json({ profileId: active.profileId, epoch: active.epoch,
      snapshot: { revision: 1, keys: first ? [] : [{ id: "a".repeat(64), shortId: "aB12cd34", name: "Test key", addedAt: "2026-11-10T16:30:00.000Z" }] } }),
    "/api/v1/settings/editable": async () => {
      reads++;
      if (holdRead) await fresh.promise;
      return story.fetchImpl("http://fixture.test/api/v1/settings/editable");
    },
    [prefix + "begin"]: () => begin.promise,
    [prefix + "read"]: () => Response.json(setup),
  }, (url, init) => new URL(url).pathname === "/api/v1/commands" ? story.fetchImpl(url, init) : fallback(url, init), "/?settings=account");
  try {
    await loadLazyPages();
    await vi.waitFor(() => assert.equal(accountButton(setupLabel).disabled, false));
    const before = reads;
    let input: HTMLInputElement;
    if (first) {
      holdRead = true;
      await act(async () => accountButton(setupLabel).click());
      await vi.waitFor(() => assert.ok(reads > before));
      assert.equal(app.paths.includes(prefix + "begin"), false);
      input = await editUsername();
      await act(async () => fresh.resolve());
    } else {
      input = await editAndRejectUsername(late, setupLabel, story.commands);
    }
    const begins = () => app.paths.filter(path => path === prefix + "begin").length;
    if (late) {
      await vi.waitFor(() => assert.equal(begins(), 1));
      await act(async () => begin.resolve(Response.json(setup)));
    } else {
      assert.equal(begins(), 0);
    }
    assert.equal(app.host.querySelector(".hub-duo-setup") === null, true);
    assert.match(document.body.textContent ?? "", /Discard changes\?/u);
    assert.match(document.body.textContent ?? "", /1 unsaved change will be lost/u);
    await act(async () => accountButton(discard ? "Discard changes" : "Keep editing").click());
    if (!late && discard) {
      await vi.waitFor(() => assert.equal(begins(), 1));
      await act(async () => begin.resolve(Response.json(setup)));
    }
    if (discard) {
      assert.ok(app.host.querySelector(".hub-duo-setup"));
    } else {
      assert.equal(app.host.querySelector(".hub-duo-setup") === null, true);
      assert.ok(app.host.querySelector(".settings-takeover"));
      if (!first) await act(async () => accountButton("Edit UCSD username").click());
      assert.equal(document.querySelector<HTMLInputElement>('[role="dialog"] input[name="ucpathUserId"]')?.value, "synthetic-draft");
      if (first) assert.ok(input.isConnected);
    }
    assert.equal(story.commands.length, first ? 0 : 1);
    assert.deepEqual(app.paths.filter(path => path.startsWith(prefix) && (!discard || path !== prefix + "read")), late || discard ? [prefix + "begin"] : []);
  } finally {
    fresh.resolve();
    begin.resolve(Response.json(setup));
    await app.stop();
  }
});

it("restores Settings before running its exit guard on a dirty popstate", async () => {
  const accept = vi.fn<NativeRouteHistory["accept"]>();
  const restore = vi.fn<NativeRouteHistory["restore"]>();
  const replay = vi.fn<NativeRouteHistory["replay"]>();
  const nativeHistory: NativeRouteHistory = { accept, restore, replay, showWorkflow: vi.fn() };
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

it("refreshes an unopened replacement draft once when setup returns after a hidden tab or invalid link", async () => {
  const prefix = "/api/v1/profile/duo/reenrol/";
  const draft = { state: "duo-reenrol", profileId: active.profileId, operationId: "00000000-0000-4000-8000-000000000003",
    step: "duo", browser: { state: "closed", generation: 0 }, methods: { key: { state: "idle",
      ceremonyObserved: false, portalAccepted: false, operatorConfirmed: false, exactCredentialRequestObserved: false } } };
  const story = settingsStoryServer({ save: "rejected" });
  const late = Promise.withResolvers<Response>();
  const fresh = Promise.withResolvers<Response>();
  const app = await start({
    "/api/v1/profile/state": () => Response.json(active),
    "/api/v1/profile/account/duo-keys": () => Response.json({ profileId: active.profileId, epoch: active.epoch,
      snapshot: { revision: 1, keys: [{ id: "a".repeat(64), shortId: "aB12cd34", name: "Test key", addedAt: "2026-11-10T16:30:00.000Z" }] } }),
    "/api/v1/settings/editable": () => story.fetchImpl("http://fixture.test/api/v1/settings/editable"),
    [prefix + "begin"]: () => Response.json(draft),
    [prefix + "read"]: () => [late.promise, fresh.promise][reads() - 1] ?? Response.json(draft),
  }, dashboardServer(), "/?settings=account");
  const reads = () => app.paths.filter(path => path === prefix + "read").length;
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const show = (state: DocumentVisibilityState) => act(async () => {
    visibility.mockReturnValue(state);
    document.dispatchEvent(new Event("visibilitychange"));
  });
  const tick = () => act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  try {
    await loadLazyPages();
    await vi.waitFor(() => assert.equal(accountButton("Set up again").disabled, false));
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    await act(async () => accountButton("Set up again").click());
    assert.ok(app.host.querySelector(".hub-duo-setup"));
    await tick();
    assert.equal(reads(), 1);
    await show("hidden");
    await tick();
    await show("visible");
    await tick();
    assert.equal(reads(), 1);
    await act(async () => late.resolve(Response.json({ ...draft, browser: { state: "open", generation: 1 } })));
    assert.equal(reads(), 2);
    assert.ok(accountButton("Reopen"));
    await act(async () => fresh.resolve(Response.json(draft)));
    await show("hidden");
    await tick();
    assert.equal(reads(), 2);
    await show("visible");
    await show("visible");
    assert.equal(reads(), 3);
    const entry: unknown = window.history.state;
    await act(async () => {
      const invalid = { hrDashboardRouteCursor: 1 };
      window.history.pushState(invalid, "", "/?settings=account&view=unreadable");
      window.dispatchEvent(new PopStateEvent("popstate", { state: invalid }));
    });
    assert.match(app.host.textContent ?? "", /Invalid navigation link/u);
    await tick();
    assert.equal(reads(), 3);
    await act(async () => {
      window.history.replaceState(entry, "", "/?settings=account");
      window.dispatchEvent(new PopStateEvent("popstate", { state: entry }));
    });
    assert.ok(app.host.querySelector(".hub-duo-setup"));
    assert.equal(reads(), 4);
    await tick();
    assert.equal(reads(), 5);
  } finally {
    visibility.mockRestore();
    await app.stop();
    vi.useRealTimers();
  }
});
