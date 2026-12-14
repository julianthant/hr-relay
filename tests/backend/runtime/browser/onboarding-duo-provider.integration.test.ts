import { createDuoBrowserFocus } from "../../../../src/backend/runtime/browser/native-browser-focus.js";
import { stageFastDuoExtension } from "../../../../src/backend/runtime/browser/fast-duo-extension.js";
import { PROFILE_ENROLLMENT_EXTENSION_MODE } from "../../../../src/models/config/duo-credential-store.js";
import { createBrowserRoots } from "../../../../src/backend/storage/browser-roots.js";
import { DEFAULT_BROWSER_LAUNCHER, type OwnedBrowserProcess } from "../../../../src/backend/runtime/browser/native-browser.js";
import { runtimeLifetimeLock } from "../../../support/helpers/backend/runtime-lifetime.js";
import { withFixtureUcpath } from "../../../support/helpers/admission-fixture.js";
import { createCanonicalCredentials } from "../../../../src/backend/storage/configuration/canonical-credential-store.js";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "@playwright/test";
import { chromium, type BrowserContext } from "playwright";
import { beforeAll, it } from "vitest";
import { z } from "zod";
import { createProfileOnboardingDuoProvider, duoScreenSnapshot } from "../../../../src/backend/runtime/browser/onboarding-duo-provider.js";
import type { DraftDuoBrowserOwner } from "../../../../src/backend/profiles/onboarding-duo.js";
import { systemClock } from "../../../../src/rules/time/clock.js";
import { acquireEntrypointAdmission } from "../../../../src/backend/storage/admission/bootstrap-admission.js";
import { composeProfileRuntime } from "../../../../src/backend/app/composition/profile-runtime.js";
import { RuntimeCustodyUncertainError } from "../../../../src/backend/storage/maintenance/startup-person-stores.js";
import { openDashboardLogReader } from "../../../../src/backend/storage/sqlite/profile-local-databases.js";
import type { RuntimeAdmission } from "../../../../src/backend/storage/admission/admission.js";
import { SignUpOperationSchema } from "../../../../src/models/profiles/profile.js";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { warmOnboardingChromium } from "../../../support/helpers/browser/onboarding-chromium.js";

const SSO = "https://a5.ucsd.edu/tritON/profile/SAML2/Redirect/SSO";
const FORM = `<!doctype html><form action="${SSO}" method="post"><label for="ssousername">Username</label><input id="ssousername" name="username"><label for="ssopassword">Password</label><input id="ssopassword" name="password" type="password"><button name="_eventId_proceed">Sign in</button></form>`;

const onboardingDebug = (machine: Pick<RuntimeAdmission, "profiles">, profileId: string) => {
  const admission = machine.profiles.admitProfile(profileId);
  try {
    const reader = openDashboardLogReader(admission.stateRoot, admission.profileBinding, 500);
    try { return reader.page({ after: 0, limit: 500 }); } finally { reader.close(); }
  } finally { admission.release(); }
};

beforeAll(warmOnboardingChromium);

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
      {
          const events = onboardingDebug(machine, draft.profileId);
          const failure = events.find(entry => entry.payload.kind === "debug" && entry.payload.event.correlationId === captured.attemptId);
          assert.ok(failure); assert.equal(failure.payload.kind, "debug");
          if (failure.payload.kind !== "debug") throw new Error("onboarding debug event missing");
          assert.equal(failure.payload.event.category, "duo"); assert.equal(failure.payload.event.phase, "failed");
          assert.equal(failure.payload.event.pinned, true);
          assert.deepEqual(JSON.parse(failure.payload.event.message ?? ""), { method: "key", kind: "unknown", causeTag: "browser-lifetime" });
          assert.doesNotMatch(JSON.stringify(events), /synthetic-password|synthetic-user@ucsd.edu|privateKey|stack/);
      }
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
  const closeOnboarding = async () => {
    try { await profile.logout.close(); }
    catch (error) { failure = failure === undefined ? error : new AggregateError([failure, error], "onboarding fixture and cleanup failed"); }
    try { await context?.close(); }
    catch (error) { failure = failure === undefined ? error : new AggregateError([failure, error], "onboarding browser cleanup failed"); }
    try { machine.release(); }
    catch (error) { failure = failure === undefined ? error : new AggregateError([failure, error], "onboarding admission cleanup failed"); }
    if (failure !== undefined) throw new Error("onboarding fixture failed", { cause: failure });
  };
  await closeOnboarding();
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
    const assertEnrollmentEvents = () => {
      const events = onboardingDebug(machine, draft.profileId);
      const reasons = events.flatMap(entry => entry.payload.kind === "debug" && entry.payload.event.category === "duo" ? [entry.payload.event.reason] : []);
      assert.ok(reasons.includes("intercepted"));
      if (scenario === "software") {
        for (const reason of ["forwarded", "backend-received", "replied"]) assert.ok(reasons.includes(reason), reason);
      } else assert.ok(reasons.includes(scenario === "abort" ? "aborted" : "timed-out"));
      assert.doesNotMatch(JSON.stringify(events), /synthetic-enrollment@ucsd.edu|synthetic-enrollment-password|synthetic-handle|synthetic-enrollment-challenge|privateKey|publicKey|stack/);
    };
    assertEnrollmentEvents();
    if (scenario === "software") {
      const attemptId = profile.storage.session.readOnboarding(draft.token, draft.operationId).methods.key.attemptId;
      assert.ok(attemptId);
      const ready = profile.storage.session.confirmOnboardingDuo({ token: draft.token, operationId: draft.operationId, method: "key", attemptId });
      assert.ok(ready.state === "onboarding" && ready.step === "ready");
      assert.equal(machine.readProfileRegistry().profiles.some(row => row.profileId === draft.profileId), false);
      const active = await profile.storage.session.completeOnboarding(draft.token, draft.operationId);
      finished = true;
      assert.equal(active.profileId, draft.profileId);
      assert.deepEqual(profile.storage.session.readDuoKeys(active.token).keys.map(key => key.name), ["Relay Work Key (Laptop)"]);
      assert.equal(machine.readProfileRegistry().profiles.filter(row => row.profileId === draft.profileId).length, 1);
      const owner = machine.profiles.admitProfile(draft.profileId);
      let stored: unknown;
      try { stored = createCanonicalCredentials(owner).readRecord("duo")?.value; } finally { owner.release(); }
      const rows = z.strictObject({ credentials: z.array(z.looseObject({ state: z.string(), authenticator: z.looseObject({ transport: z.string() }).optional() })) })
        .parse(stored).credentials;
      assert.deepEqual(rows.map(row => [row.state, row.authenticator?.transport]), [["ready", "usb"]]);
    }
  } catch (error) {
    try {
      const reasons = onboardingDebug(machine, draft.profileId)
        .flatMap(entry => entry.payload.kind === "debug" && entry.payload.event.category === "duo" ? [entry.payload.event.reason] : []);
      failure = new Error(`enrollment fixture ${scenario}: ${reasons.join(", ")}`, { cause: error });
    } catch (diagnosticError) { failure = new AggregateError([error, diagnosticError], "enrollment fixture and diagnostics failed"); }
  }
  const closeEnrollment = async () => {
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
  };
  await closeEnrollment();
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
