import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { BrowserContext, Page, Worker } from "playwright";
import { z } from "zod";
import type { DraftDuoBrowserOwner } from "../../../../src/backend/profiles/onboarding-duo.js";
import type { createProfileOnboardingDuoProvider } from "../../../../src/backend/runtime/browser/onboarding-duo-provider.js";
import type { CopyDuoScreen } from "../../../../src/models/profiles/profile.js";

type ProviderOptions = Parameters<typeof createProfileOnboardingDuoProvider>[0];

export interface CopyPortalFixture {
  screens?(screens: readonly CopyDuoScreen[]): void;
  capture?(): Promise<unknown>;
  frameCount?: number;
  buttons(): readonly string[];
  click(name: string): void | Promise<void>;
  wait(): Promise<void>;
  phone(): void;
}

interface CopyPortalLocator {
  readonly names: readonly RegExp[];
  or(other: CopyPortalLocator): CopyPortalLocator;
  filter(): CopyPortalLocator;
  first(): CopyPortalLocator;
  isVisible(): Promise<boolean>;
  waitFor(): Promise<void>;
  elementHandle(): Promise<{ click(): Promise<void>; dispose(): Promise<void> }>;
}

function copyPortalLocator(portal: CopyPortalFixture | undefined, names: readonly RegExp[]): CopyPortalLocator {
  const matching = () => portal?.buttons().filter(label => names.some(name => name.test(label))) ?? [];
  return {
    names,
    or(other) { return copyPortalLocator(portal, [...names, ...other.names]); },
    filter() { return this; },
    first() { return this; },
    async isVisible() { return matching().length !== 0; },
    async waitFor() {
      if (matching().length === 0) await portal?.wait();
      assert.ok(matching().length > 0, "expected a visible Duo button");
    },
    async elementHandle() {
      const matches = matching();
      assert.equal(matches.length, 1, "expected one visible Duo button");
      return { async click() { await portal?.click(matches[0]); }, async dispose() {} };
    },
  };
}

function portalControls(copyPortal: CopyPortalFixture | undefined) {
  let portalFailure = new Error("synthetic navigation failure"), portalLanding: string | undefined;
  let portalSubmitFailure: Error | undefined, typedCount = 0, portalPages = 0;
  let portalUrl = "", manualSignInObserved = false;
  let setPortalUrl = (_next: string): void => undefined;
  const SSOField = {
    isVisible: async () => true, isEditable: async () => true, isEnabled: async () => true,
    evaluate: async () => true, fill: async () => { typedCount++; }, dispose: async () => undefined,
    async click() { typedCount++; if (portalSubmitFailure) throw portalSubmitFailure; throw new Error("unexpected synthetic submit"); },
  };
  return {
    copyPortal, SSOField,
    navigate(destination: string, setUrl: (url: string) => void) {
      if (destination.startsWith("chrome-extension://") || destination.startsWith("about:blank")) {
        setUrl(destination);
        return;
      }
      portalPages++;
      if (portalLanding === undefined) throw portalFailure;
      setPortalUrl = next => { setUrl(next); portalUrl = next; };
      setPortalUrl(portalLanding);
    },
    observeSignIn() { manualSignInObserved = true; },
    manualSignInObserved: () => manualSignInObserved,
    portalUrl: () => portalUrl,
    portalPages: () => portalPages,
    typed: () => typedCount,
    refusePortal(error: Error) { portalFailure = error; },
    refuseSubmit(error: Error) { portalSubmitFailure = error; },
    landPortal(url: string) { portalLanding = url; },
    reachDuo(next: string) { setPortalUrl(next); },
  };
}

function fakePage(url: string, portal: ReturnType<typeof portalControls>, browser: {
  closed(): boolean;
  sameOriginChildFrame(): boolean;
  focus(): void;
}) {
  let pageClosed = false, signInFormVerified = false;
  const copyPortal = portal.copyPortal;
  const frame = { url: () => url, evaluate: async () => copyPortal?.capture === undefined ? true : copyPortal.capture() };
  return {
    frames: () => browser.sameOriginChildFrame() ? [frame, { ...frame }] : Array.from({ length: copyPortal?.frameCount ?? 1 }, () => frame),
    evaluate: async () => true,
    bringToFront: async () => { browser.focus(); },
    url() { if (signInFormVerified) portal.observeSignIn(); return url; },
    goto: async (destination: string) => { portal.navigate(destination, next => { url = next; }); },
    waitForURL: async (matches: string | ((candidate: URL) => boolean)) => { assert.ok(typeof matches === "string" ? url === matches : matches(new URL(url))); },
    waitForLoadState: async () => undefined, on: () => undefined,
    getByRole: (role: string, { name }: { name: RegExp }) => copyPortalLocator(copyPortal, role === "button" ? [name] : []),
    waitForFunction: async () => ({ dispose: async () => { signInFormVerified = true; } }),
    locator: () => ({ count: async () => 1, elementHandle: async () => ({ ...portal.SSOField }) }),
    close: async () => { pageClosed = true; },
    isClosed: () => browser.closed() || pageClosed,
  };
}

function pageControls(portal: ReturnType<typeof portalControls>, closed: () => boolean) {
  let sameOriginChildFrame = false, focusCount = 0, windowFocusCount = 0;
  let selectionFailure: Error | undefined;
  const selectedPages: string[] = [];
  const pageWaiters: ((page: Page) => void)[] = [];
  const create = (url = "about:blank") => fakePage(url, portal, {
    closed, sameOriginChildFrame: () => sameOriginChildFrame, focus: () => { focusCount++; },
  });
  let pages = [create()];
  return {
    livePages: () => pages.filter(page => !page.isClosed()),
    reset(duoPage: boolean) { pages = [create(), ...(duoPage ? [create("https://test.duosecurity.com")] : [])]; },
    waitForPage: () => new Promise<Page>(resolve => pageWaiters.push(resolve)),
    addPage() { const page = create(); pages.push(page); return page; },
    addWorkerPage(url: string) {
      const page = create(url);
      pages.push(page);
      for (const resolve of pageWaiters.splice(0)) resolve(page as unknown as Page);
      return { tabId: pages.length, windowId: 1, url };
    },
    selectWorkerPage(args: unknown[]) {
      if (selectionFailure) throw selectionFailure;
      const page = pages[Number(args[0]) - 1];
      assert.ok(page); assert.equal(args[1], 1); selectedPages.push(page.url()); focusCount++;
    },
    focusWorkerWindow() { windowFocusCount++; },
    sameOriginChildFrame() { sameOriginChildFrame = true; },
    refuseSelection(error: Error) { selectionFailure = error; },
    selectedPages, focuses: () => focusCount, windowFocuses: () => windowFocusCount,
    closeSetup: () => pages[0].close(),
    async closePortal() { const page = pages.find(page => page.url() === portal.portalUrl()); assert.ok(page); await page.close(); },
  };
}

function lifetimeControls() {
  let closed = false, closing = false, missingCloseEvent = false;
  const listeners: (() => void)[] = [];
  function onExit(callback: () => void) { listeners.push(callback); }
  return {
    contextClosed: () => closed,
    isClosing: () => closing || closed,
    reset() { closed = false; closing = false; listeners.length = 0; },
    onExit,
    beginContextClose() { closing = true; },
    withholdCloseEvent() { missingCloseEvent = true; },
    close() {
      closed = true;
      if (!missingCloseEvent) for (const listener of listeners) listener();
    },
  };
}

export function fakeOnboardingDuoBrowser(copyPortal: CopyPortalFixture | undefined) {
  const lifetime = lifetimeControls(), portal = portalControls(copyPortal);
  const pages = pageControls(portal, lifetime.contextClosed);
  function context(worker: Worker, closeWorkerPolls: () => void) {
    return {
      waitForEvent: pages.waitForPage, serviceWorkers: () => [worker], pages: pages.livePages, isClosed: lifetime.isClosing,
      on: (_event: string, callback: () => void) => { lifetime.onExit(callback); },
      async newPage() { return pages.addPage(); },
      async close() { lifetime.close(); closeWorkerPolls(); },
    } as unknown as BrowserContext;
  }
  return { lifetime, portal, pages, context };
}

function nativeControls(owner: DraftDuoBrowserOwner, revoke: () => void) {
  let nativeProbes = 0, nativeBusy = false, revokeDuringProbe = false, mutateOwnerDuringProbe = false;
  let hold: { release: PromiseWithResolvers<void>; entered: PromiseWithResolvers<void> } | undefined;
  return {
    beginProbe() {
      nativeProbes++;
      hold?.entered.resolve();
      return hold?.release.promise;
    },
    finishProbe() {
      if (nativeBusy) throw new Error("Failed to create a ProcessSingleton for your profile directory.");
      if (revokeDuringProbe) revoke();
      if (mutateOwnerDuringProbe) Reflect.set(owner, "accountId", randomUUID());
    },
    nativeProbes: () => nativeProbes,
    refuseNative() { nativeBusy = true; },
    revokeDuringProbe() { revokeDuringProbe = true; },
    mutateOwnerDuringProbe() { mutateOwnerDuringProbe = true; },
    blockNativeProbe() {
      hold = { release: Promise.withResolvers(), entered: Promise.withResolvers() };
      return hold.entered.promise;
    },
    releaseNativeProbe() { hold?.release.resolve(); },
  };
}

export function fakeOnboardingDuoLauncher(
  { pages, lifetime }: ReturnType<typeof fakeOnboardingDuoBrowser>,
  context: BrowserContext,
  native: { owner: DraftDuoBrowserOwner; revoke(this: void): void },
  duoPage: boolean,
) {
  const probe = nativeControls(native.owner, native.revoke);
  let launchCount = 0, profile = "";
  const launcher: NonNullable<ProviderOptions["launcher"]> = {
    async launch(input) {
      assert.equal(Object.hasOwn(input, "nativePlatform"), false);
      if (input.nativeOnly === true) {
        await probe.beginProbe();
        probe.finishProbe();
        pages.reset(false); lifetime.reset();
        return context;
      }
      input.ownedProcess?.({ exited: lifetime.contextClosed, onExit: lifetime.onExit, stop: async () => { await context.close(); } });
      launchCount++;
      pages.reset(duoPage); lifetime.reset();
      profile = input.profileDirectory;
      assertPreparedProfile(input, profile);
      return context;
    },
  };
  return { launcher, launches: () => launchCount, profile: () => profile, ...probe };
}

function assertPreparedProfile(input: Parameters<NonNullable<ProviderOptions["launcher"]>["launch"]>[0], profile: string) {
  assert.equal(existsSync(join(input.extensionDirectory, "unlisted.txt")), false);
  assert.equal(readFileSync(join(input.extensionDirectory, "LICENSE"), "utf8"), "synthetic license fixture");
  assert.equal(readFileSync(join(input.extensionDirectory, "THIRD_PARTY_NOTICES.md"), "utf8"), "synthetic notices fixture");
  assert.equal(input.headless, false);
  assert.equal(input.viewport, null);
  const preferences = z.strictObject({ credentials_enable_service: z.boolean(), profile: z.strictObject({ password_manager_enabled: z.boolean() }) }).parse(JSON.parse(readFileSync(join(profile, "Default", "Preferences"), "utf8")));
  assert.equal(preferences.credentials_enable_service, false);
  assert.equal(preferences.profile.password_manager_enabled, false);
}

export function fakeOnboardingDuoFocus(platform: NodeJS.Platform, context: BrowserContext) {
  const relayTarget = platform === "win32" ? { platform: "win32" as const, processId: 72, windowHandle: "8192" }
    : { platform: "darwin" as const, processId: 72 };
  let osFocusCount = 0, capturedRelay = 0, returnedRelay = 0;
  let captureFailure: Error | undefined, focusFailure: Error | undefined, returnFailure: Error | undefined;
  const focus: NonNullable<ProviderOptions["focus"]> = {
    async captureRelay() { capturedRelay++; if (captureFailure) throw captureFailure; return relayTarget; },
    async show(owned) { assert.equal(owned, context); osFocusCount++; if (focusFailure) throw focusFailure; },
    async returnToRelay(target) { assert.equal(target, relayTarget); returnedRelay++; if (returnFailure) throw returnFailure; },
  };
  return {
    focus, osFocuses: () => osFocusCount, relayCaptures: () => capturedRelay, relayReturns: () => returnedRelay,
    refuseCapture(error: Error) { captureFailure = error; },
    refuseFocus(error: Error) { focusFailure = error; },
    refuseReturn(error: Error) { returnFailure = error; },
  };
}
