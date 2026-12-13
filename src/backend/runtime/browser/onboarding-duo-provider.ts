import { createHash } from "node:crypto";
import { createDuoBrowserFocus } from "./native-browser-focus.js";
import { createNativeBrowserProbe, DEFAULT_BROWSER_LAUNCHER } from "./native-browser.js";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Worker } from "playwright";
import { copySigninFixtureWorkspace } from "../../app/config/runtime-isolation.js";
import { createTimeoutDeadlineScheduler } from "../scheduling/timeout-deadline-scheduler.js";
import type { DraftDuoAttempt, DraftDuoBrowserOwner, DraftDuoCapability, DraftDuoObservedContext, ProfileOnboardingDuoProvider } from "../../profiles/onboarding-duo.js";
import { ProfileOnboardingDuoProviderError, type OnboardingDuoProviderOptions, type DuoRuntime, browserState, sameOwner } from "./onboarding-duo-state.js";
import { openPortal } from "./onboarding-duo-portal.js";
import { startAttempt, cancelAttempt } from "./onboarding-duo-attempt.js";
import { closeBrowser, recoverBrowser } from "./onboarding-duo-closure.js";
import { showBrowser } from "./onboarding-duo-window.js";

export { ProfileOnboardingDuoProviderError, CopySigninDuoGateError, type OnboardingDuoProviderOptions } from "./onboarding-duo-state.js";
export { duoScreenSnapshot } from "./onboarding-duo-portal.js";

const FIXTURE_SSO = "https://a5.ucsd.edu/tritON/profile/SAML2/Redirect/SSO";
const FIXTURE_SSO_FORM = `<!doctype html><form action="${FIXTURE_SSO}" method="post"><label for="ssousername">Username</label><input id="ssousername" name="urn:mace:ucsd.edu:sso:username"><label for="ssopassword">Password</label><input id="ssopassword" name="urn:mace:ucsd.edu:sso:password" type="password"><button name="_eventId_proceed">Sign in</button></form>`;

export function copySigninFixtureBrowser(): Pick<OnboardingDuoProviderOptions, "launcher" | "focus"> | undefined {
  const workspace = copySigninFixtureWorkspace();
  if (workspace === undefined) return undefined;
  const digest = (value: string | null) => value === null ? null : createHash("sha256").update(value).digest("hex");
  return {
    focus: { async captureRelay() { return undefined; }, async show() {}, async returnToRelay() {} },
    launcher: { async launch(input) {
      if (input.nativeOnly === true) return DEFAULT_BROWSER_LAUNCHER.launch(input);
      const context = await DEFAULT_BROWSER_LAUNCHER.launch({ ...input, headless: true });
      await context.route("**/*", async route => {
        const request = route.request(), url = request.url();
        if (url.startsWith("chrome-extension://")) await route.continue();
        else if (url === "https://duo.ucsd.edu/") await route.fulfill({ contentType: "text/html", body: `<script>location.replace(${JSON.stringify(FIXTURE_SSO)})</script>` });
        else if (url === FIXTURE_SSO && request.method() === "GET") await route.fulfill({ contentType: "text/html", body: FIXTURE_SSO_FORM });
        else if (url === FIXTURE_SSO && request.method() === "POST") {
          const fields = new URLSearchParams(request.postData() ?? "");
          writeFileSync(join(workspace, ".tracker", "fixture-sso-submission.json"), JSON.stringify({
            username: digest(fields.get("urn:mace:ucsd.edu:sso:username")), password: digest(fields.get("urn:mace:ucsd.edu:sso:password")) }), { mode: 0o600 });
          await route.abort();
        } else await route.abort();
      });
      return context;
    } },
  };
}

function stop(runtime: DuoRuntime): Promise<void> {
  runtime.stopping ??= (async () => {
    const owned = runtime.browser;
    if (owned !== undefined) {
      if ((await closeBrowser(runtime, owned)).state !== "closed") throw new ProfileOnboardingDuoProviderError("unknown", "browser-lifetime", owned.closureFailure);
    } else if (runtime.active !== undefined) throw new ProfileOnboardingDuoProviderError("unknown", "browser-lifetime");
  })();
  return runtime.stopping;
}

async function show(runtime: DuoRuntime, owner: DraftDuoBrowserOwner) {
  const previous = runtime.browser, generation = runtime.windowState.generation;
  try { await showBrowser(runtime, owner); }
  catch (cause) {
    if (runtime.windowState.state !== "failed" && runtime.browser === previous && runtime.windowState.generation === generation
      && (!previous || sameOwner(previous.owner, owner))) runtime.windowState = { state: "failed", generation, code: "DUO_SETUP_OPEN_FAILED" };
    throw cause;
  }
}

async function closeOwnedBrowser(runtime: DuoRuntime, owner: DraftDuoBrowserOwner) {
  if (!runtime.browser) return { state: "closed" as const };
  if (!sameOwner(runtime.browser.owner, owner)) throw new ProfileOnboardingDuoProviderError("refused", "scope");
  const session = runtime.browser, closure = await closeBrowser(runtime, session);
  return closure.state === "closed" ? { state: "closed" as const } : { state: "uncertain" as const, cause: session.closureFailure };
}

export function createProfileOnboardingDuoProvider(options: OnboardingDuoProviderOptions): ProfileOnboardingDuoProvider {
  const workersClosedBeforeContext = new WeakSet<Worker>();
  const browserLauncher = options.launcher ?? DEFAULT_BROWSER_LAUNCHER;
  const focus = options.focus ?? createDuoBrowserFocus(options.closeProofMs, options.platform);
  const probeOptions = createNativeBrowserProbe({ clock: options.clock, scheduler: createTimeoutDeadlineScheduler(options.clock),
    closeProofMs: options.closeProofMs, launchTimeoutMs: options.closeProofMs, signal: new AbortController().signal, launcher: browserLauncher });
  const runtime: DuoRuntime = {
    options, browserLauncher, focus, probeOptions, workersClosedBeforeContext,
    copyPhonePrompted: false, windowState: { state: "closed", generation: 0 },
  };
  return Object.freeze({
    stop: () => stop(runtime),
    browserState: (operationId: string) => browserState(runtime, operationId),
    recoverBrowser: (owner: DraftDuoBrowserOwner, generation: number) => recoverBrowser(runtime, owner, generation),
    showBrowser: (owner: DraftDuoBrowserOwner) => show(runtime, owner),
    async openPortal(owner: DraftDuoBrowserOwner) {
      await showBrowser(runtime, owner);
      if (!runtime.browser) throw new ProfileOnboardingDuoProviderError("unavailable", "provider");
      await openPortal(runtime, runtime.browser);
    },
    closeBrowser: (owner: DraftDuoBrowserOwner) => closeOwnedBrowser(runtime, owner),
    start: (attempt: DraftDuoAttempt, bind: (context: DraftDuoObservedContext) => Promise<DraftDuoCapability>,
      onFailure: (error: Error) => Promise<void>) => startAttempt(runtime, attempt, bind, onFailure),
    cancel: (attempt: DraftDuoAttempt) => cancelAttempt(runtime, attempt),
  });
}
