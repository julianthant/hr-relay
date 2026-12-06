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
import { profileActivationResponse } from "../../support/helpers/dashboard/shared-profile-cookie-tabs.js";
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
    if (source.startsWith("initial")) {
      assert.equal(host.querySelector("h1")?.textContent, "Log in to Relay");
      if (source === "initial") assert.match(host.querySelector('[role="alert"]')?.textContent ?? "", /The browser may not have closed\. No file or credential was changed\./);
      assert.equal(host.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled, true);
      await act(async () => vi.advanceTimersByTimeAsync(1000));
      assert.equal(host.querySelector("form") === null, true);
      assert.equal(button("Reopen").disabled, false);
    } else {
      await act(async () => { if (source === "show") button("Show window").click(); else await vi.advanceTimersByTimeAsync(1000); });
      assert.match(host.textContent ?? "", /Could not reopen setup window/);
      assert.equal(host.querySelector("form") === null, true, "the current draft survives the failed action or read");
      assert.equal(button("Reopen").disabled, false);
      await act(async () => button("Reopen").click());
      assert.ok(calls.includes("/api/v1/profile/onboarding/duo/reopen"));
      assert.match(host.textContent ?? "", /Setup window is open/);
    }
    assert.doesNotMatch(host.textContent ?? "", /Current profile authority is unavailable/);
  } finally { await act(async () => root.unmount()); vi.useRealTimers(); host.remove(); window.history.replaceState(null, "", previous); }
});

for (const route of ["/", "/?onboarding=ready", "/?onboardingSetup=duo"]) it(`keeps the served public login outside selected authority for ${route}`, async () => {
  const previous = window.location.href;
  window.history.replaceState(null, "", route);
  const calls: string[] = [];
  const client = createDashboardClient({ baseUrl: "http://127.0.0.1:5174", fetchImpl: async url => {
    const path = new URL(url).pathname; calls.push(path);
    assert.equal(path, "/api/v1/profile/state", "public login cannot request selected APIs");
    return Response.json({ state: "signed-out" });
  } });
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(StrictMode, { children: createElement(DashboardClientProvider,
      { client, children: createElement(DashboardApp, {}) }) })));
    assert.match(host.textContent ?? "", /Log in to Relay/);
    assert.doesNotMatch(host.textContent ?? "", /Demo:|UI mock|Both methods are registered/);
    assert.ok(calls.length > 0);
    assert.ok(calls.every(path => path === "/api/v1/profile/state"));
    assert.equal(host.querySelector('.hub-onboarding') !== null, true);
  } finally { await act(async () => root.unmount()); host.remove(); window.history.replaceState(null, "", previous); }
});


for (const ready of [false, true]) it(`resumes the server draft stage without ordinary authority (ready=${ready})`, async () => {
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
    assert.equal(host.querySelector('.hub-onboarding') !== null, true);
    assert.equal(host.querySelector('form') === null, true);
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

describe("served sign-up Finish", () => {
  afterEach(dispose);

  it("keeps a fresh Run draft mounted when an old protected response arrives after resume", async () => {
    window.history.replaceState(null, "", "/");
    const old = Promise.withResolvers<Response>(), dispatched = Promise.withResolvers<void>(), publicRead = Promise.withResolvers<Response>();
    let defer = false, restarted = false, holdPublic = false, invalidateFresh = false, resumes = 0, reads = 0;
    const active = (epoch: number) => ({ state: "active", profileId: "00000000-0000-4000-8000-000000000002", duoState: "ready", epoch });
    const stale = () => Response.json({ state: "refused", code: "PROFILE_SESSION_STALE" }, { status: 401 });
    const live = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async url => {
      const path = new URL(url).pathname;
      if (path.endsWith("/state")) {
        reads++; if (holdPublic) return publicRead.promise;
        return Response.json(restarted && resumes === 0 ? { state: "signed-out", resumable: true } : active(1 + resumes));
      }
      if (path.endsWith("/resume")) { resumes++; return profileActivationResponse(active(1 + resumes)); }
      if (path.endsWith("/bootstrap")) {
        if (defer) { defer = false; dispatched.resolve(); return old.promise; }
        if (restarted && resumes === 0 || invalidateFresh) return stale();
        return Response.json(APP_BOOTSTRAP_WITH_INPUT);
      }
      throw new Error(`unexpected draft-preservation request ${path}`);
    } });
    const client: DashboardClient = { ...appClient(), bootstrap: () => live.bootstrap(), readProfileSession: () => live.readProfileSession(),
      resumeProfile: () => live.resumeProfile(), subscribeProfileSessionStale: listener => live.subscribeProfileSessionStale(listener) };
    await mountSurface(client, createElement(DashboardApp, { workflowComposition: MOCK_WORKFLOW_COMPOSITION }));
    await vi.waitFor(() => assert.ok(document.querySelector(".dashboard-shell")));
    await loadLazyPages();
    defer = true; const pending = assert.rejects(client.bootstrap()); await dispatched.promise;
    try {
      restarted = true;
      await act(async () => { await assert.rejects(client.bootstrap()); });
      await vi.waitFor(() => { assert.equal(resumes, 1); assert.ok(document.querySelector(".dashboard-shell")); });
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
      assert.equal(reads, 3); assert.equal(draft.isConnected, false); assert.equal(resumes, 1);
    } finally { old.resolve(stale()); publicRead.resolve(Response.json(active(2))); await pending; }
  });

  it("reconciles an already-open dashboard after a stale cookie and resumes through fresh public authority", async () => {
    window.history.replaceState(null, "", "/");
    let restarted = false, resumes = 0, refusedReads = 0;
    const active = { state: "active" as const, profileId: "00000000-0000-4000-8000-000000000002", duoState: "ready" as const, epoch: 1 };
    const live = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async url => {
      const path = new URL(url).pathname;
      if (path.endsWith("/state")) return Response.json(restarted && resumes === 0 ? { state: "signed-out", resumable: true } : { ...active, epoch: 1 + resumes });
      if (path.endsWith("/resume")) { resumes++; return profileActivationResponse({ ...active, epoch: 1 + resumes }); }
      if (path.endsWith("/bootstrap")) {
        if (restarted && resumes === 0) { refusedReads++; return Response.json({ state: "refused", code: "PROFILE_SESSION_STALE" }, { status: 401 }); }
        return Response.json(APP_BOOTSTRAP);
      }
      throw new Error(`unexpected restart fixture request ${path}`);
    } });
    const client: DashboardClient = { ...appClient(), bootstrap: () => live.bootstrap(), readProfileSession: () => live.readProfileSession(),
      resumeProfile: () => live.resumeProfile(), subscribeProfileSessionStale: listener => live.subscribeProfileSessionStale(listener) };
    await mountSurface(client, createElement(DashboardApp, { workflowComposition: MOCK_WORKFLOW_COMPOSITION }));
    await vi.waitFor(() => assert.ok(document.querySelector(".dashboard-shell")));
    restarted = true;
    await act(async () => { await assert.rejects(client.bootstrap()); });
    await vi.waitFor(() => {
      assert.equal(resumes, 1); assert.ok(document.querySelector(".dashboard-shell"));
      assert.equal(document.querySelector(".hub-onboarding") === null, true);
    });
    assert.equal(refusedReads, 1);
    assert.deepEqual(await client.readProfileSession(), { ...active, epoch: 2 });
  });

  it("resumes the profile still signed in and shows the normal login form if that is refused", async () => {
    window.history.replaceState(null, "", "/?onboarding=signup");
    let resumed = 0;
    const client = { ...appClient(), readProfileSession: async () => ({ state: "signed-out" as const, signUpRequired: false, resumable: true as const }),
      resumeProfile: async () => { resumed++; return { state: "refused" as const, code: "PROFILE_TRANSITION_BLOCKED" as const }; } };
    await mountSurface(client, createElement(DashboardApp, { workflowComposition: MOCK_WORKFLOW_COMPOSITION }));
    await vi.waitFor(() => { assert.equal(resumed, 1); assert.equal(document.querySelector("h1")?.textContent, "Log in to Relay"); }, { timeout: 3000 });
    await act(async () => { [...document.querySelectorAll("a")].find(link => link.textContent === "Sign up")?.click(); });
    await vi.waitFor(() => { assert.equal(document.querySelector("h1")?.textContent, "Create your profile"); }, { timeout: 3000 });
    await act(async () => { [...document.querySelectorAll("a")].find(link => link.textContent === "Log in")?.click(); });
    await vi.waitFor(() => { assert.equal(document.querySelector("h1")?.textContent, "Log in to Relay"); }, { timeout: 3000 });
    assert.equal(resumed, 1);
  });

  it.each(["login", "signup"] as const)("a successful automatic resume from the %s URL opens the dashboard shell", async onboarding => {
    window.history.replaceState(null, "", `/?onboarding=${onboarding}`);
    const active = { state: "active" as const, profileId: "00000000-0000-4000-8000-000000000002", duoState: "ready" as const, epoch: 7 };
    let resumed = 0;
    const client = { ...appClient(),
      readProfileSession: async () => resumed > 0 ? active : { state: "signed-out" as const, signUpRequired: false, resumable: true as const },
      resumeProfile: async () => { resumed++; return active; } };
    await mountSurface(client, createElement(DashboardApp, { workflowComposition: MOCK_WORKFLOW_COMPOSITION }));
    await vi.waitFor(() => {
      assert.equal(resumed, 1);
      assert.equal(new URLSearchParams(window.location.search).has("onboarding"), false);
      assert.equal(["Log in to Relay", "Create your profile"].includes(document.querySelector("h1")?.textContent ?? ""), false);
    }, { timeout: 3000 });
  });

  it("a tab whose resume lost the race adopts the winner's session once it is in place", async () => {
    window.history.replaceState(null, "", "/");
    const active = { state: "active" as const, profileId: "00000000-0000-4000-8000-000000000002", duoState: "ready" as const, epoch: 7 };
    let cookie = false, resumed = 0, readsBeforeWinner = 0;
    let release!: () => void;
    const winner = new Promise<void>(resolve => { release = resolve; }).then(() => { cookie = true; });
    const client = { ...appClient(),
      readProfileSession: async () => { if (cookie) return active; readsBeforeWinner++; return { state: "signed-out" as const, signUpRequired: false, resumable: true as const }; },
      resumeProfile: async () => { resumed++; return { state: "refused" as const, code: "PROFILE_TRANSITION_BLOCKED" as const }; } };
    await mountSurface(client, createElement(DashboardApp, { workflowComposition: MOCK_WORKFLOW_COMPOSITION }));
    await vi.waitFor(() => { assert.equal(resumed, 1); assert.equal(readsBeforeWinner >= 2, true); }, { timeout: 3000 });
    assert.equal(document.querySelector("h1")?.textContent, "Log in to Relay");
    release(); await winner;
    await vi.waitFor(() => { assert.notEqual(document.querySelector("h1")?.textContent, "Log in to Relay"); }, { timeout: 3000 });
    assert.equal(resumed, 1);
  });

  it("keeps the login form when resume is genuinely refused and no session appears", async () => {
    window.history.replaceState(null, "", "/");
    let resumed = 0, reads = 0;
    const client = { ...appClient(),
      readProfileSession: async () => { reads++; return { state: "signed-out" as const, signUpRequired: false, resumable: true as const }; },
      resumeProfile: async () => { resumed++; return { state: "refused" as const, code: "PROFILE_AUTHORITY_UNAVAILABLE" as const }; } };
    await mountSurface(client, createElement(DashboardApp, { workflowComposition: MOCK_WORKFLOW_COMPOSITION }));
    await vi.waitFor(() => { assert.equal(resumed, 1); assert.equal(reads >= 3, true); }, { timeout: 3500 });
    assert.equal(document.querySelector("h1")?.textContent, "Log in to Relay");
    assert.equal(resumed, 1);
  });

  it.each([
    ["is cancelling", { state: "cancelling" as const, operationId: "00000000-0000-4000-8000-000000000003" }],
    ["was refused while it finishes", { state: "refused" as const, code: "PROFILE_LOGOUT_BLOCKED" as const }],
  ])("keeps checking while a logout %s and shows the login form once it completes", async (_name, waiting) => {
    window.history.replaceState(null, "", "/");
    let finished = false, reads = 0;
    const client = { ...appClient(), readProfileSession: async () => { reads++; return finished ? { state: "signed-out" as const, signUpRequired: false } : waiting; } };
    await mountSurface(client, createElement(DashboardApp, { workflowComposition: MOCK_WORKFLOW_COMPOSITION }));
    await vi.waitFor(() => { assert.equal(reads >= 2, true); }, { timeout: 3000 });
    assert.equal(document.querySelector(".form-error")?.textContent, operatorFailureSentence("PROFILE_LOGOUT_BLOCKED"));
    finished = true;
    await vi.waitFor(() => { assert.equal(document.querySelector(".form-error")?.textContent, ""); }, { timeout: 3000 });
    assert.equal(document.querySelector("h1")?.textContent, "Log in to Relay");
  });

  it.each([
    ["cancelling", { state: "cancelling" as const, operationId: "00000000-0000-4000-8000-000000000003" }, true],
    ["refused as blocked", { state: "refused" as const, code: "PROFILE_LOGOUT_BLOCKED" as const }, true],
    ["an ordinary refusal", { state: "refused" as const, code: "PROFILE_SIGN_IN_REFUSED" as const }, false],
  ])("a login submitted during a logout answers %s", async (_name, answer, clears) => {
    window.history.replaceState(null, "", "/");
    let finished = false, reads = 0, signIns = 0;
    const client = { ...appClient(), readProfileSession: async () => { reads++; return finished || !clears ? { state: "signed-out" as const, signUpRequired: false } : answer; },
      signInProfile: async () => { signIns++; return answer; } };
    await mountSurface(client, createElement(DashboardApp, { workflowComposition: MOCK_WORKFLOW_COMPOSITION }));
    await vi.waitFor(() => { assert.equal(document.querySelector("h1")?.textContent, "Log in to Relay"); }, { timeout: 3000 });
    for (const [name, value] of [["email", "fixture@ucsd.edu"], ["password", "disposable-fixture-password"]] as const) {
      await act(async () => { const field = document.querySelector<HTMLInputElement>(`input[name="${name}"]`)!;
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
        field.dispatchEvent(new Event("input", { bubbles: true })); });
    }
    await act(async () => { document.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    assert.equal(signIns, 1);
    const readsAfterSubmit = reads;
    await vi.waitFor(() => { assert.equal(reads >= readsAfterSubmit + 2, true); }, { timeout: 3500 });
    assert.notEqual(document.querySelector(".form-error")?.textContent, "");
    finished = true;
    if (clears) await vi.waitFor(() => { assert.equal(document.querySelector(".form-error")?.textContent, ""); }, { timeout: 3000 });
    else {
      const settled = reads;
      await vi.waitFor(() => { assert.equal(reads >= settled + 1, true); }, { timeout: 3000 });
      assert.equal(document.querySelector(".form-error")?.textContent, "Wrong email or password");
    }
  });

  it("opens the sign-up form from the Sign up link after a refused login", async () => {
    window.history.replaceState(null, "", "/");
    const client = { ...appClient(), readProfileSession: async () => ({ state: "refused" as const, code: "PROFILE_SIGN_IN_REFUSED" as const }) };
    await mountSurface(client, createElement(DashboardApp, { workflowComposition: MOCK_WORKFLOW_COMPOSITION }));
    await vi.waitFor(() => { assert.equal(document.querySelector("h1")?.textContent, "Log in to Relay"); }, { timeout: 3000 });
    await act(async () => { [...document.querySelectorAll("a")].find(link => link.textContent === "Sign up")?.click(); });
    await vi.waitFor(() => { assert.equal(document.querySelector("h1")?.textContent, "Create your profile"); }, { timeout: 3000 });
    await act(async () => { [...document.querySelectorAll("a")].find(link => link.textContent === "Log in")?.click(); });
    await vi.waitFor(() => { assert.equal(document.querySelector("h1")?.textContent, "Log in to Relay"); }, { timeout: 3000 });
  });

  it.each([false, true])("opens login from a stale signup URL and shows served unfinished logout=%s", async logoutIncomplete => {
    window.history.replaceState(null, "", "/?onboarding=signup");
    const client = { ...appClient(), readProfileSession: async () => ({ state: "signed-out" as const, signUpRequired: false,
      ...(logoutIncomplete ? { logoutIncomplete: true as const } : {}) }) };
    await mountSurface(client, createElement(DashboardApp, { workflowComposition: MOCK_WORKFLOW_COMPOSITION }));
    await vi.waitFor(() => { assert.equal(document.querySelector("h1")?.textContent, "Log in to Relay"); }, { timeout: 3000 });
    assert.equal(document.body.textContent?.includes(operatorFailureSentence("PROFILE_LOGOUT_INCOMPLETE")), logoutIncomplete);
    await act(async () => { [...document.querySelectorAll("a")].find(link => link.textContent === "Sign up")?.click(); });
    await vi.waitFor(() => { assert.equal(document.querySelector("h1")?.textContent, "Create your profile"); }, { timeout: 3000 });
  });

  it("opens sign-up on a computer with no profiles", async () => {
    window.history.replaceState(null, "", "/");
    const client = { ...appClient(), readProfileSession: async () => ({ state: "signed-out" as const, signUpRequired: true }) };
    await mountSurface(client, createElement(DashboardApp, { workflowComposition: MOCK_WORKFLOW_COMPOSITION }));
    await vi.waitFor(() => { assert.equal(document.querySelector("h1")?.textContent, "Create your profile"); }, { timeout: 3000 });
  });

  it("moves to login when the published sign-up cannot start the dashboard", async () => {
    const method = { state: "complete" as const, ceremonyObserved: true, portalAccepted: true, operatorConfirmed: false, exactCredentialRequestObserved: false };
    const ready = { browser: { state: "open" as const, generation: 1 }, state: "onboarding" as const, operationId: "00000000-0000-4000-8000-000000000001", profileId: "00000000-0000-4000-8000-000000000002", step: "ready" as const, methods: { key: method } };
    let finished = false;
    const client = { ...appClient(), readProfileSession: async () => finished ? { state: "signed-out" as const, signUpRequired: false } : ready,
      completeProfileOnboarding: async () => { finished = true; return PublicProfileStateSchema.parse({ state: "error", code: "INTERNAL_FAILURE" }); } };
    await mountSurface(client, createElement(DashboardApp, { workflowComposition: MOCK_WORKFLOW_COMPOSITION }));
    await act(async () => { [...document.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Finish setup")?.click(); });
    assert.equal(finished, true);
    await vi.waitFor(() => { assert.equal(document.querySelector("h1")?.textContent, "Log in to Relay"); }, { timeout: 3000 });
  });
});
