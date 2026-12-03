import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserContext } from "playwright";
import { it, vi } from "vitest";
import type { DraftDuoAttempt, DraftDuoBrowserOwner } from "../../../../src/backend/profiles/onboarding-duo.js";
import { createProfileOnboardingDuoProvider } from "../../../../src/backend/runtime/browser/onboarding-duo-provider.js";
import { ProfileOnboardingStateSchema } from "../../../../src/models/profiles/public-profile.js";
import { SIGN_IN_PAGE_ORIGINS, signInPage } from "../../../../src/models/trust/failure.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { mockBrowserRootPort } from "../../../support/helpers/browser/browser-roots.js";

const FORM_PATH = "/tritON/profile/SAML2/Redirect/SSO";
const FORM_ORIGIN = SIGN_IN_PAGE_ORIGINS.find(origin => signInPage(origin + FORM_PATH).pagePath === FORM_PATH);
assert.ok(FORM_ORIGIN, "The UCSD sign-in form must have a registered origin");
const FORM = new URL(FORM_PATH, FORM_ORIGIN).href;
const DUO = "https://duosecurity.com/";

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "relay-duo-portal-")));
  const browserRoot = join(root, "browsers");
  mkdirSync(browserRoot, { mode: 0o700 });
  const clock = manualClock(new Date("2026-10-01T00:00:00Z"));
  const attempt: DraftDuoAttempt = {
    operationId: randomUUID(), profileId: randomUUID(), accountId: randomUUID(),
    generation: 1, attemptId: randomUUID(), method: "key", expiresAt: "2026-10-01T00:00:05.000Z",
  };
  const state = ProfileOnboardingStateSchema.parse({
    state: "onboarding", operationId: attempt.operationId, profileId: attempt.profileId, step: "duo",
    browser: { state: "open", generation: 1 },
    methods: { key: { state: "idle", ceremonyObserved: false, portalAccepted: false, operatorConfirmed: false, exactCredentialRequestObserved: false } },
  });
  const unexpected = (): never => { throw new Error("Unexpected Duo operation"); };
  const owner: DraftDuoBrowserOwner = {
    ...attempt, assertCurrent() {}, reportEvent() {}, readState: () => state,
    start: unexpected, cancel: unexpected, confirm: unexpected,
  };
  let landing = FORM;
  const portalPages: BrowserPage[] = [];
  const replies: unknown[] = [];
  const focusedUrls: string[] = [];
  const manualWaits: BrowserPage[] = [];
  let browserPoll = Promise.withResolvers<{ id: string; kind: "portal" } | null>();
  const attemptPoll = Promise.withResolvers<null>();

  class BrowserPage extends EventEmitter {
    #closed = false;
    #formReady = false;
    constructor(private href: string) { super(); }
    url() {
      if (this.#formReady) {
        this.#formReady = false;
        manualWaits.push(this);
      }
      return this.href;
    }
    async goto(url: string) {
      this.href = url;
      if (new URL(url).protocol === "https:") {
        this.href = landing;
        portalPages.push(this);
      }
    }
    async waitForURL(matcher: (url: URL) => boolean) { assert.ok(matcher(new URL(this.href))); }
    async waitForFunction() { return { dispose: async () => { this.#formReady = true; } }; }
    async waitForLoadState() {}
    isClosed() { return this.#closed; }
    async close() { this.#closed = true; this.emit("close"); }
  }
  const worker = {
    on() {},
    url: () => "chrome-extension://owned-extension/src/relay-background.js",
    async evaluate(_fn: unknown, { method, args }: { method: string; args: readonly unknown[] }) {
      switch (method) {
        case "browserInstall":
        case "browserPage": {
          const url = method === "browserInstall" ? `about:blank#relay-target=${String(args[0])}` : String(args[0]);
          const page = new BrowserPage(url);
          pages.push(page);
          context.emit("page", page);
          return { tabId: pages.length, windowId: 1, url };
        }
        case "browserSelect":
        case "browserFocus":
        case "install": return;
        case "browserNext": {
          const request = await browserPoll.promise;
          browserPoll = Promise.withResolvers();
          return request;
        }
        case "browserReply": replies.push(args[1]); return;
        case "browserStop": browserPoll.resolve(null); return;
        case "next": return attemptPoll.promise;
        case "stop": attemptPoll.resolve(null); return;
        default: return unexpected();
      }
    },
  };
  const pages: BrowserPage[] = [];
  const context = Object.assign(new EventEmitter(), {
    pages: () => pages.filter(page => !page.isClosed()), serviceWorkers: () => [worker],
    waitForEvent: () => new Promise<BrowserPage>(resolve => context.once("page", resolve)),
    async close() { context.emit("close"); },
  });
  const provider = createProfileOnboardingDuoProvider({
    browserRoots: mockBrowserRootPort().browserRoots, browserRoot, extensionDirectory: realpathSync("fast-duo"),
    clock, closeProofMs: 1000,
    focus: { async captureRelay() { return undefined; }, async show(_context, page) { focusedUrls.push(page.url()); }, returnToRelay: unexpected },
    launcher: { async launch() { return context as unknown as BrowserContext; } },
  });
  return {
    root, provider, owner, attempt, clock, replies, portalPages, manualWaits, focusedUrls,
    start: () => provider.start(attempt, unexpected, unexpected),
    openFromSetup: () => browserPoll.resolve({ id: randomUUID(), kind: "portal" }),
    landAtDuo: () => { landing = DUO; },
  };
}

it.each(["closed", "replaced"] as const)("releases the manual sign-in wait when its portal page is %s", async change => {
  const w = fixture();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await w.provider.showBrowser(w.owner);
    await w.start();
    w.openFromSetup();
    await vi.advanceTimersByTimeAsync(0);
    const [original] = w.portalPages;
    assert.ok(original);
    assert.deepEqual(w.manualWaits, [original]);
    assert.deepEqual(w.replies, []);

    await original.close();
    assert.equal(original.url(), FORM);
    if (change === "replaced") {
      w.landAtDuo();
      await w.provider.openPortal(w.owner);
      assert.equal(w.portalPages.length, 2);
    }

    await vi.advanceTimersByTimeAsync(20);
    assert.deepEqual(w.replies, [{ ok: false }], "the original setup request must settle before the attempt expires");

    if (change === "closed") {
      w.openFromSetup();
      await vi.advanceTimersByTimeAsync(0);
      const replacement = w.portalPages[1];
      assert.ok(replacement && replacement !== original);
      assert.deepEqual(w.manualWaits, [original, replacement]);
      w.clock.setWall(new Date(w.attempt.expiresAt));
      await vi.advanceTimersByTimeAsync(20);
      assert.deepEqual(w.replies, [{ ok: false }, { ok: false, portalFailure: "sign-in" }]);
    } else {
      assert.equal(w.focusedUrls.filter(url => url === DUO).length, 1);
    }
  } finally {
    try {
      const stopped = w.provider.stop();
      await vi.advanceTimersByTimeAsync(20);
      await stopped;
    } finally {
      vi.useRealTimers();
      rmSync(w.root, { recursive: true, force: true });
    }
  }
});
