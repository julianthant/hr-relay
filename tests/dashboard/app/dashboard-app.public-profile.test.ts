// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, it, vi } from "vitest";
import { DashboardApp } from "../../../src/dashboard/app/dashboard-app.js";
import { createDashboardClient, type DashboardClient } from "../../../src/dashboard/client/index.js";
import { DashboardClientProvider } from "../../../src/dashboard/state/client-context.js";
import { operatorFailureSentence } from "../../../src/models/failures/error-catalog.js";
import { NEUTRAL_PERSON_PREFERENCES } from "../../../src/models/config/person-preferences.js";
import { PublicProfileStateSchema } from "../../../src/models/profiles/public-profile.js";
import { createPersonPreferences } from "../../../src/dashboard/state/person-preferences-model.js";
import { loadLazyPages } from "../../support/helpers/dashboard/lazy-pages.js";
import { MOCK_WORKFLOW_COMPOSITION } from "../../support/helpers/dashboard/mock-world/workflow-composition.js";
import {
  APP_BOOTSTRAP,
  APP_BOOTSTRAP_WITH_INPUT,
  appClient,
  createDashboardAppMount,
} from "../../support/helpers/dashboard/dashboard-app-mount.js";

const { dispose, mountSurface } = createDashboardAppMount();

for (const source of ["show", "poll", "initial", "initial-network"] as const) it(`keeps explicit browser recovery after a closure failure (${source})`, async () => {
  vi.useFakeTimers();
  const previous = window.location.href; window.history.replaceState(null, "", "/");
  const idle = { state: "idle", ceremonyObserved: false, portalAccepted: false, operatorConfirmed: false, exactCredentialRequestObserved: false };
  const draft = { browser: { state: "open" as const, generation: 1 }, state: "onboarding", operationId: "00000000-0000-4000-8000-000000000001",
    profileId: "00000000-0000-4000-8000-000000000002", step: "duo", methods: { key: idle } };
  const calls: string[] = [];
  const client = createDashboardClient({ baseUrl: "http://localhost:3938", fetchImpl: async url => {
    const path = new URL(url).pathname; calls.push(path);
    assert.ok(["/api/v1/profile/state", "/api/v1/profile/onboarding/duo/browser", "/api/v1/profile/onboarding/duo/reopen"].includes(path));
    if (source === "initial-network" && calls.length === 1) throw new TypeError("synthetic initial read unavailable");
    return Response.json(path.endsWith("/reopen") ? { ...draft, browser: { state: "open", generation: 2 } } : source.startsWith("initial") && calls.length > 1 ? { ...draft, browser: { state: "closed", generation: 1 } } : calls.length === 1 && !source.startsWith("initial") ? draft : { state: "refused", code: "BROWSER_CLOSURE_UNPROVED" });
  } });
  const host = document.createElement("div"), root = createRoot(host); document.body.append(host);
  const button = (text: string) => { const result = [...host.querySelectorAll("button")].find(button => button.textContent === text); assert.ok(result); return result; };
  try {
    await act(async () => root.render(createElement(DashboardClientProvider, { client, children: createElement(DashboardApp, {}) })));
    await act(async () => vi.dynamicImportSettled());
    if (source.startsWith("initial")) {
      assert.match(host.textContent ?? "", /Could not start Relay/u);
      if (source === "initial") {
        assert.match(host.querySelector('[data-start-failure-cause]')?.textContent ?? "", /^Could not start Relay: The browser may not have closed\. No file or credential changed\.$/u);
        assert.equal(host.querySelector("[data-start-summary]")?.getAttribute("tabindex"), "0");
        assert.equal(host.querySelector("[data-start-summary]")?.textContent, "Could not start Relay: The browser may not have closed.");
        assert.equal(host.querySelector("[data-start-failure-cause] .sr-only")?.textContent, " No file or credential changed.");
        assert.equal(host.textContent?.split("The browser may not have closed").length, 2);
      }
      assert.equal(host.querySelector("form") === null, true);
      await act(async () => vi.advanceTimersByTimeAsync(1000));
      await act(async () => vi.dynamicImportSettled());
      assert.equal(host.querySelector("form") === null, true);
      assert.equal(button("Reopen").disabled, false);
    } else {
      await act(async () => { if (source === "show") button("Show window").click(); else await vi.advanceTimersByTimeAsync(1000); });
      assert.match(host.textContent ?? "", /Could not reopen setup window/);
      assert.equal(host.querySelector("form") === null, true, "the current draft survives the failed action or read");
      assert.equal(button("Reopen").disabled, false);
      await act(async () => button("Reopen").click());
      assert.ok(calls.includes("/api/v1/profile/onboarding/duo/reopen"));
      assert.match(host.textContent ?? "", /In Duo, open Other options, then Manage devices/);
    }
    assert.doesNotMatch(host.textContent ?? "", /Current profile authority is unavailable/);
  } finally { await act(async () => root.unmount()); vi.useRealTimers(); host.remove(); window.history.replaceState(null, "", previous); }
});

for (const route of ["/", "/?onboarding=login", "/?onboarding=ready", "/?onboardingSetup=duo"]) it(`keeps a signed-out workspace outside selected authority for ${route}`, async () => {
  const previous = window.location.href;
  window.history.replaceState(null, "", route);
  const calls: string[] = [];
  const client = createDashboardClient({ baseUrl: "http://127.0.0.1:5174", fetchImpl: async url => {
    const path = new URL(url).pathname; calls.push(path);
    assert.equal(path, "/api/v1/profile/state", "public setup cannot request selected APIs");
    return Response.json({ state: "signed-out" });
  } });
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(StrictMode, { children: createElement(DashboardClientProvider,
      { client, children: createElement(DashboardApp, {}) }) })));
    assert.match(host.textContent ?? "", /Could not start Relay/u);
    assert.doesNotMatch(host.textContent ?? "", /Demo:|UI mock|Both methods are registered/);
    assert.ok(calls.length > 0);
    assert.ok(calls.every(path => path === "/api/v1/profile/state"));
    assert.equal(host.querySelector("form") === null, true);
  } finally { await act(async () => root.unmount()); host.remove(); window.history.replaceState(null, "", previous); }
});


for (const ready of [false, true]) it(`reopens the server draft stage without ordinary authority (ready=${ready})`, async () => {
  const previous = window.location.href; window.history.replaceState(null, "", "/");
  const method = (complete: boolean) => ({ state: complete ? "complete" : "idle", ceremonyObserved: complete,
    portalAccepted: complete, operatorConfirmed: complete, exactCredentialRequestObserved: false });
  const calls: string[] = [];
  const client = createDashboardClient({ baseUrl: "http://localhost:3938", fetchImpl: async url => {
    const path = new URL(url).pathname; calls.push(path); assert.equal(path, "/api/v1/profile/state");
    return Response.json({ browser: { state: "open" as const, generation: 1 }, state: "onboarding", operationId: "00000000-0000-4000-8000-000000000001",
      profileId: "00000000-0000-4000-8000-000000000002", step: ready ? "ready" : "duo", methods: { key: method(ready) } });
  } });
  const host = document.createElement("div"), root = createRoot(host); document.body.append(host);
  try {
    await act(async () => root.render(createElement(DashboardClientProvider, { client, children: createElement(DashboardApp, {}) })));
    await act(async () => vi.dynamicImportSettled());
    assert.ok(host.querySelector(".hub-onboarding"));
    assert.equal(host.querySelector("form") === null, true);
    assert.ok(calls.length > 0); assert.ok(calls.every(path => path === "/api/v1/profile/state"));
    if (ready) assert.equal(host.querySelector<HTMLButtonElement>("main button:not(ol button)")?.disabled, false);
  } finally { await act(async () => root.unmount()); host.remove(); window.history.replaceState(null, "", previous); }
});

describe("served signed-out appearance", () => {
  afterEach(dispose);
  for (const preview of [false, true]) {
    it(preview ? "honors an explicit preview owner" : "keeps neutral preferences despite origin storage", async () => {
      let reads = 0;
      const client = { ...appClient(), readProfileSession: async () => { reads++; return { state: "signed-out" as const }; } };
      localStorage.setItem("rebuild-demo.theme", "light");
      try {
        await mountSurface(client, createElement(DashboardApp, {
          workflowComposition: MOCK_WORKFLOW_COMPOSITION,
          ...(preview ? { previewPreferences: createPersonPreferences("preview", { ...NEUTRAL_PERSON_PREFERENCES, theme: "light" }) } : {}),
        }));
        assert.equal(reads, 1);
        assert.equal(document.querySelector("[data-app-root]")?.getAttribute("data-demo-theme"), preview ? "light" : NEUTRAL_PERSON_PREFERENCES.theme);
      } finally { localStorage.clear(); }
    });
  }
});

async function assertClosedFromStaleSignup(logoutIncomplete: boolean) {
  window.history.replaceState(null, "", "/?onboarding=signup");
  const client = { ...appClient(), readProfileSession: async () => ({ state: "signed-out" as const, signUpRequired: false,
    ...(logoutIncomplete ? { logoutIncomplete: true as const } : {}) }) };
  await mountSurface(client, createElement(DashboardApp, { workflowComposition: MOCK_WORKFLOW_COMPOSITION }));
  await vi.waitFor(() => {
    assert.ok(document.querySelector("[data-start-failure-cause]"));
    assert.equal(document.querySelector(".hub-onboarding") === null, true);
  }, { timeout: 3000 });
  assert.equal(document.body.textContent?.includes("Restart Relay to finish stopping work."), logoutIncomplete);
  assert.doesNotMatch(document.body.textContent ?? "", /log out did not finish/iu);
  assert.doesNotMatch(document.body.textContent ?? "", /Log in to that profile/u);
  assert.equal(document.querySelector(".switch-row") === null, true);
}

describe("served workspace startup", () => {
  afterEach(dispose);

  it.each([["sample", "/"], ["sample", "/?onboarding=signup"], ["installed", "/"], ["unavailable", "/"]] as const)("settles headerless same-origin startup for %s access at %s", async (access, route) => {
    window.history.replaceState(null, "", route);
    const locks = Object.getOwnPropertyDescriptor(navigator, "locks");
    let reads = 0;
    const environment = Promise.withResolvers<Response>();
    const active = { state: "active", profileId: "00000000-0000-4000-8000-000000000002", duoState: "ready", epoch: 1, account: { } };
    const live = createDashboardClient({ baseUrl: location.origin, fetchImpl: async (url, init) => {
      assert.equal(init?.method ?? "GET", "GET");
      const headers = new Headers(init?.headers);
      assert.ok(headers.has("x-relay-tab"));
      assert.equal(headers.has("x-relay-session"), false);
      if (url.endsWith("/state")) {
        reads++;
        return Response.json(active);
      }
      if (url.endsWith("/bootstrap")) return Response.json(APP_BOOTSTRAP);
      if (url.endsWith("/environment")) return environment.promise;
      throw new Error("unexpected startup request");
    } });
    const client = { ...appClient(), bootstrap: (signal?: AbortSignal) => live.bootstrap(signal), readProfileSession: (signal?: AbortSignal) => live.readProfileSession(signal) };
    try {
      Object.defineProperty(navigator, "locks", { configurable: true, value: { request: (_key: string, run: () => unknown) => run() } });
      await mountSurface(client, createElement(DashboardApp, { workflowComposition: MOCK_WORKFLOW_COMPOSITION }));
      assert.equal(document.querySelector(".dashboard-shell") === null, true);
      await act(async () => environment.resolve(Response.json(access === "sample" ? { kind: "installed", profile: "development", scenario: "everyday" }
        : access === "installed" ? { kind: "installed", profile: "development" } : {}, { status: access === "unavailable" ? 503 : 200 })));
      await vi.waitFor(() => assert.ok(document.querySelector(access === "sample" ? ".dashboard-shell" : "[data-start-failure-cause]")));
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 1100)); });
      assert.equal(reads, 1);
      assert.equal(document.querySelector(".dashboard-shell") !== null, access === "sample");
      assert.equal(document.querySelector(".hub-onboarding") === null, true);
    } finally {
      if (locks) Object.defineProperty(navigator, "locks", locks);
      else Reflect.deleteProperty(navigator, "locks");
    }
  });

  it("keeps a fresh Run draft mounted when an old protected response arrives after reopening", async () => {
    window.history.replaceState(null, "", "/");
    const old = Promise.withResolvers<Response>(), dispatched = Promise.withResolvers<void>(), publicRead = Promise.withResolvers<Response>();
    let defer = false, restarted = false, holdPublic = false, invalidateFresh = false, reopens = 0, reads = 0;
    const active = (epoch: number) => ({ state: "active", profileId: "00000000-0000-4000-8000-000000000002", duoState: "ready", epoch });
    const stale = () => Response.json({ state: "refused", code: "PROFILE_SESSION_STALE" }, { status: 401 });
    const live = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async url => {
      const path = new URL(url).pathname;
      if (path.endsWith("/state")) {
        reads++; if (holdPublic) return publicRead.promise;
        if (restarted && reopens === 0) reopens++;
        return Response.json(active(1 + reopens));
      }
      if (path.endsWith("/bootstrap")) {
        if (defer) { defer = false; dispatched.resolve(); return old.promise; }
        if (restarted && reopens === 0 || invalidateFresh) return stale();
        return Response.json(APP_BOOTSTRAP_WITH_INPUT);
      }
      throw new Error(`unexpected draft-preservation request ${path}`);
    } });
    const client: DashboardClient = { ...appClient(), bootstrap: () => live.bootstrap(), readProfileSession: () => live.readProfileSession(),
      subscribeProfileSessionStale: listener => live.subscribeProfileSessionStale(listener) };
    await mountSurface(client, createElement(DashboardApp, { workflowComposition: MOCK_WORKFLOW_COMPOSITION }));
    await vi.waitFor(() => assert.ok(document.querySelector(".dashboard-shell")));
    await loadLazyPages();
    defer = true; const pending = assert.rejects(client.bootstrap()); await dispatched.promise;
    try {
      restarted = true;
      await act(async () => { await assert.rejects(client.bootstrap()); });
      await vi.waitFor(() => {
        assert.equal(reopens, 1);
        assert.ok(document.querySelector(".dashboard-shell"));
      });
      await act(async () => { document.querySelector<HTMLButtonElement>('[aria-label="Start run"]')?.click(); });
      const dialog = document.querySelector('[role="dialog"]'); assert.ok(dialog);
      const draft = dialog.querySelector<HTMLTextAreaElement | HTMLInputElement>('[aria-label="Input"] textarea, [aria-label="Input"] input:not([type="checkbox"])');
      assert.ok(draft, "the actual Run input must be mounted");
      const setter = Object.getOwnPropertyDescriptor(draft instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, "value")?.set?.bind(draft);
      assert.ok(setter);
      await act(async () => { setter("10873698"); draft.dispatchEvent(new Event("input", { bubbles: true })); });
      assert.equal(draft.value, "10873698"); holdPublic = true;
      await act(async () => { old.resolve(stale()); await pending; });
      assert.equal(draft.isConnected, true, "an old protected response must not unmount the fresh Run draft");
      assert.equal(draft.value, "10873698"); assert.equal(reads, 2);
      invalidateFresh = true;
      await act(async () => { await assert.rejects(client.bootstrap()); });
      assert.equal(reads, 3);
      assert.equal(draft.isConnected, false);
      assert.equal(reopens, 1);
    } finally { old.resolve(stale()); publicRead.resolve(Response.json(active(2))); await pending; }
  });

  it("reconciles an already-open dashboard after a stale cookie and reopens through fresh public authority", async () => {
    window.history.replaceState(null, "", "/");
    let restarted = false, reopens = 0, refusedReads = 0;
    const active = { state: "active" as const, profileId: "00000000-0000-4000-8000-000000000002", duoState: "ready" as const, epoch: 1 };
    const live = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async url => {
      const path = new URL(url).pathname;
      if (path.endsWith("/state")) {
        if (restarted && reopens === 0) reopens++;
        return Response.json({ ...active, epoch: 1 + reopens });
      }
      if (path.endsWith("/bootstrap")) {
        if (restarted && reopens === 0) { refusedReads++; return Response.json({ state: "refused", code: "PROFILE_SESSION_STALE" }, { status: 401 }); }
        return Response.json(APP_BOOTSTRAP);
      }
      throw new Error(`unexpected restart fixture request ${path}`);
    } });
    const client: DashboardClient = { ...appClient(), bootstrap: () => live.bootstrap(), readProfileSession: () => live.readProfileSession(),
      subscribeProfileSessionStale: listener => live.subscribeProfileSessionStale(listener) };
    await mountSurface(client, createElement(DashboardApp, { workflowComposition: MOCK_WORKFLOW_COMPOSITION }));
    await vi.waitFor(() => assert.ok(document.querySelector(".dashboard-shell")));
    restarted = true;
    await act(async () => { await assert.rejects(client.bootstrap()); });
    await vi.waitFor(() => {
      assert.equal(reopens, 1);
      assert.ok(document.querySelector(".dashboard-shell"));
      assert.equal(document.querySelector(".hub-onboarding") === null, true);
    });
    assert.equal(refusedReads, 1);
    assert.deepEqual(await client.readProfileSession(), { ...active, epoch: 2 });
  });

  it.each(["login", "signup", "setup"] as const)("a retired %s URL opens the active workspace", async onboarding => {
    window.history.replaceState(null, "", "/?onboarding=" + onboarding);
    await mountSurface(appClient(), createElement(DashboardApp, { workflowComposition: MOCK_WORKFLOW_COMPOSITION }));
    await vi.waitFor(() => assert.ok(document.querySelector(".dashboard-shell")));
    assert.equal(document.querySelector(".hub-onboarding") === null, true);
    assert.equal(window.location.search, "");
  });

  it.each([
    ["is cancelling", { state: "cancelling" as const, operationId: "00000000-0000-4000-8000-000000000003" }],
    ["was refused while it finishes", { state: "refused" as const, code: "PROFILE_LOGOUT_BLOCKED" as const }],
  ])("keeps checking while a logout %s and keeps the workspace closed once it completes", async (_name, waiting) => {
    window.history.replaceState(null, "", "/");
    let finished = false, reads = 0, logoutWrites = 0;
    const client = { ...appClient(), logOutProfile: async () => {
      logoutWrites++;
      return { state: "signed-out" as const };
    }, readProfileSession: async () => {
      reads++;
      return finished ? { state: "signed-out" as const, signUpRequired: false } : waiting;
    } };
    await mountSurface(client, createElement(DashboardApp, { workflowComposition: MOCK_WORKFLOW_COMPOSITION }));
    await vi.waitFor(() => { assert.equal(reads >= 2, true); }, { timeout: 3000 });
    const notice = document.querySelector("[data-start-failure-cause], .form-error");
    const prefix = notice?.matches(".form-error") ? "" : "Could not start Relay: ";
    assert.equal(notice?.textContent, prefix + operatorFailureSentence("PROFILE_LOGOUT_BLOCKED"));
    finished = true;
    await vi.waitFor(() => { assert.ok(document.querySelector("[data-start-failure-cause]")?.textContent?.includes("reload")); }, { timeout: 3000 });
    assert.ok(document.querySelector("[data-start-failure-cause]"));
    assert.equal(logoutWrites, 0);
    assert.equal(document.querySelector(".hub-onboarding") === null, true);
  });

  it.each([false])("keeps the workspace closed from a stale signup URL and shows served unfinished logout=%s", async logoutIncomplete => {
    await assertClosedFromStaleSignup(logoutIncomplete);
  });

  it("tells the operator to restart Relay from a stale signup URL when stopping work did not finish", async () => {
    await assertClosedFromStaleSignup(true);
  });

  it.each(["/", "/?onboarding=login", "/?onboarding=signup", "/?onboarding=setup"])("opens a blank active workspace at %s before Duo enrollment", async route => {
    window.history.replaceState(null, "", route);
    const client = { ...appClient(), readProfileSession: async () => ({ state: "active" as const, duoState: "not-set-up" as const, epoch: 1, profileId: "00000000-0000-4000-8000-000000000002" }) };
    await mountSurface(client, createElement(DashboardApp, { workflowComposition: MOCK_WORKFLOW_COMPOSITION }));
    await vi.waitFor(() => assert.ok(document.querySelector(".dashboard-shell")), { timeout: 3000 });
    assert.equal(document.querySelector(".hub-onboarding") === null, true);
  });

  it.each(["/", "/?onboarding=login", "/?onboarding=signup", "/?onboarding=setup"].flatMap(route =>
    [390, 1440].map(width => ({ route, width }))))("opens a blank active workspace at $route before Duo enrollment at $width px", async ({ route, width }) => {
    window.history.replaceState(null, "", route);
    vi.stubGlobal("matchMedia", (media: string) => ({
      media, matches: media === "(max-width: 1199px)" && width < 1200, addEventListener() {}, removeEventListener() {},
    }));
    try {
      const client = { ...appClient(), readProfileSession: async () => ({ state: "active" as const, duoState: "not-set-up" as const, epoch: 1, profileId: "00000000-0000-4000-8000-000000000002" }) };
      await mountSurface(client, createElement(DashboardApp, { workflowComposition: MOCK_WORKFLOW_COMPOSITION }));
      await vi.waitFor(() => assert.ok(document.querySelector(".dashboard-shell .workspace-rail")), { timeout: 3000 });
      assert.equal(document.querySelector(".workspace-rail")?.hasAttribute("data-collapsed"), width < 1200);
      assert.equal(document.querySelector(".hub-onboarding") === null, true);
    } finally { vi.unstubAllGlobals(); }
  });

  it("opens the dashboard from a fresh read after cancelling interrupted setup", async () => {
    const method = { state: "idle", ceremonyObserved: false, portalAccepted: false, operatorConfirmed: false, exactCredentialRequestObserved: false };
    const draft = { browser: { state: "open", generation: 1 }, state: "onboarding", operationId: "00000000-0000-4000-8000-000000000001",
      profileId: "00000000-0000-4000-8000-000000000002", step: "duo", methods: { key: method } };
    let cancellations = 0, reads = 0;
    const profile = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => {
      if (url.endsWith("/onboarding/cancel")) {
        assert.equal(init?.body, JSON.stringify({ operationId: draft.operationId }));
        cancellations++;
        return Response.json({ state: "signed-out", signUpRequired: true });
      }
      assert.equal(new URL(url).pathname, "/api/v1/profile/state");
      if (!cancellations) return Response.json(draft);
      reads++;
      assert.equal(new Headers(init?.headers).has("x-relay-session"), false);
      return Response.json({ state: "active", profileId: draft.profileId, epoch: 2, duoState: "not-set-up" },
        { headers: { "x-relay-session": "fresh" } });
    } });
    const client: DashboardClient = { ...appClient(), readProfileSession: signal => profile.readProfileSession(signal),
      cancelProfileOnboarding: request => profile.cancelProfileOnboarding(request) };
    await mountSurface(client, createElement(DashboardApp, { workflowComposition: MOCK_WORKFLOW_COMPOSITION }));
    for (const selector of ["footer button", '[role="dialog"] button']) {
      const cancel = [...document.querySelectorAll<HTMLButtonElement>(selector)].find(button => button.textContent === "Cancel setup");
      assert.ok(cancel);
      await act(async () => cancel.click());
    }
    assert.equal(cancellations, 1);
    assert.equal(reads, 1);
    await vi.waitFor(() => assert.ok(document.querySelector(".dashboard-shell")), { timeout: 3000 });
  });

  it("shows recovery when legacy publication cannot start the dashboard", async () => {
    const method = { state: "complete" as const, ceremonyObserved: true, portalAccepted: true, operatorConfirmed: false, exactCredentialRequestObserved: false };
    const ready = { browser: { state: "open" as const, generation: 1 }, state: "onboarding" as const, operationId: "00000000-0000-4000-8000-000000000001", profileId: "00000000-0000-4000-8000-000000000002", step: "ready" as const, methods: { key: method } };
    let finished = false;
    const client = { ...appClient(), readProfileSession: async () => finished ? { state: "signed-out" as const, signUpRequired: false } : ready,
      completeProfileOnboarding: async () => { finished = true; return PublicProfileStateSchema.parse({ state: "error", code: "INTERNAL_FAILURE" }); } };
    await mountSurface(client, createElement(DashboardApp, { workflowComposition: MOCK_WORKFLOW_COMPOSITION }));
    await act(async () => { [...document.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Go to dashboard")?.click(); });
    assert.equal(finished, true);
    await vi.waitFor(() => { assert.ok(document.querySelector("[data-start-failure-cause]"));
    assert.equal(document.querySelector(".hub-onboarding") === null, true); }, { timeout: 3000 });
  });
});
