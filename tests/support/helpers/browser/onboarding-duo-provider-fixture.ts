import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProfileOnboardingDuoProvider, ProfileOnboardingDuoProviderError } from "../../../../src/backend/runtime/browser/onboarding-duo-provider.js";
import type { DraftDuoAttempt, DraftDuoBrowserOwner, DraftDuoCapability, DraftDuoObservedContext } from "../../../../src/backend/profiles/onboarding-duo.js";
import type { CopyDuoScreen, ProfileOnboardingDuoEvent } from "../../../../src/models/profiles/profile.js";
import { manualClock, type TestClock } from "../../../../src/rules/time/clock.js";
import { mockBrowserRootPort } from "./browser-roots.js";
import { fakeOnboardingDuoBrowser, fakeOnboardingDuoFocus, fakeOnboardingDuoLauncher, type CopyPortalFixture } from "./onboarding-duo-provider-browser.js";
import { fakeOnboardingDuoWorker } from "./onboarding-duo-provider-worker.js";

export const BIND = { documentId: "A0000000000040008000000000000007", tabId: 7, origin: "https://test.duosecurity.com", rpId: "duosecurity.com" };

function fixtureDirectories() {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "relay-onboarding-provider-")));
  const browserRoot = join(directory, "browsers");
  const extensionDirectory = join(directory, "extension");
  mkdirSync(browserRoot, { mode: 0o700 }); mkdirSync(join(extensionDirectory, "src"), { recursive: true, mode: 0o700 });
  writeFileSync(join(extensionDirectory, "relay-manifest.json"), "{}", { mode: 0o644 });
  writeFileSync(join(extensionDirectory, "LICENSE"), "synthetic license fixture", { mode: 0o644 });
  writeFileSync(join(extensionDirectory, "THIRD_PARTY_NOTICES.md"), "synthetic notices fixture", { mode: 0o644 });
  mkdirSync(join(extensionDirectory, "src", "icons"), { mode: 0o700 });
  for (const name of ["options.html", "options.js", "popup.html", "popup.js", "relay-options.js", "styles.css", "icons/autopilot.svg", "icons/key-round.svg", "icons/plus.svg", "icons/shield-check.svg", "relay-background.js", "relay-content.js", "relay-inpage.js", "service.js", "crypto.js", "accounts.js", "duo-origin.js", "sign-count.js", "username.js"]) writeFileSync(join(extensionDirectory, "src", name), "", { mode: 0o644 });
  writeFileSync(join(extensionDirectory, "unlisted.txt"), "synthetic unlisted source", { mode: 0o644 });
  return { directory, browserRoot, extensionDirectory };
}

function attemptControls(clock: TestClock) {
  const attempt: DraftDuoAttempt = {
    operationId: randomUUID(), profileId: randomUUID(), accountId: randomUUID(), generation: 1,
    attemptId: randomUUID(), method: "key", expiresAt: "2026-10-01T00:10:00.000Z",
  };
  const events: ProfileOnboardingDuoEvent[] = [];
  const calls: string[] = [], failures: Error[] = [];
  let current = true, documentCurrent = true;
  let driftAfter: string | undefined, observed: DraftDuoObservedContext | undefined;
  function called(name: string): void { calls.push(name); if (name === driftAfter) documentCurrent = false; }
  const owner: DraftDuoBrowserOwner = { ...attempt, assertCurrent() { if (!current) throw new Error("synthetic revoked"); },
    reportEvent(event) { events.push(event); },
    readState() { throw new Error("unexpected UI state"); }, async start() { throw new Error("unexpected UI start"); },
    async cancel() { throw new Error("unexpected UI cancel"); }, confirm() { throw new Error("unexpected UI confirmation"); } };
  const bind = async (input: DraftDuoObservedContext): Promise<DraftDuoCapability> => {
    observed = input;
    return {
      attempt, scope: { armId: randomUUID(), contextId: input.contextId, accountId: attempt.accountId, tabId: input.tabId,
        origin: input.origin, rpId: input.rpId, armedAt: clock.now().toISOString(), expiresAt: attempt.expiresAt },
      assertCurrent() { if (!current) throw new Error("synthetic revoked capability"); },
      async persistPending() { called("persist"); return { revision: 1 }; },
      async signAssertion(request) { called("sign"); called("sign-return"); return { credentialId: request.credentialId,
        authenticatorData: "synthetic", clientDataJSON: "synthetic", signature: "synthetic", userHandle: null, transport: "usb", signCount: 5 }; },
      async recordCeremony() { called("ceremony"); },
      async recordPortalAcceptance(receipt) { called(receipt.acceptance); },
      async retainUnknown() { calls.push("unknown"); },
    };
  };
  return {
    owner, attempt, bind, calls, failures, events, observed: () => observed,
    reportFailure: async (error: Error): Promise<void> => { failures.push(error); },
    revoke() { current = false; },
    drift() { documentCurrent = false; },
    driftOn(name: string) { driftAfter = name; },
    documentCurrent: () => documentCurrent,
  };
}

export function world(platform: NodeJS.Platform = "darwin", { duoPage = false, copyPortal }: { duoPage?: boolean; copyPortal?: CopyPortalFixture } = {}) {
  const directories = fixtureDirectories();
  const { directory, browserRoot, extensionDirectory } = directories;
  const clock = manualClock(new Date("2026-10-01T00:00:00.000Z"));
  const authority = attemptControls(clock);
  const { owner, attempt } = authority;
  const browser = fakeOnboardingDuoBrowser(copyPortal);
  const worker = fakeOnboardingDuoWorker(clock, browser.pages, authority.documentCurrent);
  const context = browser.context(worker.worker, worker.close);
  const launch = fakeOnboardingDuoLauncher(browser, context, authority, duoPage);
  const focus = fakeOnboardingDuoFocus(platform, context);
  const browserRoots = mockBrowserRootPort().browserRoots;
  const realProvider = createProfileOnboardingDuoProvider({
    browserRoots, browserRoot, extensionDirectory, clock, closeProofMs: 50, platform,
    ...(copyPortal === undefined ? {} : { copySignin: { profile: "development" as const,
      credentials() { throw new Error("direct Duo landing must not read SSO credentials"); }, phone: () => copyPortal.phone(),
      screens: (screens: readonly CopyDuoScreen[]) => copyPortal.screens?.(screens), captureDeadlineMs: 50 } }),
    focus: focus.focus, launcher: launch.launcher,
  });
  const provider = { ...realProvider,
    async start(...args: Parameters<typeof realProvider.start>) {
      if (Date.parse(args[0].expiresAt) > clock.nowMs()) await realProvider.showBrowser(owner);
      return realProvider.start(...args);
    },
  };
  return {
    ...directories, ...authority, ...browser.portal, ...browser.lifetime, ...browser.pages, ...launch, ...focus,
    ...worker.active, ...worker.browser,
    workerCalls: worker.workerCalls, closeWorker: worker.closeWorker, rejectPoll: worker.rejectPoll,
    send: worker.send, sendBrowser: worker.sendBrowser, clock, provider, rawProvider: realProvider,
    seedRoot(other = owner) { return browserRoots.beginSignupLaunch({ profileId: other.profileId, profileRoot: browserRoot, credentialFingerprint: null,
      owner: { kind: "signup", operationId: other.operationId, accountId: other.accountId, providerGeneration: other.generation } }).input.profileDirectory; },
    pages: () => context.pages().length,
    closeBrowser: () => context.close(),
    async cleanup() {
      try { await provider.cancel(attempt); await provider.closeBrowser(owner); } catch (error) { assert.ok(error instanceof ProfileOnboardingDuoProviderError); }
      assert.ok(browser.lifetime.contextClosed() || launch.launches() === 0);
      rmSync(directory, { recursive: true, force: true });
    },
  };
}
