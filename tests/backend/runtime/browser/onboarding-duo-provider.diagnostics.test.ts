import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { describe, it } from "vitest";
import { CopySigninDuoGateError, ProfileOnboardingDuoProviderError } from "../../../../src/backend/runtime/browser/onboarding-duo-provider.js";
import { ProfileOnboardingStateSchema } from "../../../../src/models/profiles/public-profile.js";
import { COPY_DUO_FRAME_LIMIT, CopyDuoScreensSchema, type CopyDuoScreen } from "../../../../src/models/profiles/profile.js";
import { BIND, world } from "../../../support/helpers/browser/onboarding-duo-provider-fixture.js";

const gateScreens = (error: unknown) => error instanceof ProfileOnboardingDuoProviderError && error.cause instanceof CopySigninDuoGateError ? error.cause.screens : undefined;

describe("draft Duo provider", () => {
  it("carries the Duo screens on the gate error and its log entry, hands them to the launcher, and writes no diagnostic file", async () => {
    const actions: string[] = [], handed: (readonly CopyDuoScreen[])[] = [];
    let buttons = ["Other options"], refusal: unknown;
    const w = world("darwin", { copyPortal: {
      buttons: () => buttons,
      click(label) { actions.push(label); buttons = label === "Other options" ? ["Duo Push Send to phone"] : []; },
      phone() { actions.push("phone prompt"); },
      screens(screens) { handed.push(screens); },
      async wait() { throw Object.assign(new Error("synthetic Add a device wait"), { name: "TimeoutError" }); },
    } });
    w.landPortal("https://test.duosecurity.com/");
    const idle = { state: "idle", ceremonyObserved: false, portalAccepted: false, operatorConfirmed: false, exactCredentialRequestObserved: false };
    const state = ProfileOnboardingStateSchema.parse({ browser: { state: "open", generation: 1 }, state: "onboarding",
      operationId: w.attempt.operationId, profileId: w.attempt.profileId, step: "duo", methods: { key: idle } });
    w.owner.readState = () => state;
    try {
      await w.provider.openPortal(w.owner).catch((error: unknown) => { refusal = error; });
      const screens = (["gate", "push-options", "after-push"] as const).map(stage => ({ stage, screen: "duo-gate", frames: ["duo"] }));
      assert.ok(refusal instanceof ProfileOnboardingDuoProviderError && refusal.cause instanceof Error && refusal.cause.message === "copy-signin-duo-push-unanswered");
      assert.deepEqual(gateScreens(refusal), screens);
      assert.deepEqual(actions, ["Other options", "Duo Push Send to phone", "phone prompt"]);
      const logged = w.events.find(event => event.operation === "portal-open");
      assert.equal(logged?.code, "copy-signin-duo-push-unanswered");
      assert.deepEqual(logged?.screens, screens);
      assert.deepEqual(handed, [screens]);
      assert.deepEqual(readdirSync(w.directory, { recursive: true }).filter(name => String(name).includes("copy-signin-duo")), []);
    } finally { await w.cleanup(); }
  });

  it("truncates a 40-frame capture to the frame limit with a flag and keeps the gate error and the launcher's list", async () => {
    const handed: (readonly CopyDuoScreen[])[] = [];
    let buttons = ["Other options"], refusal: unknown;
    const w = world("darwin", { copyPortal: {
      buttons: () => buttons,
      click(label) { buttons = label === "Other options" ? ["Duo Push Send to phone"] : []; },
      phone() {},
      frameCount: 40,
      screens(screens) { handed.push(screens); },
      async wait() { throw Object.assign(new Error("synthetic Add a device wait"), { name: "TimeoutError" }); },
    } });
    w.landPortal("https://test.duosecurity.com/");
    const idle = { state: "idle", ceremonyObserved: false, portalAccepted: false, operatorConfirmed: false, exactCredentialRequestObserved: false };
    const state = ProfileOnboardingStateSchema.parse({ browser: { state: "open", generation: 1 }, state: "onboarding",
      operationId: w.attempt.operationId, profileId: w.attempt.profileId, step: "duo", methods: { key: idle } });
    w.owner.readState = () => state;
    try {
      await w.provider.openPortal(w.owner).catch((error: unknown) => { refusal = error; });
      const screens = (["gate", "push-options", "after-push"] as const).map(stage => ({ stage, screen: "duo-gate",
        frames: Array.from({ length: COPY_DUO_FRAME_LIMIT }, () => "duo"), framesTruncated: true }));
      assert.ok(refusal instanceof ProfileOnboardingDuoProviderError && refusal.cause instanceof Error && refusal.cause.message === "copy-signin-duo-push-unanswered");
      assert.deepEqual(gateScreens(refusal), screens);
      const logged = w.events.find(event => event.operation === "portal-open");
      assert.equal(logged?.code, "copy-signin-duo-push-unanswered");
      assert.deepEqual(logged?.screens, screens);
      assert.deepEqual(handed, [screens]);
      assert.ok(CopyDuoScreensSchema.safeParse(handed[0]).success);
    } finally { await w.cleanup(); }
  });

  it("records capture-timeout without delaying the clicks or the gate's own error", async () => {
    const actions: string[] = [];
    let buttons = ["Other options"], refusal: unknown;
    const w = world("darwin", { copyPortal: {
      buttons: () => buttons,
      click(label) { actions.push(label); buttons = label === "Other options" ? ["Duo Push Send to phone"] : []; },
      phone() { actions.push("phone prompt"); },
      capture: () => new Promise<never>(() => undefined),
      async wait() { throw Object.assign(new Error("synthetic Add a device wait"), { name: "TimeoutError" }); },
    } });
    w.landPortal("https://test.duosecurity.com/");
    const idle = { state: "idle", ceremonyObserved: false, portalAccepted: false, operatorConfirmed: false, exactCredentialRequestObserved: false };
    const state = ProfileOnboardingStateSchema.parse({ browser: { state: "open", generation: 1 }, state: "onboarding",
      operationId: w.attempt.operationId, profileId: w.attempt.profileId, step: "duo", methods: { key: idle } });
    w.owner.readState = () => state;
    try {
      const started = performance.now();
      await w.provider.openPortal(w.owner).catch((error: unknown) => { refusal = error; });
      assert.ok(performance.now() - started < 1500, "three bounded 50 ms captures");
      assert.deepEqual(actions, ["Other options", "Duo Push Send to phone", "phone prompt"]);
      assert.deepEqual(gateScreens(refusal), (["gate", "push-options", "after-push"] as const).map(stage => ({ stage, screen: "capture-timeout", frames: [] })));
    } finally { await w.cleanup(); }
  });

  it("records only the SSO screen and allowlist name once the push redirects back to the UCSD sign-in form", async () => {
    let buttons = ["Other options"], refusal: unknown;
    const w = world("darwin", { copyPortal: {
      buttons: () => buttons,
      click(label) { buttons = label === "Other options" ? ["Duo Push Send to phone"] : []; },
      phone() {},
      async wait() {
        w.reachDuo("https://a5.ucsd.edu/tritON/profile/SAML2/Redirect/SSO?execution=e1s1#fragment");
        throw Object.assign(new Error("synthetic Add a device wait"), { name: "TimeoutError" });
      },
    } });
    w.landPortal("https://test.duosecurity.com/");
    const idle = { state: "idle", ceremonyObserved: false, portalAccepted: false, operatorConfirmed: false, exactCredentialRequestObserved: false };
    const state = ProfileOnboardingStateSchema.parse({ browser: { state: "open", generation: 1 }, state: "onboarding",
      operationId: w.attempt.operationId, profileId: w.attempt.profileId, step: "duo", methods: { key: idle } });
    w.owner.readState = () => state;
    try {
      await w.provider.openPortal(w.owner).catch((error: unknown) => { refusal = error; });
      assert.deepEqual(gateScreens(refusal)?.at(-1), { stage: "after-push", screen: "sso-page", frames: ["ucsd-sso"] });
    } finally { await w.cleanup(); }
  });
});

it("reports backend failures with exception type and measures processing without idle poll warnings", async () => {
  const w = world();
  try {
    await w.provider.showBrowser(w.owner);
    w.clock.advanceMonotonic(5000);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(w.events.some(event => event.stage === "slow-operation"), false);
    const idle = { state: "idle", ceremonyObserved: false, portalAccepted: false, operatorConfirmed: false, exactCredentialRequestObserved: false };
    const state = ProfileOnboardingStateSchema.parse({ browser: { state: "open" as const, generation: 1 }, state: "onboarding", operationId: w.attempt.operationId, profileId: w.attempt.profileId,
      step: "duo", methods: { key: idle } });
    w.owner.readState = () => { w.clock.advanceMonotonic(1500); return state; };
    await w.sendBrowser("state");
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.ok(w.events.some(event => event.stage === "slow-operation" && event.operation === "browser-request" && event.durationMs === 1500));
    w.owner.readState = () => { throw new TypeError("secret-password", { cause: new Error("private-key") }); };
    await w.sendBrowser("state");
    assert.ok(w.events.some(event => event.code === "ONBOARDING_DUO_PROVIDER_FAILED" && event.exceptionType === "TypeError"));
    assert.doesNotMatch(JSON.stringify(w.events), /secret-password|private-key/);
  } finally { await w.cleanup(); }
});

function containsFailure(error: unknown, expected: Error): boolean {
  return error === expected || error instanceof AggregateError && error.errors.some((item: unknown) => containsFailure(item, expected))
    || error instanceof Error && containsFailure(error.cause, expected);
}

for (const failedReport of ["failure", "slow"] as const) it(`preserves setup and ${failedReport} diagnostic failures while proving browser closure`, async () => {
  const w = world(), original = new Error("synthetic setup failure"), logging = new Error("synthetic log unavailable");
  w.refuseBrowserSetup(original, 1500);
  let reports = 0;
  w.owner.reportEvent = event => { reports++; if (failedReport === "failure" || event.stage === "slow-operation") throw logging; };
  try {
    await assert.rejects(w.provider.showBrowser(w.owner), error => containsFailure(error, original) && containsFailure(error, logging));
    assert.equal(reports, failedReport === "failure" ? 1 : 2);
    assert.deepEqual(await w.provider.closeBrowser(w.owner), { state: "closed" });
    assert.equal(w.pages(), 0);
  } finally { await w.cleanup(); }
});

it("replies to a failed idle STATE command, revokes the pump, and preserves diagnostics without retrying the sink", async () => {
  const w = world(), original = new TypeError("synthetic read failure"), logging = new Error("synthetic log unavailable");
  let reports = 0;
  try {
    await w.provider.showBrowser(w.owner);
    w.owner.readState = () => { throw original; };
    w.owner.reportEvent = () => { reports++; throw logging; };
    assert.deepEqual(await w.sendBrowser("state"), { ok: false });
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(reports, 1);
    await assert.rejects(w.provider.showBrowser(w.owner), error => containsFailure(error, original) && containsFailure(error, logging));
    assert.equal(w.launches(), 1);
    assert.deepEqual(await w.provider.closeBrowser(w.owner), { state: "closed" });
    assert.equal(w.pages(), 0);
  } finally { await w.cleanup(); }
});

it("retains a captured key when backend diagnostics fail without inventing failed physical closure", async () => {
  const w = world();
  try {
    await w.provider.start(w.attempt, w.bind, w.reportFailure);
    await w.send("bind", BIND);
    await w.send("persist", { credentialId: "cHVibGljLWlk", privateKeyPkcs8: "synthetic", publicKeySpki: "synthetic",
      transport: "usb", isResidentCredential: false, createdAt: w.clock.now().toISOString() });
    let reports = 0;
    w.owner.reportEvent = () => { reports++; throw new Error("synthetic log unavailable"); };
    assert.deepEqual(await w.send("scope-lost", { requestId: randomUUID() }), { ok: false });
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.ok(w.calls.includes("unknown"));
    assert.ok(w.failures[0] instanceof ProfileOnboardingDuoProviderError && w.failures[0].kind === "unknown");
    assert.equal(reports, 1);
    assert.deepEqual(await w.provider.closeBrowser(w.owner), { state: "closed" });
  } finally { await w.cleanup(); }
});

it("preserves a known worker-unavailable code in backend setup diagnostics", async () => {
  const w = world(); w.refuseBrowserSetup(new Error("ONBOARDING_DUO_WORKER_UNAVAILABLE"), 0);
  try {
    await assert.rejects(w.provider.showBrowser(w.owner));
    assert.ok(w.events.some(event => event.code === "ONBOARDING_DUO_WORKER_UNAVAILABLE"));
  } finally { await w.cleanup(); }
});

it("preserves the failed attempt install when its slow diagnostic also fails", async () => {
  const w = world(), original = new Error("synthetic install failure"), logging = new Error("synthetic log unavailable");
  let reports = 0;
  try {
    await w.provider.showBrowser(w.owner);
    w.refuseInstall(original, 1500);
    w.owner.reportEvent = () => { reports++; throw logging; };
    await assert.rejects(w.provider.start(w.attempt, w.bind, w.reportFailure), error => containsFailure(error, original) && containsFailure(error, logging));
    assert.equal(reports, 1);
    assert.ok(containsFailure(w.failures[0], original) && containsFailure(w.failures[0], logging));
    assert.deepEqual(await w.provider.closeBrowser(w.owner), { state: "closed" });
  } finally { await w.cleanup(); }
});
