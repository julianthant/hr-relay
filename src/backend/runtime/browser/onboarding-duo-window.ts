import { privatePathRejects } from "../../storage/private-path.js";
import { stageFastDuoExtension } from "./fast-duo-extension.js";
import { lstatSync, mkdirSync, realpathSync, readdirSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import { PROFILE_ENROLLMENT_EXTENSION_MODE } from "../../../models/config/duo-credential-store.js";
import type { SignupBrowserRootInput } from "../../storage/browser-roots.js";
import type { DraftDuoBrowserOwner } from "../../profiles/onboarding-duo.js";
import { ProfileOnboardingDuoProviderError, DuoDiagnosticReportError, reportDuoEvent, workerCall, type OwnedBrowser, type DuoRuntime,
  closingPollFailure, failureEvent, slowOperation, closedWindow, browserCurrent, sameOwner, keyMayExist } from "./onboarding-duo-state.js";
import { ownedPage, pumpWindow, focusPage } from "./onboarding-duo-portal.js";
import { reportFailure, retainPollFailure, close } from "./onboarding-duo-attempt.js";
import { closeBrowser } from "./onboarding-duo-closure.js";

function contextClosed(runtime: DuoRuntime, session: OwnedBrowser) {
  session.contextClosed = true;
  if (runtime.browser === session) {
    if (session.process?.exited()) closedWindow(runtime);
    else if (runtime.windowState.state === "open" || runtime.windowState.state === "opening") runtime.windowState = { state: "checking", generation: runtime.windowState.generation };
  }

  if (!session.close) {
    session.revoked = true;
    if (runtime.active) {
      if (runtime.active.accepted || runtime.active.requestId) runtime.active.revoked = true;
      else void reportFailure(runtime, runtime.active, new ProfileOnboardingDuoProviderError(keyMayExist(runtime.active) ? "unknown" : "unavailable", "browser-lifetime"));
      void close(runtime, runtime.active);
    }
  }
}

function launchWindow(runtime: DuoRuntime, session: OwnedBrowser) {
  mkdirSync(session.profileDirectory, { mode: 0o700 });
  mkdirSync(join(session.profileDirectory, "Default"), { mode: 0o700 });
  writeFileSync(join(session.profileDirectory, "Default", "Preferences"), JSON.stringify({ credentials_enable_service: false, profile: { password_manager_enabled: false } }), { mode: 0o600, flag: "wx" });
  const extensionDirectory = join(session.profileDirectory, "relay-extension");
  try { stageFastDuoExtension(runtime.options.extensionDirectory, extensionDirectory, PROFILE_ENROLLMENT_EXTENSION_MODE); }
  catch (error) { throw new ProfileOnboardingDuoProviderError("unavailable", "browser-root", error); }
  session.launchStarted = true;
  session.launching = runtime.browserLauncher.launch({ profileDirectory: session.profileDirectory, headless: false,
    extensionDirectory, acceptDownloads: false, downloadsPath: session.profileDirectory, viewport: null, timeoutMs: runtime.options.closeProofMs, ownedProcess: process => {
      session.process = process;
      process.onExit(() => { if (runtime.browser === session) closedWindow(runtime); });
    }, disablePasswordManager: true }).then(context => {
    session.context = context;
    context.on("close", () => contextClosed(runtime, session));
    return context;
  });
  return session.launching;
}

async function setupWindow(runtime: DuoRuntime, session: OwnedBrowser) {
  const { owner, relayTarget } = session;
  const context = await launchWindow(runtime, session);
  browserCurrent(runtime, session);
  session.launch.opened();
  if (session.contextClosed) throw new ProfileOnboardingDuoProviderError("unknown", "browser-lifetime");
  session.worker = context.serviceWorkers().find(worker => worker.url().startsWith("chrome-extension://") && worker.url().endsWith("/src/relay-background.js"))
    ?? await context.waitForEvent("serviceworker", { predicate: worker => worker.url().startsWith("chrome-extension://") && worker.url().endsWith("/src/relay-background.js"), timeout: runtime.options.closeProofMs });
  browserCurrent(runtime, session);
  const worker = session.worker;
  worker.on("close", () => { if (!context.isClosed()) runtime.workersClosedBeforeContext.add(worker); });
  const setupUrl = new URL("options.html", worker.url()).href;
  session.setup = await ownedPage(runtime, session, setupUrl, true);
  browserCurrent(runtime, session);
  session.pump = pumpWindow(runtime, session, worker).catch(async error => {
    const pollFailure = error instanceof ProfileOnboardingDuoProviderError && error.reason === "browser-lifetime";
    if (closingPollFailure(runtime, error, context, worker) || session.revoked && !pollFailure) return;
    session.revoked = true;
    session.pumpFailure = error;
    if (runtime.browser === session && runtime.windowState.state !== "reopening" && runtime.windowState.state !== "failed") runtime.windowState = { state: "checking", generation: runtime.windowState.generation };
    try {
      const attempt = runtime.active;
      if (attempt) {
        await reportFailure(runtime, attempt, error);
        if (pollFailure) retainPollFailure(attempt, error);
        await close(runtime, attempt);
      }
      else if (!(error instanceof DuoDiagnosticReportError)) reportDuoEvent(owner, failureEvent(error));
    } catch (reportError) { session.pumpFailure = new AggregateError([error, reportError]); }
  });
  if (!session.setup) throw new ProfileOnboardingDuoProviderError("unavailable", "scope");
  await session.setup.goto(setupUrl, { waitUntil: "domcontentloaded", timeout: runtime.options.closeProofMs });
  browserCurrent(runtime, session);
  for (const page of context.pages()) if (page !== session.setup && page.url() === "about:blank") await page.close();
  await session.setup.waitForLoadState("domcontentloaded");
  if (relayTarget?.workArea) {
    const frame = await session.setup.evaluate(() => ({ width: Math.max(0, window.outerWidth - window.innerWidth), height: Math.max(0, window.outerHeight - window.innerHeight) }));
    await workerCall(worker, "browserBounds", [relayTarget.workArea, frame]);
    browserCurrent(runtime, session);
  }
  session.setup.on("close", () => { if (runtime.browser === session && context.pages().every(page => page.isClosed())) closedWindow(runtime); });
  runtime.windowState = { state: "open", generation: runtime.windowState.generation };
  browserCurrent(runtime, session);
}

async function reuseWindow(runtime: DuoRuntime, previous: OwnedBrowser, owner: DraftDuoBrowserOwner) {
  if (previous.revoked || previous.contextClosed) {
    if ((await closeBrowser(runtime, previous)).state !== "closed") throw new ProfileOnboardingDuoProviderError("unknown", "browser-lifetime", previous.closureFailure);
    owner.assertCurrent();
    if (previous.pumpFailure !== undefined) throw new ProfileOnboardingDuoProviderError("unknown", "worker", previous.pumpFailure);
    return showBrowser(runtime, owner);
  }
  browserCurrent(runtime, previous);
  await previous.startup;
  browserCurrent(runtime, previous);
  if (!previous.worker || !previous.context) throw new ProfileOnboardingDuoProviderError("unavailable", "provider");
  const setupUrl = new URL("options.html", previous.worker.url()).href;
  if (previous.setupOpening || !previous.setup || previous.setup.isClosed()) {
    previous.setupOpening ??= (async () => {
      const page = await ownedPage(runtime, previous, setupUrl);
      browserCurrent(runtime, previous);
      return page;
    })();
    previous.setup = await previous.setupOpening;
    browserCurrent(runtime, previous);
    previous.setupOpening = undefined;
  }
  if (previous.setup.url() !== setupUrl) throw new ProfileOnboardingDuoProviderError("refused", "scope");
  await focusPage(runtime, previous, previous.setup);
  if (previous.setup.url() !== setupUrl) throw new ProfileOnboardingDuoProviderError("refused", "scope");
}

function validateRoot(runtime: DuoRuntime) {
  if (!Number.isFinite(runtime.options.closeProofMs) || runtime.options.closeProofMs <= 0) throw new ProfileOnboardingDuoProviderError("refused", "revoked");
  try {
    if (!isAbsolute(runtime.options.browserRoot) || realpathSync(runtime.options.browserRoot) !== runtime.options.browserRoot || !isAbsolute(runtime.options.extensionDirectory)) throw new Error("root");
    const root = process.platform === "win32" ? lstatSync(runtime.options.browserRoot, { bigint: true }) : lstatSync(runtime.options.browserRoot);
    if (!root.isDirectory() || root.isSymbolicLink() || privatePathRejects(runtime.options.browserRoot, root, "private")) throw new Error("root");
  } catch { throw new ProfileOnboardingDuoProviderError("unavailable", "browser-root"); }
}

async function prepareRoot(runtime: DuoRuntime, owner: DraftDuoBrowserOwner) {
  validateRoot(runtime);
  const { operationId, profileId, accountId, generation } = owner;
  const ownerIdentity = { operationId, profileId, accountId, generation };
  const assertOwner = () => {
    if (runtime.stopping !== undefined) throw new ProfileOnboardingDuoProviderError("refused", "revoked");
    owner.assertCurrent();
    if (!sameOwner(owner, ownerIdentity)) throw new ProfileOnboardingDuoProviderError("refused", "scope");
  };
  const request: SignupBrowserRootInput = { profileId: owner.profileId, profileRoot: runtime.options.browserRoot,
    credentialFingerprint: null, owner: { kind: "signup", operationId: owner.operationId, accountId: owner.accountId, providerGeneration: owner.generation } };
  const prior = runtime.options.browserRoots.signupRoot(request);
  if (readdirSync(runtime.options.browserRoot).some(name => prior === undefined || name !== basename(prior.profileDirectory))) {
    throw new ProfileOnboardingDuoProviderError("unknown","browser-root");
  }
  if (prior !== undefined && lstatSync(prior.profileDirectory, { throwIfNoEntry: false }) !== undefined) {
    await runtime.options.browserRoots.withUnused(prior.profileDirectory, runtime.probeOptions, async ({ remove }) => { assertOwner(); remove(); }, prior);
    assertOwner();
  }
  assertOwner();
  const relayTarget = await runtime.focus.captureRelay().catch((error: unknown) => {
    throw new ProfileOnboardingDuoProviderError("unavailable", "provider", error);
  });
  return { request, relayTarget, assertOwner };
}

async function finishSetup(runtime: DuoRuntime, session: OwnedBrowser, setupStarted: number) {
  const { owner } = session;
  let failure: { error: unknown } | undefined;
  try {
    await session.startup;
    if (!session.setup) throw new ProfileOnboardingDuoProviderError("unavailable", "provider");
    await focusPage(runtime, session, session.setup);
  } catch (error) {
    failure = { error };
    if (!(error instanceof DuoDiagnosticReportError)) {
      try { reportDuoEvent(owner, failureEvent(error, "browser-setup", Math.max(0, runtime.options.clock.monotonicMs() - setupStarted))); }
      catch (reportError) { failure.error = new DuoDiagnosticReportError(reportError, error); }
    }
  }
  if (!(failure?.error instanceof DuoDiagnosticReportError)) {
    try { slowOperation({ owner, clock: runtime.options.clock }, "browser-setup", setupStarted); }
    catch (error) { failure = { error: new DuoDiagnosticReportError(error, failure?.error) }; }
  }
  return failure;
}

export async function showBrowser(runtime: DuoRuntime, owner: DraftDuoBrowserOwner): Promise<void> {
  if (runtime.stopping !== undefined) throw new ProfileOnboardingDuoProviderError("refused", "revoked");
  owner.assertCurrent();
  if (runtime.browser) {
    if (!sameOwner(runtime.browser.owner, owner)) throw new ProfileOnboardingDuoProviderError("refused", "busy");
    return reuseWindow(runtime, runtime.browser, owner);
  }
  const { request, relayTarget, assertOwner } = await prepareRoot(runtime, owner);
  assertOwner();
  const launch = runtime.options.browserRoots.beginSignupLaunch(request), rootInput = launch.input, profileDirectory = rootInput.profileDirectory;
  runtime.windowState = { state: "opening", generation: runtime.windowState.generation + 1 };
  const generation = runtime.windowState.generation;
  const session: OwnedBrowser = { owner, profileDirectory, launch, rootInput, revoked: false, contextClosed: false, launchStarted: false, targets: new Map(), relayTarget };
  runtime.browser = session;
  const setupStarted = runtime.options.clock.monotonicMs();
  session.startup = setupWindow(runtime, session);
  const failure = await finishSetup(runtime, session, setupStarted);
  if (failure !== undefined) {
    runtime.windowState = { state: "failed", generation: runtime.windowState.generation, code: "DUO_SETUP_OPEN_FAILED" };
    const closure = await closeBrowser(runtime, session);
    if (closure.state !== "closed") throw new AggregateError([failure.error, session.closureFailure], "Duo setup and closure failed.");
    if (runtime.browser === undefined && runtime.windowState.generation === generation) runtime.windowState = { state: "failed", generation, code: "DUO_SETUP_OPEN_FAILED" };
    throw failure.error;
  }
}
