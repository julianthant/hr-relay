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
import { DuoReenrolStateSchema } from "../../../../src/models/profiles/public-profile.js";
import { SIGN_IN_PAGE_ORIGINS, signInPage } from "../../../../src/models/trust/failure.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { mockBrowserRootPort } from "../../../support/helpers/browser/browser-roots.js";

const FORM_PATH = "/tritON/profile/SAML2/Redirect/SSO";
const formOrigin = SIGN_IN_PAGE_ORIGINS.find(origin => signInPage(origin + FORM_PATH).pagePath === FORM_PATH);
assert.ok(formOrigin);
const SIGN_IN = new URL(FORM_PATH, formOrigin).href;
const DUO = "https://duosecurity.com/";

class SetupPage extends EventEmitter {
  #closed = false;
  readonly checkForm = vi.fn(async () => ({ dispose: async () => undefined }));

  constructor(private href: string) { super(); }
  url() { return this.href; }
  async goto(url: string) { this.href = new URL(url).protocol === "https:" ? SIGN_IN : url; }
  finishSignIn() { this.href = DUO; }
  async waitForURL(matches: (url: URL) => boolean) { assert.ok(matches(new URL(this.href))); }
  async waitForLoadState() {}
  waitForFunction() { return this.checkForm(); }
  isClosed() { return this.#closed; }
  async close() { this.#closed = true; this.emit("close"); }
}

function browserFixture() {
  const pages: SetupPage[] = [];
  const setupPoll = Promise.withResolvers<null>();
  const attemptPoll = Promise.withResolvers<null>();
  const installs = vi.fn();
  const arm = vi.fn();
  const events = new EventEmitter();
  const worker = {
    on() {},
    url: () => "chrome-extension://owned-extension/src/relay-background.js",
    async evaluate(_callback: unknown, { method, args }: { method: string; args: readonly unknown[] }) {
      switch (method) {
        case "browserInstall":
          installs(args[1]);
          return addPage(`about:blank#relay-target=${String(args[0])}`);
        case "browserPage": return addPage(String(args[0]));
        case "browserSelect":
        case "browserFocus": return;
        case "install": arm(); return;
        case "browserNext": return setupPoll.promise;
        case "next": return attemptPoll.promise;
        case "browserStop": setupPoll.resolve(null); return;
        case "stop": attemptPoll.resolve(null); return;
        default: throw new Error(`Unexpected browser worker method ${method}`);
      }
    },
  };
  function addPage(url: string) {
    const page = new SetupPage(url);
    pages.push(page);
    events.emit("page", page);
    return { tabId: pages.length, windowId: 1, url };
  }
  const context = Object.assign(events, {
    pages: () => pages.filter(page => !page.isClosed()),
    serviceWorkers: () => [worker],
    waitForEvent: () => new Promise<SetupPage>(resolve => events.once("page", resolve)),
    async close() { events.emit("close"); },
  }) as unknown as BrowserContext;
  return { context, pages, installs, arm };
}

it("requires manual UCSD sign-in for re-enrolment even when the copy has credentials", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "relay-copy-duo-")));
  const browserRoot = join(root, "browsers");
  mkdirSync(browserRoot, { mode: 0o700 });
  const clock = manualClock(new Date("2026-10-01T00:00:00Z"));
  const attempt: DraftDuoAttempt = {
    operationId: randomUUID(), profileId: randomUUID(), accountId: randomUUID(),
    generation: 1, attemptId: randomUUID(), method: "key", expiresAt: "2026-10-01T00:10:00.000Z",
  };
  const state = DuoReenrolStateSchema.parse({
    state: "duo-reenrol", operationId: attempt.operationId, profileId: attempt.profileId, step: "duo",
    browser: { state: "open", generation: 1 },
    methods: { key: { state: "idle", ceremonyObserved: false, portalAccepted: false, operatorConfirmed: false, exactCredentialRequestObserved: false } },
  });
  const unexpected = (): never => { throw new Error("Unexpected Duo operation"); };
  const automaticStart = vi.fn(unexpected);
  const owner: DraftDuoBrowserOwner = {
    ...attempt, assertCurrent() {}, reportEvent() {}, readState: () => state,
    start: automaticStart, cancel: unexpected, confirm: unexpected,
  };
  const credentials = vi.fn(unexpected), phone = vi.fn(unexpected), screens = vi.fn();
  const { context, pages, installs, arm } = browserFixture();
  const focus = vi.fn();
  const provider = createProfileOnboardingDuoProvider({
    browserRoots: mockBrowserRootPort().browserRoots, browserRoot, extensionDirectory: realpathSync("fast-duo"), clock, closeProofMs: 1000,
    copySignin: { profile: "development", credentials, phone, screens },
    focus: { async captureRelay() { return undefined; }, async show(_context, page) { focus(page.url()); }, returnToRelay: unexpected },
    launcher: { async launch(input) { return input.nativeOnly ? browserFixture().context : context; } },
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await provider.showBrowser(owner);
    assert.deepEqual(installs.mock.calls, [[false]]);
    await provider.start(attempt, unexpected, unexpected);
    assert.equal(arm.mock.calls.length, 1);

    const settled = vi.fn();
    const opening = provider.openPortal(owner);
    void opening.then(settled, settled);
    await vi.advanceTimersByTimeAsync(0);
    const portal = pages.at(-1);
    assert.ok(portal);
    assert.equal(portal.url(), SIGN_IN);
    assert.equal(portal.checkForm.mock.calls.length, 1);
    assert.equal(settled.mock.calls.length, 0);

    portal.finishSignIn();
    await vi.advanceTimersByTimeAsync(20);
    await opening;
    assert.deepEqual(focus.mock.calls.at(-1), [DUO]);
    assert.equal(credentials.mock.calls.length, 0);
    assert.equal(phone.mock.calls.length, 0);
    assert.equal(screens.mock.calls.length, 0);
    assert.equal(automaticStart.mock.calls.length, 0);
  } finally {
    try {
      const stopped = provider.stop();
      await vi.advanceTimersByTimeAsync(20);
      await stopped;
    } finally {
      vi.useRealTimers();
      rmSync(root, { recursive: true, force: true });
    }
  }
});
