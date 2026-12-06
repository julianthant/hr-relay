import assert from "node:assert/strict";
import { describe, it, vi } from "vitest";
import { ProfileOnboardingDuoProviderError } from "../../../../src/backend/runtime/browser/onboarding-duo-provider.js";
import { DuoReenrolStateSchema, ProfileOnboardingStateSchema } from "../../../../src/models/profiles/public-profile.js";
import { world } from "../../../support/helpers/browser/onboarding-duo-provider-fixture.js";

describe("draft Duo provider", () => {
  it("reopens only the setup tab in its live context once for concurrent Show commands", async () => {
    const w = world();
    try {
      await w.provider.showBrowser(w.owner);
      await w.closeSetup();
      await Promise.all([w.provider.showBrowser(w.owner), w.provider.showBrowser(w.owner)]);
      assert.equal(w.launches(), 1); assert.equal(w.pages(), 1); assert.equal(w.portalPages(), 0);
      assert.deepEqual(w.calls, []);
    } finally { await w.cleanup(); }
  });

  it("focuses both the setup page and its OS window on the first opening", async () => {
    const w = world();
    try {
      await w.provider.showBrowser(w.owner);
      assert.equal(w.focuses(), 1); assert.equal(w.windowFocuses(), 1);
      assert.equal(w.osFocuses(), 1); assert.equal(w.relayCaptures(), 1);
      assert.equal(w.launches(), 1); assert.deepEqual(w.calls, []);
    } finally { await w.cleanup(); }
  });

  it("keeps macOS setup, enrollment and portal attempts available after a foreground refusal", async () => {
    const w = world();
    w.refuseFocus(new Error("synthetic foreground refusal"));
    try {
      await w.provider.showBrowser(w.owner);
      await w.provider.start(w.attempt, w.bind, w.reportFailure);
      assert.ok(w.workerCalls.includes("install"));
      assert.equal(w.failures.length, 0);
      assert.ok(w.events.some(event => event.code === "ONBOARDING_DUO_FOCUS_FAILED" && event.operation === "browser-focus"));
      await assert.rejects(w.provider.openPortal(w.owner), error => error instanceof ProfileOnboardingDuoProviderError
        && error.cause instanceof Error && error.cause.message === "synthetic navigation failure");
      assert.equal(w.portalPages(), 1);
      assert.equal(w.failures.length, 0);
    } finally { await w.cleanup(); }
  });

  for (const platform of ["darwin", "win32"] as const) it(`refuses an unproved exact target before ${platform} foreground handling`, async () => {
    const w = world(platform), failure = new Error("ONBOARDING_DUO_SCOPE");
    try {
      await w.provider.showBrowser(w.owner);
      const activations = w.osFocuses(), windowActivations = w.windowFocuses();
      w.refuseSelection(failure);
      await assert.rejects(w.provider.showBrowser(w.owner), error => error === failure);
      assert.equal(w.osFocuses(), activations); assert.equal(w.windowFocuses(), windowActivations);
      assert.deepEqual(w.calls, []);
    } finally { await w.cleanup(); }
  });

  for (const platform of ["darwin", "win32"] as const) it(`activates each ${platform} show and returns to the original Relay target without starting an attempt`, async () => {
    const w = world(platform);
    const idle = { state: "idle", ceremonyObserved: false, portalAccepted: false, operatorConfirmed: false, exactCredentialRequestObserved: false };
    const state = ProfileOnboardingStateSchema.parse({ browser: { state: "open" as const, generation: 1 }, state: "onboarding", operationId: w.attempt.operationId, profileId: w.attempt.profileId,
      step: "duo", methods: { key: idle } });
    w.owner.readState = () => state;
    try {
      await w.provider.showBrowser(w.owner); await w.provider.showBrowser(w.owner);
      assert.equal(w.osFocuses(), 2); assert.equal(w.windowFocuses(), 2); assert.equal(w.relayCaptures(), 1);
      assert.deepEqual(await w.sendBrowser("return"), { ok: true, value: state });
      assert.equal(w.relayReturns(), 1); assert.equal(w.launches(), 1); assert.deepEqual(w.calls, []);
    } finally { await w.cleanup(); }
  });

  for (const url of ["https://duosecurity.com/", "https://test.duosecurity.com/"]) it(`opens a direct Duo landing at ${url} without acquiring or submitting credentials`, async () => {
    const w = world();
    w.landPortal(url);
    try {
      await w.provider.openPortal(w.owner);
      await w.provider.openPortal(w.owner);
      assert.equal(w.portalPages(), 1);
      assert.equal(w.typed(), 0);
      assert.equal(w.failures.length, 0);
      assert.deepEqual(w.calls, []);
    } finally { await w.cleanup(); }
  });

  it.each([
    { destination: "https://test.duosecurity.com/", accepted: true },
    { destination: "https://test-devices.duosecurity.com/", accepted: true },
    { destination: "https://duosecurity.com.example.invalid/", accepted: false },
  ])("prompts once and checks the device list after approval redirects to $destination", async ({ destination, accepted }) => {
    const actions: string[] = [];
    const pushed = Promise.withResolvers<void>(), approved = Promise.withResolvers<void>();
    const waiting = Promise.withResolvers<void>(), devices = Promise.withResolvers<void>();
    let buttons = ["Other options"];
    const w = world("darwin", { copyPortal: {
      buttons: () => buttons,
      async click(label) {
        actions.push(label);
        buttons = label === "Other options" ? ["Security key", "Duo Push Send to phone"] : [];
        if (label === "Duo Push Send to phone") {
          pushed.resolve();
          void approved.promise.then(() => {
            w.reachDuo(destination);
            if (!accepted) buttons = ["Add a device"];
          });
        }
      },
      phone() { actions.push("phone prompt"); },
      async wait() { waiting.resolve(); await devices.promise; },
    } });
    w.landPortal("https://test.duosecurity.com/");
    const complete = { state: "complete", ceremonyObserved: true, portalAccepted: true, operatorConfirmed: false, exactCredentialRequestObserved: false };
    w.owner.readState = () => ProfileOnboardingStateSchema.parse({
      browser: { state: "open", generation: 1 }, state: "onboarding", operationId: w.attempt.operationId, profileId: w.attempt.profileId,
      step: "ready", methods: { key: complete },
    });
    try {
      const opening = w.provider.openPortal(w.owner);
      const premature = opening.then(() => { throw new Error("Duo portal completed before verification"); });
      await Promise.race([waiting.promise, premature]);
      const expectedActions = ["Other options", "Duo Push Send to phone", "phone prompt"];
      assert.deepEqual(actions, expectedActions);
      approved.resolve();
      if (!accepted) {
        devices.resolve();
        await assert.rejects(opening, { cause: new Error("copy-signin-duo-scope") });
        assert.deepEqual(actions, expectedActions);
        return;
      }
      buttons = ["Add a device"];
      devices.resolve();
      await opening;
      await w.provider.openPortal(w.owner);
      assert.deepEqual(actions, expectedActions);
      assert.equal(w.portalPages(), 1);
      await w.closePortal();
      buttons = ["Other options"];
      await assert.rejects(w.provider.openPortal(w.owner), { cause: new Error("copy-signin-duo-phone-already-requested") });
      assert.deepEqual(actions, [...expectedActions, "Other options"]);
    } finally { approved.resolve(); devices.resolve(); await w.cleanup(); }
  });

  it("leaves the UCSD sign-in form empty and continues when the page reaches Duo", async () => {
    const w = world();
    const form = "https://a5.ucsd.edu/tritON/profile/SAML2/Redirect/SSO";
    Object.assign(w.attempt, { expiresAt: new Date(w.clock.nowMs() + 5_000).toISOString() });
    w.landPortal(form);
    try {
      await w.provider.start(w.attempt, w.bind, w.reportFailure);
      let settled = false;
      const opening = w.provider.openPortal(w.owner).finally(() => { settled = true; });
      opening.catch(() => undefined);
      await vi.waitFor(() => assert.ok(w.manualSignInObserved(), "Duo did not reach the manual sign-in wait"));
      assert.equal(settled, false);
      assert.equal(w.typed(), 0);
      assert.equal(w.portalUrl(), form);
      w.reachDuo("https://duosecurity.com/");
      await opening;
      assert.equal(w.typed(), 0);
      assert.equal(w.selectedPages.at(-1), "https://duosecurity.com/");
      assert.equal(w.failures.length, 0);
    } finally { await w.cleanup(); }
  });

  it("logs an unverified macOS return without failing the finished Duo state", async () => {
    const w = world();
    const complete = { state: "complete", ceremonyObserved: true, portalAccepted: true, operatorConfirmed: false, exactCredentialRequestObserved: false };
    const state = ProfileOnboardingStateSchema.parse({ browser: { state: "open" as const, generation: 1 }, state: "onboarding", operationId: w.attempt.operationId, profileId: w.attempt.profileId,
      step: "ready", methods: { key: complete } });
    w.owner.readState = () => state;
    w.refuseReturn(new Error("synthetic return verification failure"));
    try {
      await w.provider.showBrowser(w.owner);
      assert.deepEqual(await w.sendBrowser("return"), { ok: true, value: state });
      assert.equal(w.failures.length, 0);
      assert.ok(w.events.some(event => event.code === "ONBOARDING_DUO_FOCUS_FAILED" && event.operation === "browser-return"));
      assert.equal(w.pages(), 1);
    } finally { await w.cleanup(); }
  });

  it("reopening after a failed arm focuses the owned window without another attempt", async () => {
    const w = world();
    try {
      await w.provider.showBrowser(w.owner); w.failInstall();
      await assert.rejects(w.rawProvider.start(w.attempt, w.bind, w.reportFailure));
      assert.equal(w.failures.length, 1);
      const failure = w.failures[0]; assert.ok(failure instanceof ProfileOnboardingDuoProviderError); assert.equal(failure.kind, "unavailable");
      await w.closeBrowser();
      await w.provider.showBrowser(w.owner);
      assert.equal(w.focuses(), 3); assert.equal(w.windowFocuses(), 2);
      assert.equal(w.osFocuses(), 2);
      assert.equal(w.launches(), 2); assert.equal(w.workerCalls.filter(call => call === "install").length, 1);
      assert.equal(w.portalPages(), 0); assert.deepEqual(w.calls, []);
    } finally { await w.closeBrowser(); await w.cleanup(); }
  });

  it("focuses an existing setup and waits for proved closed-browser settlement before reopening", async () => {
    const w = world();
    try {
      await w.provider.showBrowser(w.owner);
      await w.provider.showBrowser(w.owner);
      assert.equal(w.focuses(), 2); assert.equal(w.windowFocuses(), 2); assert.equal(w.launches(), 1);
      await w.closeBrowser();
      await w.provider.showBrowser(w.owner);
      assert.equal(w.launches(), 2);
      assert.equal(w.portalPages(), 0);
      assert.deepEqual(w.calls, []);
    } finally { await w.cleanup(); }
  });

  it.each([
    { state: "duo-reenrol", copySetup: false, portalPages: 2 },
    { state: "onboarding", copySetup: true, portalPages: 1 },
  ] as const)("with copy options, a $state browser installs copy setup $copySetup and opens the portal $portalPages times after a failure", async ({ state, copySetup, portalPages }) => {
    const w = world("darwin", { copyPortal: { buttons: () => [], click() {}, phone() {}, async wait() {} } });
    const idle = { state: "idle", ceremonyObserved: false, portalAccepted: false, operatorConfirmed: false, exactCredentialRequestObserved: false };
    const parsed = (state === "onboarding" ? ProfileOnboardingStateSchema : DuoReenrolStateSchema).parse({ browser: { state: "open", generation: 1 },
      state, operationId: w.attempt.operationId, profileId: w.attempt.profileId, step: "duo", methods: { key: idle } });
    w.owner.readState = () => parsed;
    try {
      await w.provider.showBrowser(w.owner);
      assert.deepEqual(w.installArgs.map(args => args[1]), [copySetup]);
      await assert.rejects(w.provider.openPortal(w.owner));
      await assert.rejects(w.provider.openPortal(w.owner));
      assert.equal(w.portalPages(), portalPages);
    } finally { await w.cleanup(); }
  });

  it("single-flights concurrent portal commands and retries a failed initialization in the same tab", async () => {
    const w = world();
    try {
      await w.provider.showBrowser(w.owner);
      const attempts = await Promise.allSettled([w.provider.openPortal(w.owner), w.provider.openPortal(w.owner)]);
      assert.ok(attempts.every(result => result.status === "rejected"));
      assert.equal(w.portalPages(), 1);
      assert.equal(w.pages(), 2);
      await assert.rejects(w.provider.openPortal(w.owner));
      assert.equal(w.portalPages(), 2);
      assert.equal(w.pages(), 2);
    } finally { await w.cleanup(); }
  });

  for (const code of ["UCSD_SSO_SCOPE", "UCSD_SSO_FIELDS", "UCSD_SSO_REDIRECT_TIMEOUT", "UCSD_SSO_FORM_TIMEOUT", "synthetic secret staff@example.org"] as const) {
    it(`records only allowlisted portal causes (${code.startsWith("UCSD_") ? code : "unknown"}) and retains the original failure`, async () => {
      const w = world();
      const original = new TypeError(code);
      w.refusePortal(original);
      try {
        await w.provider.showBrowser(w.owner);
        await assert.rejects(w.provider.openPortal(w.owner), error => error instanceof ProfileOnboardingDuoProviderError && error.cause === original);
        const event = w.events.find(event => event.operation === "portal-open");
        assert.ok(event);
        assert.equal(event.code, code.startsWith("UCSD_") ? code : "ONBOARDING_DUO_PROVIDER_FAILED");
        assert.equal(event.exceptionType, "TypeError");
        assert.doesNotMatch(JSON.stringify(w.events), /synthetic secret|person@example|stack|message/);
      } finally { await w.cleanup(); }
    });
  }

  it("gives a navigation timeout its closed code and preserves the original cause", async () => {
    const w = world();
    const original = new Error("synthetic secret staff@example.org");
    original.name = "TimeoutError";
    w.refusePortal(original);
    try {
      await assert.rejects(w.provider.openPortal(w.owner), error => error instanceof ProfileOnboardingDuoProviderError
        && error.cause instanceof Error && error.cause.message === "UCSD_DUO_NAVIGATION_TIMEOUT" && error.cause.cause === original);
      assert.equal(w.typed(), 0);
      const event = w.events.find(event => event.operation === "portal-open");
      assert.equal(event?.code, "UCSD_DUO_NAVIGATION_TIMEOUT");
      assert.doesNotMatch(JSON.stringify(w.events), /synthetic secret|person@example|synthetic-password|stack|message/);
    } finally { await w.cleanup(); }
  });

  for (const url of ["https://foreign.invalid/", "http://duo.ucsd.edu/", "https://duo.ucsd.edu:444/", "https://wrong@duo.ucsd.edu/", "https://a5.ucsd.edu/idp/"]) {
    it(`refuses manual sign-in advice for the untrusted portal URL ${url}`, async () => {
      const w = world();
      w.landPortal(url);
      try {
        await w.provider.showBrowser(w.owner);
        assert.deepEqual(await w.sendBrowser("portal"), { ok: false, portalFailure: "untrusted" });
        const activations = w.osFocuses();
        assert.deepEqual(await w.sendBrowser("portal-show"), { ok: false });
        assert.equal(w.osFocuses(), activations);
        assert.equal(w.typed(), 0); assert.deepEqual(w.calls, []);
      } finally { await w.cleanup(); }
    });
  }
  it("offers manual sign-in when the sign-in form is still open at attempt expiry", async () => {
    const w = world();
    const form = "https://a5.ucsd.edu/tritON/profile/SAML2/Redirect/SSO";
    Object.assign(w.attempt, { expiresAt: new Date(w.clock.nowMs() + 5_000).toISOString() });
    w.landPortal(form);
    try {
      await w.provider.start(w.attempt, w.bind, w.reportFailure);
      let settled = false;
      const opening = w.sendBrowser("portal").finally(() => { settled = true; });
      opening.catch(() => undefined);
      await vi.waitFor(() => assert.ok(w.manualSignInObserved(), "Duo did not reach the manual sign-in wait"));
      assert.equal(settled, false);
      assert.equal(w.typed(), 0);
      assert.equal(w.portalUrl(), form);
      w.clock.setWall(new Date(w.attempt.expiresAt));
      assert.deepEqual(await opening, { ok: false, portalFailure: "sign-in" });
      assert.equal(w.typed(), 0);
      assert.equal(w.portalUrl(), form);
    } finally { await w.cleanup(); }
  });
});
