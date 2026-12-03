import { AuthoritySourceClosureUnprovedError, createBrowserSourceRecovery } from "../../../../src/backend/storage/source-closure.js";
import { composeDashboardApplication } from "../../../../src/backend/app/composition/dashboard/compose.js";
import { PublicProfileStateSchema } from "../../../../src/models/profiles/public-profile.js";
import { createDuoBrowserFocus } from "../../../../src/backend/runtime/browser/native-browser-focus.js";
import { stageFastDuoExtension } from "../../../../src/backend/runtime/browser/fast-duo-extension.js";
import { PROFILE_ENROLLMENT_EXTENSION_MODE } from "../../../../src/models/config/duo-credential-store.js";
import { createBrowserRoots } from "../../../../src/backend/storage/browser-roots.js";
import { DEFAULT_BROWSER_LAUNCHER, type OwnedBrowserProcess } from "../../../../src/backend/runtime/browser/native-browser.js";
import { captureFullPage, FullPageCaptureRefusedError } from "../../../../src/backend/runtime/browser/full-page-capture.js";
import { holdNativeViewport } from "../../../../src/backend/runtime/browser/native-viewport.js";
import { runtimeLifetimeLock } from "../../../support/helpers/backend/runtime-lifetime.js";
import { withFixtureUcpath } from "../../../support/helpers/admission-fixture.js";
import { createCanonicalCredentials } from "../../../../src/backend/storage/configuration/canonical-credential-store.js";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "@playwright/test";
import { chromium, type BrowserContext } from "playwright";
import { PNG } from "pngjs";
import { beforeAll, it } from "vitest";
import { z } from "zod";
import { createProfileOnboardingDuoProvider, duoScreenSnapshot, ProfileOnboardingDuoProviderError } from "../../../../src/backend/runtime/browser/onboarding-duo-provider.js";
import type { DraftDuoBrowserOwner } from "../../../../src/backend/profiles/onboarding-duo.js";
import { systemClock } from "../../../../src/rules/time/clock.js";
import { acquireEntrypointAdmission } from "../../../../src/backend/storage/admission/bootstrap-admission.js";
import { composeProfileRuntime } from "../../../../src/backend/app/composition/profile-runtime.js";
import { RuntimeCustodyUncertainError } from "../../../../src/backend/storage/maintenance/startup-person-stores.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { SignUpOperationSchema } from "../../../../src/models/profiles/profile.js";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { assertChildFrameCaptureMasks } from "../../../support/helpers/browser/full-page-capture.js";
const SSO = "https://a5.ucsd.edu/tritON/profile/SAML2/Redirect/SSO";
const FORM = `<!doctype html><form action="${SSO}" method="post"><label for="ssousername">Username</label><input id="ssousername" name="username"><label for="ssopassword">Password</label><input id="ssopassword" name="password" type="password"><button name="_eventId_proceed">Sign in</button></form>`;

// Warm the owned Chromium launch path before the provider's 5 s launch window.
beforeAll(async () => {
  const profileDirectory = realpathSync(mkdtempSync(join(tmpdir(), "onboarding-warm-")));
  const extensionDirectory = join(profileDirectory, "relay-extension");
  let owned: OwnedBrowserProcess | undefined;
  let context: BrowserContext | undefined;
  try {
    stageFastDuoExtension(realpathSync("fast-duo"), extensionDirectory, PROFILE_ENROLLMENT_EXTENSION_MODE);
    context = await DEFAULT_BROWSER_LAUNCHER.launch({
      profileDirectory, extensionDirectory, headless: true, acceptDownloads: false,
      downloadsPath: profileDirectory, viewport: null, timeoutMs: 15_000, ownedProcess: process => { owned = process; },
    });
    assert.ok(owned);
    const worker = context.serviceWorkers().find(worker => worker.url().endsWith("/src/relay-background.js"))
      ?? await context.waitForEvent("serviceworker", { predicate: worker => worker.url().endsWith("/src/relay-background.js"), timeout: 5000 });
    assert.ok(worker);
  } finally {
    await owned?.stop(5000, context === undefined ? undefined : true);
    rmSync(profileDirectory, { recursive: true, force: true });
  }
});

for (const pendingClose of [false, true]) it(pendingClose
  ? "real synthetic MV3 pending software-key attempt retains UNKNOWN across whole-window closure and reopen"
  : "real Relay UI and private draft log in once in a separate same-window Duo tab and keep method attempts separate", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "onboarding-launch-")));
  for (const file of ["package.json", "package-lock.json"]) copyFileSync(file, join(root, file));
  const lifetime = await runtimeLifetimeLock();
  const machine = acquireEntrypointAdmission(root, "exclusive", lifetime);
  const browserRoot = join(machine.stateRoot, "browsers", "onboarding"); mkdirSync(browserRoot, { recursive: true, mode: 0o700 });
  const processLockRoot = join(root, rebuildRuntimeIsolation.processLockRoot); mkdirSync(processLockRoot, { recursive: true, mode: 0o700 });
  let context: BrowserContext | undefined, launches = 0, submissions = 0, nativeProbes = 0, nativeClosures = 0;
  const nativeContexts = new Set<BrowserContext>();
  let owner: DraftDuoBrowserOwner | undefined;
  const provider = createProfileOnboardingDuoProvider({ focus: { async captureRelay() { return undefined; }, async show() {}, async returnToRelay() { throw new Error("unexpected native Return"); } }, browserRoots: createBrowserRoots(machine), browserRoot, extensionDirectory: realpathSync(join(process.cwd(), "fast-duo")), clock: systemClock, closeProofMs: 5000,
    launcher: { async launch(input) {
      if (input.nativeOnly === true) {
        assert.equal(input.headless, true); assert.equal(input.extensionDirectory, ""); assert.equal(input.acceptDownloads, false);
        nativeProbes++;
        const probe = await DEFAULT_BROWSER_LAUNCHER.launch(input); nativeContexts.add(probe);
        probe.once("close", () => { nativeClosures++; nativeContexts.delete(probe); });
        return probe;
      }
      launches++; assert.equal(input.headless, false);
      // Full Chromium exercises the synthetic extension UI without a desktop session.
      context = await DEFAULT_BROWSER_LAUNCHER.launch({ ...input, headless: true });
      await context.route("https://**/*", async route => {
        const request = route.request();
        if (request.url().startsWith("chrome-extension://")) await route.continue();
        else if (request.method() === "POST" && request.url() === SSO) { submissions++; await route.abort(); }
        else if (request.url() === "https://duo.ucsd.edu/") await route.fulfill({ contentType: "text/html", body: `<script>location.replace(${JSON.stringify(SSO)})</script>` });
        else if (request.url() === "https://duo.ucsd.edu/devices") await route.fulfill({ contentType: "text/html", body: "<h1>Duo device management</h1>" });
        else if (request.url() === SSO) await route.fulfill({ contentType: "text/html", body: FORM });
        else await route.abort();
      });
      const focusWorker = context.serviceWorkers().find(worker => worker.url().endsWith("/src/relay-background.js"))
        ?? await context.waitForEvent("serviceworker", { predicate: worker => worker.url().endsWith("/src/relay-background.js"), timeout: 5000 });
      await focusWorker.evaluate("globalThis.relayFocusCalls = []; const originalWindowUpdate = chrome.windows.update.bind(chrome.windows); chrome.windows.update = async (windowId, options) => { relayFocusCalls.push({ windowId, focused: options.focused }); return originalWindowUpdate(windowId, options); };");
      await focusWorker.evaluate(`globalThis.relayCreatedTabs = [];
        const createWindow = chrome.windows.create.bind(chrome.windows), createTab = chrome.tabs.create.bind(chrome.tabs);
        chrome.windows.create = async options => { const window = await createWindow(options); for (const tab of window.tabs) relayCreatedTabs.push({ id: tab.id, windowId: window.id }); return window; };
        chrome.tabs.create = async options => { const tab = await createTab(options); relayCreatedTabs.push({ id: tab.id, windowId: tab.windowId, requestedUrl: options.url }); return tab; };`);
      return context;
    } },
  });
  const profile = composeProfileRuntime({ admission: machine,  hostFacts: { primaryDisplay: null }, clock: systemClock,
    onboardingDuo: { ...provider, async showBrowser(draft) {
      owner = draft;
      await provider.showBrowser(draft);
    } } });
  const draft = profile.storage.session.signUp(withFixtureUcpath({ firstName: "Synthetic", lastName: "Operator", email: "synthetic-user@ucsd.edu", password: "synthetic-password", createdAt: systemClock.now().toISOString() }));
  assert.equal(draft.state, "onboarding"); if (draft.state !== "onboarding") throw new Error("fixture draft required");
  const read = () => profile.storage.session.readOnboarding(draft.token, draft.operationId);
  const finishManualSignIn = async (action: Promise<unknown>): Promise<void> => {
    await expect.poll(() => context?.pages().find(page => page.url() === SSO)).toBeTruthy();
    const form = context?.pages().find(page => page.url() === SSO);
    assert.ok(form);
    await expect(form.locator("#ssopassword")).toBeVisible();
    assert.equal(await form.locator("#ssousername").inputValue(), "");
    assert.equal(await form.locator("#ssopassword").inputValue(), "");
    assert.equal(submissions, 0);
    await form.waitForTimeout(200);
    await form.goto("https://duo.ucsd.edu/devices");
    await action;
  };
  let failure: unknown;
  try {
    await profile.storage.session.showOnboardingBrowser(draft.token, draft.operationId);
    assert.ok(context);
    assert.equal(launches, 1); assert.equal(context.pages().length, 1); assert.equal(submissions, 0); assert.equal(read().methods.key.state, "idle");
    const focusWorker = context.serviceWorkers().find(worker => worker.url().endsWith("/src/relay-background.js")); assert.ok(focusWorker);
    const focusCalls = () => focusWorker.evaluate("globalThis.relayFocusCalls").then(value => z.array(z.strictObject({ windowId: z.number().int(), focused: z.literal(true) })).parse(value));
    assert.equal((await focusCalls()).length, 1);
    let setup = context.pages()[0]; assert.ok(setup);
    assert.match(setup.url(), /^chrome-extension:\/\/[^/]+\/src\/options\.html$/);
    await expect(setup.locator("#editorTitle")).toHaveText("Set up Security key");
    await expect(setup.getByRole("heading", { name: "Relay sign-in method", exact: true })).toBeVisible();
    await expect(setup.locator(".brand small")).toHaveText("Relay sign-in setup");
    await expect(setup.locator("footer")).toHaveCount(0);
    await profile.storage.session.showOnboardingBrowser(draft.token, draft.operationId); assert.equal(launches, 1);
    assert.equal((await focusCalls()).length, 2);
    await finishManualSignIn(setup.getByRole("button", { name: "Set up Security key", exact: true }).click());
    await expect(setup.getByRole("button", { name: "Show Duo", exact: true })).toBeEnabled();
    assert.equal(context.pages().length, 2);
    const portal = context.pages().find(page => page !== setup); assert.ok(portal);
    const worker = context.serviceWorkers().find(worker => worker.url().endsWith("/src/relay-background.js")); assert.ok(worker);
    const tabIdentity = z.object({ id: z.number().int(), windowId: z.number().int() });
    const windows = z.array(z.object({ id: z.number().int(), type: z.literal("normal"), tabs: z.array(tabIdentity) }))
      .parse(await worker.evaluate("chrome.windows.getAll({ populate: true })"));
    assert.equal(windows.length, 1); const window = windows[0]; assert.ok(window);
    assert.equal(window.tabs.length, 2); assert.ok(window.tabs.every(tab => tab.windowId === window.id));
    const createdTabs = z.array(tabIdentity).parse(await worker.evaluate("globalThis.relayCreatedTabs"));
    assert.equal(createdTabs.length, 2); assert.deepEqual(window.tabs, createdTabs);
    assert.equal(new Set(window.tabs.map(tab => tab.id)).size, 2);
    await expect(portal.getByRole("heading", { name: "Duo device management" })).toBeVisible();
    assert.equal(portal.url(), "https://duo.ucsd.edu/devices"); assert.equal(submissions, 0); assert.equal(read().methods.key.state, "pending");
    await profile.storage.session.showOnboardingBrowser(draft.token, draft.operationId);
    assert.equal(await worker.evaluate("chrome.tabs.query({ active: true }).then(tabs => tabs[0].id)"), createdTabs[0].id);
    await setup.getByRole("button", { name: "Cancel setup", exact: true }).click();
    await expect(setup.getByRole("button", { name: "Set up Security key", exact: true })).toBeEnabled();
    assert.equal(read().methods.key.state, "idle");
    await context.route("https://duo.ucsd.edu/devices", route => route.fulfill({ contentType: "text/html", body: "<h1>Duo device management</h1>" }));
    await portal.goto("https://duo.ucsd.edu/devices");
    await profile.storage.session.openOnboardingPortal(draft.token, draft.operationId); assert.equal(context.pages().length, 2);
    assert.equal(portal.url(), "https://duo.ucsd.edu/devices"); assert.equal(submissions, 0);
    await profile.storage.session.showOnboardingBrowser(draft.token, draft.operationId);
    await setup.locator('.relay-method-card[data-method="key"]').click();
    await setup.getByRole("button", { name: "Set up Security key", exact: true }).click();
    await expect(setup.getByRole("button", { name: "Cancel setup", exact: true })).toBeEnabled();
    assert.equal(read().methods.key.state, "pending");
    await profile.storage.session.showOnboardingBrowser(draft.token, draft.operationId);
    await setup.getByRole("button", { name: "Cancel setup", exact: true }).click();
    await expect(setup.getByRole("button", { name: "Set up Security key", exact: true })).toBeEnabled();
    assert.equal(read().methods.key.state, "idle");
    assert.equal(launches, 1); assert.equal(submissions, 0);
    await context.route("https://foreign.invalid/**", route => route.fulfill({ contentType: "text/html", body: "Foreign page" }));
    await portal.goto("https://foreign.invalid/");
    await assert.rejects(profile.storage.session.openOnboardingPortal(draft.token, draft.operationId));
    assert.equal(submissions, 0); assert.equal(context.pages().length, 2);
    await setup.getByRole("button", { name: "Set up Security key", exact: true }).click();
    const portalFailure = "Relay could not trust this Duo page. Do not enter your password. Close the Duo tab, then try Show Duo again.";
    await expect(setup.locator("#message")).toHaveText(portalFailure);
    assert.equal(submissions, 0);
    await setup.evaluate(() => new Promise<void>(resolve => {
      const list = document.getElementById("accountList"); if (!list) throw new Error("fixture method list missing");
      const observer = new MutationObserver(() => { observer.disconnect(); resolve(); });
      observer.observe(list, { childList: true });
    }));
    await expect(setup.locator("#message")).toHaveText(portalFailure);
    await setup.getByRole("button", { name: "Cancel setup", exact: true }).click();
    await expect(setup.getByRole("button", { name: "Set up Security key", exact: true })).toBeEnabled();
    const methodsBeforeReopen = read().methods;
    await setup.close();
    await Promise.all([profile.storage.session.showOnboardingBrowser(draft.token, draft.operationId), profile.storage.session.showOnboardingBrowser(draft.token, draft.operationId)]);
    assert.equal(launches, 1); assert.equal(context.pages().length, 2);
    expect(await worker.evaluate("relayCreatedTabs.slice(2).map(tab => tab.requestedUrl)")).toEqual([expect.stringMatching(/^about:blank#relay-target=[\da-f-]{36}$/u)]);
    setup = context.pages().find(page => page !== portal)!; assert.ok(setup);
    await expect(setup.getByRole("heading", { name: "Relay sign-in method", exact: true })).toBeVisible();
    assert.equal(submissions, 0); assert.deepEqual(read().methods, methodsBeforeReopen);
    await context.close();
    await profile.storage.session.showOnboardingBrowser(draft.token, draft.operationId);
    assert.equal(launches, 2); assert.equal(context.pages().length, 1);
    assert.equal(submissions, 0); assert.deepEqual(read().methods, methodsBeforeReopen);
    await expect(context.pages()[0].getByRole("heading", { name: "Relay sign-in method", exact: true })).toBeVisible();
    if (pendingClose) {
      setup = context.pages()[0];
      await setup.locator('.relay-method-card[data-method="key"]').click();
      await finishManualSignIn(setup.getByRole("button", { name: "Set up Security key", exact: true }).click());
      await expect(setup.getByRole("button", { name: "Cancel setup", exact: true })).toBeEnabled();
      assert.equal(read().methods.key.state, "pending");
      await context.route("https://synthetic.duosecurity.com/**", route => route.fulfill({ contentType: "text/html",
        body: "<!doctype html><body>Signed in as: synthetic-user@ucsd.edu</body>" }));
      const capture = context.pages().find(page => page !== setup); assert.ok(capture);
      await capture.goto("https://synthetic.duosecurity.com/");
      const authenticator = await context.newCDPSession(capture);
      await authenticator.send("WebAuthn.enable");
      const { authenticatorId } = await authenticator.send("WebAuthn.addVirtualAuthenticator", { options: { protocol: "ctap2", transport: "usb",
        hasResidentKey: false, hasUserVerification: false, automaticPresenceSimulation: true } });
      await capture.evaluate(async () => {
        const credential = await navigator.credentials.create({ publicKey: {
          challenge: new TextEncoder().encode("synthetic-pending-close"), rp: { id: "duosecurity.com", name: "Synthetic Duo" },
          user: { id: new TextEncoder().encode("synthetic-user"), name: "synthetic-user@ucsd.edu", displayName: "Synthetic Operator" },
          pubKeyCredParams: [{ type: "public-key", alg: -7 }],
          authenticatorSelection: { authenticatorAttachment: "cross-platform", userVerification: "discouraged" },
        } });
        if (!credential) throw new Error("synthetic software credential absent");
      });
      assert.deepEqual((await authenticator.send("WebAuthn.getCredentials", { authenticatorId })).credentials, []);
      const captured = read().methods.key;
      assert.equal(captured.state, "pending"); assert.equal(captured.ceremonyObserved, true);
      assert.equal(captured.portalAccepted, false); assert.equal(captured.operatorConfirmed, false);
      assert.equal(captured.exactCredentialRequestObserved, false);
      await context.close();
      await profile.storage.session.showOnboardingBrowser(draft.token, draft.operationId);
      assert.equal(launches, 3); assert.equal(context.pages().length, 1);
      const retained = read().methods.key;
      assert.equal(retained.state, "unknown"); assert.equal(retained.attemptId, captured.attemptId);
      const operation = SignUpOperationSchema.parse(JSON.parse(readFileSync(join(machine.stateRoot, "machine", "operations", `${draft.operationId}.json`), "utf8")));
      assert.deepEqual(operation.onboarding?.attempts.find(entry => entry.attemptId === captured.attemptId)?.failure, { kind: "unknown", causeTag: "browser-lifetime" });
      const debugAdmission = machine.admitProfile(draft.profileId);
      try {
        AuthorityDatabase.withProfileOnboardingTimeline(debugAdmission, systemClock, repository => {
          const events = repository.debugPage({ after: 0, through: repository.debugHighWaterMark(), limit: 500 });
          const failure = events.find(entry => entry.payload.kind === "debug" && entry.payload.event.correlationId === captured.attemptId);
          assert.ok(failure); assert.equal(failure.payload.kind, "debug");
          if (failure.payload.kind !== "debug") throw new Error("onboarding debug event missing");
          assert.equal(failure.payload.event.category, "duo"); assert.equal(failure.payload.event.phase, "failed");
          assert.equal(failure.payload.event.pinned, true);
          assert.deepEqual(JSON.parse(failure.payload.event.message ?? ""), { method: "key", kind: "unknown", causeTag: "browser-lifetime" });
          assert.doesNotMatch(JSON.stringify(events), /synthetic-password|synthetic-user@ucsd.edu|privateKey|stack/);
        });
      } finally { debugAdmission.release(); }
      assert.equal(retained.ceremonyObserved, true); assert.equal(retained.portalAccepted, false);
      assert.equal(retained.operatorConfirmed, false); assert.equal(retained.exactCredentialRequestObserved, false);
      assert.equal(submissions, 0);
      await expect(context.pages()[0].locator("#accountList")).toContainText("Not confirmed");
      assert.equal(read().methods.key.state, "unknown"); assert.equal(read().methods.key.attemptId, captured.attemptId); assert.equal(launches, 3);
    }
    assert.deepEqual(await profile.storage.session.cancelOnboarding(draft.token, draft.operationId), { state: "signed-out" });
    assert.ok(owner); const stale = owner; assert.throws(() => stale.assertCurrent());
    assert.equal(machine.readProfileRegistry().profiles.length, 0);
    assert.equal(launches, pendingClose ? 3 : 2); assert.equal(nativeProbes, launches);
    assert.equal(nativeClosures, nativeProbes); assert.equal(nativeContexts.size, 0);
  } catch (error) {
    failure = error;
    if (context && !context.isClosed()) failure = new Error(`onboarding native boundary: ${JSON.stringify({ submissions, pages: context.pages().map(page => page.url()) })}`, { cause: error });
  }
  try { await profile.logout.close(); }
  catch (error) { failure = failure === undefined ? error : new AggregateError([failure, error], "onboarding fixture and cleanup failed"); }
  try { await context?.close(); }
  catch (error) { failure = failure === undefined ? error : new AggregateError([failure, error], "onboarding browser cleanup failed"); }
  try { machine.release(); }
  catch (error) { failure = failure === undefined ? error : new AggregateError([failure, error], "onboarding admission cleanup failed"); }
  if (failure !== undefined) throw new Error("onboarding fixture failed", { cause: failure });
});

for (const scenario of ["software", "abort", "timeout"] as const) it(`real enrollment bridge: ${scenario}`, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "duo-enrollment-")));
  for (const file of ["package.json", "package-lock.json"]) copyFileSync(file, join(root, file));
  const machine = acquireEntrypointAdmission(root, "exclusive", await runtimeLifetimeLock());
  const browserRoot = join(machine.stateRoot, "browsers", "onboarding");
  mkdirSync(browserRoot, { recursive: true, mode: 0o700 });
  let context: BrowserContext | undefined;
  const provider = createProfileOnboardingDuoProvider({ focus: { async captureRelay() { return undefined; }, async show() {}, async returnToRelay() { throw new Error("unexpected native Return"); } }, browserRoots: createBrowserRoots(machine), browserRoot,
    extensionDirectory: realpathSync("fast-duo"), clock: systemClock, closeProofMs: 5000, platform: "win32",
    launcher: { async launch(input) {
      if (input.nativeOnly) return DEFAULT_BROWSER_LAUNCHER.launch(input);
      context = await DEFAULT_BROWSER_LAUNCHER.launch({ ...input, headless: true });
      await context.route("https://enrollment.duosecurity.com/**", route => route.fulfill({ contentType: "text/html",
        body: scenario === "software" ? "<!doctype html><body>Signed in as: synthetic-enrollment@ucsd.edu</body>" : "<!doctype html><body>Duo device management</body>" }));
      return context;
    } },
  });
  const profile = composeProfileRuntime({ admission: machine, hostFacts: { primaryDisplay: null }, clock: systemClock, onboardingDuo: provider });
  const draft = profile.storage.session.signUp(withFixtureUcpath({ firstName: "Synthetic", lastName: "Enrollment", email: "synthetic-enrollment@ucsd.edu",
    password: "synthetic-enrollment-password", createdAt: systemClock.now().toISOString() }));
  assert.equal(draft.state, "onboarding");
  if (draft.state !== "onboarding") throw new Error("synthetic draft missing");
  let failure: unknown, finished = false;
  try {
    await profile.storage.session.showOnboardingBrowser(draft.token, draft.operationId);
    assert.ok(context);
    const page = await context.newPage();
    await page.goto("https://enrollment.duosecurity.com/");
    await profile.storage.session.startOnboardingDuo(draft.token, draft.operationId, "key");
    await page.bringToFront();
    assert.equal(await page.evaluate(() => document.hasFocus()), true);
    const outcome = await page.evaluate(async scenario => {
      const controller = new AbortController();
      if (scenario === "abort") window.addEventListener("message", event => {
        const message: unknown = event.data;
        if (event.source === window && typeof message === "object" && message !== null
          && "type" in message && message.type === "RELAY_DUO_REQUEST" && "operation" in message && message.operation === "DUO_AUTOPILOT_ENROLL") controller.abort();
      }, { once: true });
      try {
        const credential = await navigator.credentials.create({ signal: controller.signal, publicKey: {
          rp: { id: "duosecurity.com", name: "Duo Security" },
          challenge: new TextEncoder().encode("synthetic-enrollment-challenge"),
          user: { id: new TextEncoder().encode("synthetic-handle"), name: "synthetic-enrollment@ucsd.edu", displayName: "Synthetic Enrollment" },
          pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -257 }],
          excludeCredentials: [{ type: "public-key", id: new Uint8Array([8, 9]), transports: ["usb"] }],
          authenticatorSelection: { authenticatorAttachment: "cross-platform",
            residentKey: "discouraged", requireResidentKey: false, userVerification: "discouraged" },
          attestation: "direct", timeout: scenario === "timeout" ? 1 : 10000,
        } });
        if (!(credential instanceof PublicKeyCredential)) throw new Error("credential missing");
        return { state: "created", attachment: credential.authenticatorAttachment };
      } catch (error) {
        return { state: "failed", name: error instanceof Error ? error.name : "unknown" };
      }
    }, scenario);
    if (scenario === "abort" || scenario === "timeout") {
      assert.equal(outcome.state, "failed");
      assert.equal(outcome.name, scenario === "abort" ? "AbortError" : "NotAllowedError");
      await expect.poll(() => SignUpOperationSchema.parse(JSON.parse(readFileSync(join(machine.stateRoot, "machine", "operations", `${draft.operationId}.json`), "utf8"))).onboarding?.attempts[0]?.failure)
        .toEqual({ kind: "refused", causeTag: scenario === "abort" ? "aborted" : "timed-out" });
      const failed = profile.storage.session.readOnboarding(draft.token, draft.operationId).methods.key;
      assert.equal(failed.state, "idle");
      await profile.storage.session.startOnboardingDuo(draft.token, draft.operationId, "key");
      const restarted = profile.storage.session.readOnboarding(draft.token, draft.operationId).methods.key;
      assert.equal(restarted.state, "pending"); assert.notEqual(restarted.attemptId, failed.attemptId);
    } else {
      assert.deepEqual(outcome, { state: "created", attachment: "cross-platform" });
      const state = profile.storage.session.readOnboarding(draft.token, draft.operationId).methods.key;
      assert.equal(state.state, "pending"); assert.equal(state.ceremonyObserved, true); assert.equal(state.operatorConfirmed, false);
      await page.evaluate(heading => { const element = document.createElement("h2"); element.textContent = heading; document.body.append(element); },
        "Added security key (Relay Work Key (Laptop))");
      await expect.poll(() => profile.storage.session.readOnboarding(draft.token, draft.operationId).methods.key.state).toBe("complete");
      const done = profile.storage.session.readOnboarding(draft.token, draft.operationId).methods.key;
      assert.equal(done.portalAccepted, true); assert.equal(done.operatorConfirmed, false);
    }
    const debugAdmission = machine.admitProfile(draft.profileId);
    try {
      AuthorityDatabase.withProfileOnboardingTimeline(debugAdmission, systemClock, repository => {
        const events = repository.debugPage({ after: 0, through: repository.debugHighWaterMark(), limit: 500 });
        const reasons = events.flatMap(entry => entry.payload.kind === "debug" && entry.payload.event.category === "duo" ? [entry.payload.event.reason] : []);
        assert.ok(reasons.includes("intercepted"));
        if (scenario === "software") {
          for (const reason of ["forwarded", "backend-received", "replied"]) assert.ok(reasons.includes(reason), reason);
        } else assert.ok(reasons.includes(scenario === "abort" ? "aborted" : "timed-out"));
        assert.doesNotMatch(JSON.stringify(events), /synthetic-enrollment@ucsd.edu|synthetic-enrollment-password|synthetic-handle|synthetic-enrollment-challenge|privateKey|publicKey|stack/);
      });
    } finally { debugAdmission.release(); }
    if (scenario === "software") {
      const attemptId = profile.storage.session.readOnboarding(draft.token, draft.operationId).methods.key.attemptId;
      assert.ok(attemptId);
      const ready = profile.storage.session.confirmOnboardingDuo(draft.token, draft.operationId, "key", attemptId);
      assert.ok(ready.state === "onboarding" && ready.step === "ready");
      assert.equal(machine.readProfileRegistry().profiles.some(row => row.profileId === draft.profileId), false);
      const active = await profile.storage.session.completeOnboarding(draft.token, draft.operationId);
      finished = true;
      assert.equal(active.profileId, draft.profileId);
      assert.deepEqual(profile.storage.session.readDuoKeys(active.token).keys.map(key => key.name), ["Relay Work Key (Laptop)"]);
      assert.equal(machine.readProfileRegistry().profiles.filter(row => row.profileId === draft.profileId).length, 1);
      const owner = machine.admitProfile(draft.profileId);
      let stored: unknown;
      try { stored = createCanonicalCredentials(owner).readRecord("duo")?.value; } finally { owner.release(); }
      const rows = z.strictObject({ credentials: z.array(z.looseObject({ state: z.string(), authenticator: z.looseObject({ transport: z.string() }).optional() })) })
        .parse(stored).credentials;
      assert.deepEqual(rows.map(row => [row.state, row.authenticator?.transport]), [["ready", "usb"]]);
    }
  } catch (error) {
    failure = error;
    try {
      const debugAdmission = machine.admitProfile(draft.profileId);
      try {
        AuthorityDatabase.withProfileOnboardingTimeline(debugAdmission, systemClock, repository => {
          const reasons = repository.debugPage({ after: 0, through: repository.debugHighWaterMark(), limit: 500 })
            .flatMap(entry => entry.payload.kind === "debug" && entry.payload.event.category === "duo" ? [entry.payload.event.reason] : []);
          failure = new Error(`enrollment fixture ${scenario}: ${reasons.join(", ")}`, { cause: error });
        });
      } finally { debugAdmission.release(); }
    } catch (diagnosticError) { failure = new AggregateError([error, diagnosticError], "enrollment fixture and diagnostics failed"); }
  }
  try {
    if (!finished && profile.storage.session.readOnboarding(draft.token, draft.operationId).methods.key.state === "unknown") {
      await assert.rejects(profile.logout.close(), error => error instanceof RuntimeCustodyUncertainError
        && error.errors.some(cause => cause instanceof AggregateError && cause.message === "profile-onboarding-custody-unproved"));
    } else await profile.logout.close();
  } catch (error) { failure = failure === undefined ? error : new AggregateError([failure, error], "enrollment fixture and profile cleanup failed"); }
  try { await context?.close(); }
  catch (error) { failure = failure === undefined ? error : new AggregateError([failure, error], "enrollment fixture and browser cleanup failed"); }
  try { machine.release(); }
  catch (error) { failure = failure === undefined ? error : new AggregateError([failure, error], "enrollment fixture and admission cleanup failed"); }
  if (failure !== undefined) throw new Error("enrollment fixture failed", { cause: failure });
});

it("copy enrollment clicks the owned Duo tab after arming and records the Fast Duo security-key receipt", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "copy-duo-enrollment-")));
  for (const file of ["package.json", "package-lock.json"]) copyFileSync(file, join(root, file));
  const machine = acquireEntrypointAdmission(root, "exclusive", await runtimeLifetimeLock());
  const browserRoot = join(machine.stateRoot, "browsers", "onboarding");
  mkdirSync(browserRoot, { recursive: true, mode: 0o700 });
  const portal = "https://copy-enrollment.duosecurity.com/";
  let context: BrowserContext | undefined;
  const provider = createProfileOnboardingDuoProvider({
    browserRoots: createBrowserRoots(machine), browserRoot, extensionDirectory: realpathSync("fast-duo"), clock: systemClock, closeProofMs: 5000, platform: "win32",
    focus: { async captureRelay() { return undefined; }, async show() {}, async returnToRelay() { throw new Error("unexpected native Return"); } },
    copySignin: { profile: "development", credentials() { throw new Error("unexpected SSO"); }, phone() { throw new Error("unexpected phone approval"); } },
    launcher: { async launch(input) {
      if (input.nativeOnly) return DEFAULT_BROWSER_LAUNCHER.launch(input);
      context = await DEFAULT_BROWSER_LAUNCHER.launch({ ...input, headless: true });
      await context.route("http*://**/*", async route => {
        const url = route.request().url();
        if (url === "https://duo.ucsd.edu/") await route.fulfill({ contentType: "text/html", body: `<script>location.replace(${JSON.stringify(portal)})</script>` });
        else if (url === portal) await route.fulfill({ contentType: "text/html", body: `<!doctype html>
          <main><button>Add a device</button></main><script>
          const wizard = document.querySelector('main');
          wizard.addEventListener('click', async ({target}) => {
            if (target.textContent === 'Add a device') {
              wizard.innerHTML = '<h1>Select an option</h1><button>Security key</button>';
            } else if (target.textContent === 'Security key') {
              wizard.innerHTML = '<h1>Set up your device</h1><button>Continue</button>';
            } else if (target.textContent === 'Continue') {
              wizard.textContent = 'Waiting for registration';
              const credential = await navigator.credentials.create({publicKey: {
                challenge: new TextEncoder().encode('synthetic-copy-enrollment-key'),
                rp: {id: 'duosecurity.com', name: 'Synthetic Duo'},
                user: {id: new TextEncoder().encode('synthetic-copy'), name: 'synthetic-copy@fixture-mail.example.org', displayName: 'Synthetic Copy'},
                pubKeyCredParams: [{type: 'public-key', alg: -7}], timeout: 5000,
                authenticatorSelection: {authenticatorAttachment: 'cross-platform', userVerification: 'discouraged'},
              }});
              if (!(credential instanceof PublicKeyCredential) || credential.authenticatorAttachment !== 'cross-platform') throw new Error('registration missing');
              wizard.innerHTML = '<h1>Added security key</h1><button>Done</button>';
            } else if (target.textContent === 'Done') {
              wizard.innerHTML = '<button>Add a device</button>';
            }
          });</script>` });
        else await route.abort();
      });
      return context;
    } },
  });
  const profile = composeProfileRuntime({ admission: machine, hostFacts: { primaryDisplay: null }, clock: systemClock, onboardingDuo: provider });
  let opening: ReturnType<typeof profile.storage.session.openOnboardingPortal> | undefined;
  try {
    const fields = { firstName: "Synthetic", lastName: "Copy", email: "synthetic-copy@fixture-mail.example.org", password: "synthetic-copy-password",
      ucpathUsername: "synthetic-copy@ucsd.edu", ucpathPassword: "synthetic-copy-ucpath-password", createdAt: systemClock.now().toISOString() };
    const draft = profile.storage.session.signUp(fields);
    if (draft.state !== "onboarding") throw new Error("fixture draft required");
    opening = profile.storage.session.openOnboardingPortal(draft.token, draft.operationId);
    void opening.catch(() => undefined);
    const read = () => profile.storage.session.readOnboarding(draft.token, draft.operationId);
    await Promise.race([opening, expect.poll(() => read().step, { timeout: 10_000 }).toBe("ready")]);
    const ready = await opening;
    assert.deepEqual(Object.keys(ready.methods), ["key"]);
    assert.equal(ready.methods.key.state, "complete");
    assert.equal(ready.methods.key.ceremonyObserved, true);
    assert.equal(ready.methods.key.portalAccepted, true);
  } finally {
    try { await profile.logout.close(); }
    finally {
      try { await context?.close(); await opening?.catch(() => undefined); }
      finally { machine.release(); }
    }
  }
});

it("measures, centers and clamps the exact native setup normal window and executes owned app focus", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "duo-popup-bounds-"))), extensionDirectory = join(root, "extension");
  stageFastDuoExtension(realpathSync("fast-duo"), extensionDirectory, PROFILE_ENROLLMENT_EXTENSION_MODE);
  const focus = createDuoBrowserFocus(5000);
  // Relay's own window is frontmost when it opens setup; a headed stand-in owned by this test plays that window on any desktop.
  const relayBrowser = await chromium.launch({ headless: false });
  let process: OwnedBrowserProcess | undefined;
  try {
  const relayContext = await relayBrowser.newContext(), relayPage = await relayContext.newPage();
  await focus.show(relayContext, relayPage);
  const relay = await focus.captureRelay(); assert.ok(relay?.workArea);
  const context = await DEFAULT_BROWSER_LAUNCHER.launch({ profileDirectory: root, extensionDirectory, headless: false, acceptDownloads: false,
    downloadsPath: root, viewport: null, timeoutMs: 5000, ownedProcess: owned => { process = owned; } });
  try {
    const worker = context.serviceWorkers().find(worker => worker.url().endsWith("/src/relay-background.js"))
      ?? await context.waitForEvent("serviceworker", { predicate: worker => worker.url().endsWith("/src/relay-background.js"), timeout: 5000 });
    const target = z.object({ tabId: z.number(), windowId: z.number(), url: z.string() }).parse(await worker.evaluate(`globalThis.relayOnboarding.browserInstall(crypto.randomUUID())`));
    await expect.poll(() => context.pages().some(page => page.url() === target.url)).toBe(true);
    const page = context.pages().find(page => page.url() === target.url); assert.ok(page);
    assert.equal(page.viewportSize(), null);
    const idle = { state: "idle", ceremonyObserved: false, portalAccepted: false, operatorConfirmed: false, exactCredentialRequestObserved: false };
    const initial = { methods: { key: idle } };
    const reply = worker.evaluate(async initial => {
      const owner: unknown = Reflect.get(globalThis, "relayOnboarding");
      if (typeof owner !== "object" || owner === null) throw new Error("fixture broker required");
      const next: unknown = Reflect.get(owner, "browserNext"), respond: unknown = Reflect.get(owner, "browserReply");
      if (typeof next !== "function" || typeof respond !== "function") throw new Error("fixture broker API required");
      const request: unknown = await Reflect.apply(next, owner, []);
      if (typeof request !== "object" || request === null || Reflect.get(request, "kind") !== "state") throw new Error("fixture state request required");
      Reflect.apply(respond, owner, [Reflect.get(request, "id"), { ok: true, value: initial }]);
    }, initial);
    await page.goto(new URL("options.html", worker.url()).href, { waitUntil: "domcontentloaded", timeout: 5000 }); await reply;
    await worker.evaluate(`globalThis.relayOnboarding.browserSelect(${target.tabId}, ${target.windowId})`);
    await worker.evaluate(`globalThis.relayOnboarding.browserFocus()`);
    await focus.show(context, page);
    const frame = await page.evaluate(() => ({ width: window.outerWidth - window.innerWidth, height: window.outerHeight - window.innerHeight }));
    const area = relay.workArea;
    const resized = z.object({ left: z.number(), top: z.number(), width: z.number(), height: z.number() }).parse(await worker.evaluate(
      `globalThis.relayOnboarding.browserBounds(${JSON.stringify(area)}, ${JSON.stringify(frame)})`));
    assert.ok(resized.width > frame.width && resized.width <= area.width);
    assert.ok(resized.height > frame.height && resized.height <= area.height);
    assert.equal(resized.left, area.left + Math.floor((area.width - resized.width) / 2));
    assert.equal(resized.top, area.top + Math.floor((area.height - resized.height) / 2));
    const actual = z.object({ id: z.number(), left: z.number(), top: z.number(), width: z.number(), height: z.number() }).parse(await worker.evaluate(`chrome.windows.get(${target.windowId})`));
    assert.deepEqual(actual, { id: target.windowId, ...resized });
    const content = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
    assert.deepEqual(content, { width: resized.width - frame.width, height: resized.height - frame.height });
    await focus.returnToRelay(relay);
    await focus.show(context, page);
  } finally { assert.ok(process); await process.stop(5000, true); assert.equal(process.exited(), true); }
  } finally { await relayBrowser.close(); }
});

it("keeps headed evidence independent of native window size and gives resizing back after capture", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "relay-headed-capture-")));
  const context = await DEFAULT_BROWSER_LAUNCHER.launch({ profileDirectory: root, extensionDirectory: "", nativeOnly: true,
    headless: false, acceptDownloads: false, downloadsPath: root, viewport: null });
  try {
    const page = context.pages()[0]; assert.ok(page);
    assert.equal(page.viewportSize(), null);
    await page.setContent(`<style>body{margin:0}main{height:2400px;background:#123456}
      @media(min-width:1100px) and (min-height:1000px){main{background:linear-gradient(#fedcba 0 50%,#123456 50%)}}</style>
      <main><div data-mask style="position:absolute;top:40px;left:0;width:70px;height:30px;background:#000"></div></main>`);
    const cdp = await context.newCDPSession(page);
    const { windowId } = await cdp.send("Browser.getWindowForTarget");
    const dimensions = () => page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
    const resize = (width: number, height: number) => cdp.send("Browser.setWindowBounds", { windowId, bounds: { width, height } });
    const capture = (sampleLabels?: readonly string[]) => captureFullPage(page, {
      assertCurrent: () => {}, assertSafe: async () => {}, secretControls: 'input[type="password"]',
      ...(sampleLabels === undefined ? {} : { sampleLabels }),
      mask: frame => [frame.locator("[data-mask]")], afterCapture: async () => {},
    });
    const opening = await page.evaluate(() => ({ width: window.outerWidth, height: window.outerHeight,
      workWidth: screen.availWidth, workHeight: screen.availHeight }));
    assert.ok(opening.width <= opening.workWidth && opening.height <= opening.workHeight);
    await resize(650, 500);
    await expect.poll(async () => (await dimensions()).width).toBeLessThan(700);
    const small = await dimensions();
    const baseline = await capture();
    const pixels = PNG.sync.read(Buffer.from(baseline.bytes));
    const pixel = (y: number) => {
      const offset = (y * pixels.width + 20) * 4;
      return [...pixels.data.subarray(offset, offset + 3)];
    };
    assert.deepEqual(pixel(20), [254, 220, 186]);
    assert.deepEqual(pixel(50), [255, 0, 255]);
    assert.deepEqual(pixel(pixels.height - 20), [18, 52, 86]);
    assert.equal(await page.locator("[data-mask]").evaluate(element => getComputedStyle(element).opacity), "1");
    const matchesBaseline = async () => {
      const image = await capture();
      assert.deepEqual([image.width, image.height], [baseline.width, baseline.height]);
      assert.equal(Buffer.compare(image.bytes, baseline.bytes), 0);
    };
    assert.equal(page.viewportSize(), null);
    await expect.poll(dimensions).toEqual(small);
    await resize(850, 650);
    await expect.poll(async () => (await dimensions()).width).toBeGreaterThan(small.width);
    const large = await dimensions();
    await matchesBaseline();
    await expect.poll(dimensions).toEqual(large);
    const connect = context.newCDPSession.bind(context);
    let resized = false, disturbMask = false;
    context.newCDPSession = async target => {
      const session = await connect(target), send = session.send.bind(session);
      session.send = async (method, params) => {
        if (method === "Page.captureScreenshot" && !resized) {
          await resize(650, 500);
          await expect.poll(async () => (await cdp.send("Browser.getWindowBounds", { windowId })).bounds.width).toBeLessThan(700);
          assert.deepEqual(await dimensions(), { width: 1280, height: 1200 });
          resized = true;
        }
        if (method === "Page.captureScreenshot" && disturbMask) {
          await page.locator("[data-mask]").evaluate(element => {
            element.style.setProperty("opacity", "1", "important");
            element.style.setProperty("opacity", "0", "important");
          });
        }
        return send(method, params);
      };
      return session;
    };
    await matchesBaseline();
    assert.equal(resized, true);
    assert.equal(page.viewportSize(), null);
    await expect.poll(dimensions).toEqual(small);

    const readHeldViewport = holdNativeViewport(page, () => {}, async () => {
      await resize(850, 650);
      await expect.poll(async () => (await cdp.send("Browser.getWindowBounds", { windowId })).bounds.width).toBeGreaterThan(800);
      return dimensions();
    });
    assert.deepEqual(await readHeldViewport(), small);
    await expect.poll(dimensions).toEqual(large);
    const labelled = await capture(["Synthetic evidence"]);
    assert.equal(labelled.width, baseline.width);
    assert.ok(labelled.height > baseline.height);
    disturbMask = true;
    await assert.rejects(() => capture(), FullPageCaptureRefusedError);
    assert.equal(await page.locator("[data-mask]").evaluate(element => getComputedStyle(element).opacity), "1");
    await cdp.detach();
  } finally { await context.close(); }
});

it("masks same-origin and cross-origin child frame pixels in headed evidence", async () => {
  const browser = await chromium.launch({ headless: false });
  try {
    const context = await browser.newContext({ viewport: null });
    try { await assertChildFrameCaptureMasks(await context.newPage()); }
    finally { await context.close(); }
  } finally { await browser.close(); }
});

for (const expire of [false, true]) it(`real public Reopen proves owned stop, native retry and exact request custody (expired=${expire})`, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "duo-public-reopen-")));
  for (const name of ["package.json", "package-lock.json"]) copyFileSync(name, join(root, name));
  const lifetime = await runtimeLifetimeLock(), machine = acquireEntrypointAdmission(root, "exclusive", lifetime);
  const browserRoot = join(machine.stateRoot, "browsers", "onboarding"); mkdirSync(browserRoot, { recursive: true, mode: 0o700 });
  mkdirSync(join(root, rebuildRuntimeIsolation.processLockRoot), { recursive: true, mode: 0o700 });
  const roots = createBrowserRoots(machine), processes: { process: OwnedBrowserProcess; native: boolean }[] = [];
  let stopRefused = false, nativeCloseRefused = false, holdNative = false, mainLaunches = 0, nativeLaunches = 0;
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let lateDone: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  const provider = createProfileOnboardingDuoProvider({ browserRoots: { ...roots, async withUnused(directory, probe, body, owner) {
    try { return await roots.withUnused(directory, probe, body, owner); } finally { lateDone?.resolve(); }
  } }, browserRoot, extensionDirectory: realpathSync("fast-duo"), clock: systemClock, closeProofMs: 5000,
    focus: { async captureRelay() { return undefined; }, async show() {}, async returnToRelay() { throw new Error("unexpected native return"); } },
    launcher: { async launch(input) {
      const native = input.nativeOnly === true;
      const context = await DEFAULT_BROWSER_LAUNCHER.launch({ ...input, headless: true, ownedProcess: process => {
        processes.push({ process, native });
        input.ownedProcess?.({ exited: () => process.exited(), onExit: callback => process.onExit(callback), async stop(timeout, graceful) {
          if (!native && stopRefused || native && nativeCloseRefused && graceful) throw new Error("synthetic owned stop refused");
          await process.stop(timeout, graceful);
        } });
      } });
      if (native) { nativeLaunches++; if (holdNative) { entered.resolve(); await release.promise; } }
      else { mainLaunches++; await context.route("https://**/*", route => route.abort()); }
      return context;
    } },
  });
  const runtime = await composeDashboardApplication({ admission: machine, lifetimeLock: lifetime, isolation: rebuildRuntimeIsolation,
    backendPortOverride: 0, frontendPortOverride: 0, env: {}, onboardingDuo: provider });
  const base = `http://127.0.0.1:${runtime.port}`;
  let credential: string | undefined, failure: unknown;
  const post = (path: string, body: unknown, session = credential) => fetch(`${base}/api/v1/profile/${path}`, { method: "POST", headers: {
    origin: base, "content-type": "application/json", ...(session === undefined ? {} : { "x-relay-session": session }) }, body: JSON.stringify(body) });
  try {
    const signup = await post("sign-up", withFixtureUcpath({ firstName: "Synthetic", lastName: "Reopen", email: "synthetic-reopen@ucsd.edu", password: "synthetic-reopen-password" }));
    const draft = PublicProfileStateSchema.parse(await signup.json()); assert.equal(draft.state, "onboarding"); if (draft.state !== "onboarding") throw new Error("draft required");
    credential = signup.headers.get("x-relay-session") ?? undefined; assert.ok(credential);
    const shown = PublicProfileStateSchema.parse(await (await post("onboarding/duo/browser", { operationId: draft.operationId })).json());
    assert.equal(shown.state, "onboarding"); if (shown.state !== "onboarding") throw new Error("open draft required");
    const request = { operationId: draft.operationId, generation: shown.browser.generation };
    const operationPath = join(machine.stateRoot, "machine", "operations", `${draft.operationId}.json`), before = readFileSync(operationPath);
    const reopen = () => post("onboarding/duo/reopen", request);
    assert.equal((await post("onboarding/duo/reopen", { ...request, generation: request.generation - 1 })).status, 409);
    assert.equal(mainLaunches, 1); assert.equal(nativeLaunches, 0);
    stopRefused = true;
    const stopped = await reopen(); assert.equal(stopped.status, 409); assert.deepEqual(await stopped.json(), { state: "refused", code: "DUO_SETUP_STOP_FAILED" });
    assert.equal(processes[0]?.process.exited(), false);
    for (const action of ["duo/browser", "duo/portal", "duo/start", "cancel", "complete"]) {
      const refused = await post(`onboarding/${action}`, { operationId: draft.operationId, ...(action === "duo/start" ? { method: "key" } : {}) });
      assert.equal(refused.status, 409); assert.deepEqual(await refused.json(), { state: "refused", code: "BROWSER_CLOSURE_UNPROVED" });
    }
    assert.deepEqual(readFileSync(operationPath), before); assert.equal(mainLaunches, 1); assert.equal(nativeLaunches, 0);
    stopRefused = false; nativeCloseRefused = true;
    const files = await reopen(); assert.equal(files.status, 409); assert.deepEqual(await files.json(), { state: "refused", code: "DUO_SETUP_FILES_BUSY" });
    assert.equal(processes[0]?.process.exited(), true); assert.equal(processes[1]?.process.exited(), false);
    assert.equal(mainLaunches, 1); assert.equal(nativeLaunches, 1);
    assert.equal((await post("onboarding/duo/reopen", request, "relay-profile-onboarding=foreign")).status, 409);
    assert.equal(processes[1]?.process.exited(), false, "a foreign request cannot stop the retained probe");
    nativeCloseRefused = false;
    if (expire) {
      holdNative = true; lateDone = Promise.withResolvers<void>();
      const first = reopen(), duplicate = reopen(); await entered.promise;
      const directory = roots.signupRoot({ profileId: draft.profileId, profileRoot: browserRoot, credentialFingerprint: null,
        owner: { kind: "signup", operationId: draft.operationId, accountId: SignUpOperationSchema.parse(JSON.parse(before.toString())).onboarding!.accountId, providerGeneration: 1 } })?.profileDirectory;
      assert.ok(directory);
      for (const response of await Promise.all([first, duplicate])) { assert.equal(response.status, 409); assert.deepEqual(await response.json(), { state: "refused", code: "DUO_SETUP_FILES_BUSY" }); }
      assert.equal(mainLaunches, 1); assert.equal(nativeLaunches, 2); assert.deepEqual(readFileSync(operationPath), before);
      holdNative = false; release.resolve(); await lateDone.promise;
      assert.equal(realpathSync(directory), directory, "late native closure cannot remove the old profile after its request expired");
      assert.deepEqual(readFileSync(operationPath), before);
    }
    const [first, duplicate] = await Promise.all([reopen(), reopen()]);
    assert.equal(first.status, 200); assert.equal(duplicate.status, 200);
    const fresh = PublicProfileStateSchema.parse(await first.json()); assert.equal(fresh.state, "onboarding"); if (fresh.state !== "onboarding") throw new Error("fresh draft required");
    assert.equal(fresh.browser.generation, request.generation + 1); assert.equal(mainLaunches, 2);
    assert.equal((await reopen()).status, 409, "stale generation cannot stop the fresh child");
    assert.equal(processes.filter(entry => !entry.native).at(-1)?.process.exited(), false);
    const cancelled = await post("onboarding/cancel", { operationId: draft.operationId }); assert.equal(cancelled.status, 200);
    assert.deepEqual(await cancelled.json(), { state: "signed-out" }); assert.ok(processes.every(entry => entry.process.exited()));
    assert.deepEqual(machine.readProfileRegistry().profiles, []);
  } catch (error) { failure = error; }
  finally {
    release.resolve();
    for (const entry of processes) try { await entry.process.stop(5000); } catch (error) { failure = failure === undefined ? error : new AggregateError([failure, error]); }
    try { await runtime.stop(); machine.release(); } catch (error) { failure = failure === undefined ? error : new AggregateError([failure, error]); }
  }
  if (failure !== undefined) throw failure instanceof Error ? failure : new Error("native-public-reopen-failed", { cause: failure });
});

for (const phase of ["prelaunch", "clean-setup", "unproved-setup", "foreign"] as const) it(`real public Cancel after old Unknown recovery and failed replacement: ${phase}`, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "duo-failed-replacement-")));
  for (const name of ["package.json", "package-lock.json"]) copyFileSync(name, join(root, name));
  const lifetime = await runtimeLifetimeLock(), machine = acquireEntrypointAdmission(root, "exclusive", lifetime);
  const browserRoot = join(machine.stateRoot, "browsers", "onboarding"); mkdirSync(browserRoot, { recursive: true, mode: 0o700 });
  mkdirSync(join(root, rebuildRuntimeIsolation.processLockRoot), { recursive: true, mode: 0o700 });
  const processes: { process: OwnedBrowserProcess; native: boolean }[] = [], foreign = new AuthoritySourceClosureUnprovedError([new Error("controlled foreign source")]);
  const foreignProof = createBrowserSourceRecovery(); foreignProof.retain(foreign);
  let failReplacement = false, failCapture = false, nativeCloseRefused = false, mainLaunches = 0, nativeLaunches = 0;
  const original = new Error("controlled replacement target observation failure");
  const provider = createProfileOnboardingDuoProvider({ browserRoots: createBrowserRoots(machine), browserRoot,
    extensionDirectory: realpathSync("fast-duo"), clock: systemClock, closeProofMs: 5000,
    focus: { async captureRelay() { if (failCapture) throw original; return undefined; }, async show() {}, async returnToRelay() { throw new Error("unexpected Return"); } },
    launcher: { async launch(input) {
      const native = input.nativeOnly === true;
      const context = await DEFAULT_BROWSER_LAUNCHER.launch({ ...input, headless: true, ownedProcess: process => {
        processes.push({ process, native });
        input.ownedProcess?.({ exited: () => process.exited(), onExit: callback => process.onExit(callback), async stop(timeout, graceful) {
          if (native && nativeCloseRefused && graceful) throw new Error("controlled replacement native stop refused");
          await process.stop(timeout, graceful);
        } });
      } });
      if (native) nativeLaunches++;
      else {
        mainLaunches++; await context.route("https://**/*", route => route.abort());
        if (failReplacement) {
          nativeCloseRefused = phase === "unproved-setup";
          const worker = context.serviceWorkers().find(worker => worker.url().endsWith("/src/relay-background.js"))
            ?? await context.waitForEvent("serviceworker", { predicate: worker => worker.url().endsWith("/src/relay-background.js"), timeout: 5000 });
          await worker.evaluate(() => {
            const owner: unknown = Reflect.get(globalThis, "relayOnboarding");
            if (typeof owner !== "object" || owner === null) throw new Error("fixture broker required");
            Reflect.set(globalThis, "relayOnboarding", { ...owner, browserInstall() { throw new Error("controlled replacement setup failure"); } });
          });
        }
      }
      return context;
    } },
  });
  const runtime = await composeDashboardApplication({ admission: machine, lifetimeLock: lifetime, isolation: rebuildRuntimeIsolation,
    backendPortOverride: 0, frontendPortOverride: 0, env: {}, onboardingDuo: { ...provider,
      async start(_attempt, _bind, report) { await report(new ProfileOnboardingDuoProviderError("unknown", "worker", phase === "foreign" ? foreign : undefined)); },
    } });
  const base = `http://127.0.0.1:${runtime.port}`;
  let credential: string | undefined, failure: unknown;
  const post = (path: string, body: unknown, session = credential) => fetch(`${base}/api/v1/profile/${path}`, { method: "POST", headers: {
    origin: base, "content-type": "application/json", ...(session === undefined ? {} : { "x-relay-session": session }) }, body: JSON.stringify(body) });
  try {
    const signup = await post("sign-up", withFixtureUcpath({ firstName: "Synthetic", lastName: "Recovery", email: "synthetic-recovery@ucsd.edu", password: "synthetic-recovery-password" }));
    const draft = PublicProfileStateSchema.parse(await signup.json()); assert.equal(draft.state, "onboarding"); if (draft.state !== "onboarding") throw new Error("draft required");
    credential = signup.headers.get("x-relay-session") ?? undefined; assert.ok(credential);
    const call = (action: string, extra = {}) => post(`onboarding/${action}`, { operationId: draft.operationId, ...extra });
    assert.equal((await call("duo/start", { method: "key" })).status, 200);
    const operationPath = join(machine.stateRoot, "machine", "operations", `${draft.operationId}.json`);
    const readOperation = () => SignUpOperationSchema.parse(JSON.parse(readFileSync(operationPath, "utf8")));
    const old = readOperation().onboarding?.attempts[0]; assert.ok(old); assert.equal(old.state, "unknown");
    const state = PublicProfileStateSchema.parse(await (await fetch(`${base}/api/v1/profile/state`, { headers: { "x-relay-session": credential } })).json());
    assert.equal(state.state, "onboarding"); if (state.state !== "onboarding") throw new Error("current draft required");
    const request = { operationId: draft.operationId, generation: state.browser.generation };
    failCapture = phase === "prelaunch" || phase === "foreign"; failReplacement = !failCapture;
    const reopened = await post("onboarding/duo/reopen", request); assert.equal(reopened.status, 409);
    assert.deepEqual(await reopened.json(), { state: "refused", code: phase === "unproved-setup" ? "BROWSER_CLOSURE_UNPROVED" : "DUO_SETUP_OPEN_FAILED" });
    assert.ok(processes[0]?.process.exited()); assert.ok(nativeLaunches >= 1);
    const retained = readOperation().onboarding?.attempts[0]; assert.ok(retained);
    assert.equal(retained.attemptId, old.attemptId); assert.equal(retained.state, "unknown"); assert.deepEqual(retained.failure, old.failure);
    assert.equal(readOperation().onboarding?.abort, undefined); assert.equal(readOperation().onboarding?.finish, undefined);
    if (phase === "unproved-setup" || phase === "foreign") {
      const held = readFileSync(operationPath);
      const refused = await call("cancel"); assert.equal(refused.status, 409); assert.deepEqual(await refused.json(), { state: "refused", code: "BROWSER_CLOSURE_UNPROVED" });
      assert.equal((await call("complete")).status, 409); assert.deepEqual(readFileSync(operationPath), held);
      assert.deepEqual(machine.readProfileRegistry().profiles, []);
      if (phase === "foreign") await foreignProof.prove(async () => {});
      else {
        nativeCloseRefused = false; failReplacement = false; failCapture = true;
        const current = provider.browserState?.(draft.operationId); assert.ok(current);
        const failedOpen = await post("onboarding/duo/reopen", { ...request, generation: current.generation });
        assert.equal(failedOpen.status, 409); assert.deepEqual(await failedOpen.json(), { state: "refused", code: "DUO_SETUP_OPEN_FAILED" });
      }
    }
    const launches = mainLaunches;
    const cancelled = await call("cancel"); assert.equal(cancelled.status, 200); assert.deepEqual(await cancelled.json(), { state: "signed-out" });
    assert.ok(retained.providerClosedAt, "old closure was recorded before Cancel, independently of replacement opening");
    assert.equal(mainLaunches, launches); assert.equal(mainLaunches, phase === "prelaunch" || phase === "foreign" ? 1 : 2);
    assert.ok(processes.every(entry => entry.process.exited())); assert.deepEqual(machine.readProfileRegistry().profiles, []);
  } catch (error) { failure = error; }
  finally {
    for (const entry of processes) try { await entry.process.stop(5000); } catch (error) { failure = failure === undefined ? error : new AggregateError([failure, error]); }
    try { await runtime.stop(); machine.release(); } catch (error) { failure = failure === undefined ? error : new AggregateError([failure, error]); }
  }
  if (failure !== undefined) throw failure instanceof Error ? failure : new Error("native-failed-replacement-control", { cause: failure });
});

const SNAPSHOT_SECRET = "value-sentinel";
async function servedDuoScreen(pages: Record<string, string>): Promise<BrowserContext> {
  const context = await (await chromium.launch({ headless: true })).newContext();
  await context.route("http*://**/*", async route => {
    const { origin, pathname } = new URL(route.request().url()), body = pages[`${origin}${pathname}`];
    if (body === undefined) await route.abort(); else await route.fulfill({ contentType: "text/html", body });
  });
  return context;
}

it("records only the duo-error screen when an alert reflects a typed input value", async () => {
  const context = await servedDuoScreen({ "https://api-test.duosecurity.com/frame/prompt": `<input id="code"><div role="alert" hidden></div>
    <script>document.querySelector('#code').addEventListener('input', ({ target }) => { const alert = document.querySelector('[role=alert]'); alert.textContent = 'Invalid code ' + target.value; alert.hidden = false; });</script>` });
  try {
    const page = await context.newPage();
    await page.goto(`https://api-test.duosecurity.com/frame/prompt?sid=${SNAPSHOT_SECRET}`);
    await page.fill("#code", `${SNAPSHOT_SECRET}-typed`);
    await expect(page.getByRole("alert")).toContainText(SNAPSHOT_SECRET);
    assert.deepEqual(await duoScreenSnapshot(page), { screen: "duo-error", frames: ["duo"] });
  } finally { await context.browser()?.close(); }
});

it("records non-HTTPS and opaque frames only as not-allowlisted and names the Duo screen", async () => {
  const context = await servedDuoScreen({
    "https://api-test.duosecurity.com/frame/prompt": `<h1>Check for a Duo Push</h1><p>Pushed a login request</p>
      <iframe src="http://api-test.duosecurity.com/plain"></iframe><iframe srcdoc="<p>opaque</p>"></iframe><iframe src="https://elsewhere.example/x"></iframe>`,
    "http://api-test.duosecurity.com/plain": "<button>Add a device</button>",
  });
  try {
    const page = await context.newPage();
    await page.goto("https://api-test.duosecurity.com/frame/prompt");
    await expect.poll(() => page.frames().length).toBe(4);
    assert.deepEqual(await duoScreenSnapshot(page), { screen: "push-sent", frames: ["duo", "not-allowlisted", "not-allowlisted", "not-allowlisted"] });
  } finally { await context.browser()?.close(); }
});

it("records only the sso-page screen after a redirect", async () => {
  const sso = "https://a5.ucsd.edu/tritON/profile/SAML2/Redirect/SSO";
  const context = await servedDuoScreen({
    "https://api-test.duosecurity.com/frame/prompt": `<script>location.replace(${JSON.stringify(`${sso}?execution=${SNAPSHOT_SECRET}`)})</script>`,
    [sso]: `<form><label for="u">Username</label><input id="u"><button>Sign in</button></form>`,
  });
  try {
    const page = await context.newPage();
    await page.goto("https://api-test.duosecurity.com/frame/prompt");
    await page.waitForURL(url => url.href.startsWith(sso));
    await page.fill("#u", `${SNAPSHOT_SECRET}-user`);
    assert.deepEqual(await duoScreenSnapshot(page), { screen: "sso-page", frames: ["ucsd-sso"] });
  } finally { await context.browser()?.close(); }
});
