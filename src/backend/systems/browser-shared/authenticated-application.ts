// A shared URL is not authentication proof; require application evidence and absence of sign-in controls.
import type { Frame, Page, Request } from "playwright";
import { systemClock } from "../../../rules/time/clock.js";
import { PINNED_SSO_ORIGIN } from "./ucsd-sso-guard.js";
import type { DuoCeremonyLeaseToken } from "../../../workflow-kit/duo-ceremony-lease.js";
import { BrowserLoginError } from "./login-contract.js";
import type {
  AuthenticatedApplicationEvidence,
  AuthenticatedApplicationVerifier,
  AuthenticationProbe,
  AuthenticationVerificationContext,
  SystemLoginContext,
  SystemLoginRecipe,
} from "./login-contract.js";
import type { BrowserSystemId } from "../../../rules/identity/ids.js";
import type { Config } from "../../../models/config/schema.js";
import { LoginResultSchema } from "../../../models/sessions/session.js";
import type { LoginResult } from "../../../models/sessions/session.js";


export interface ObservedFact {
  readonly holds: boolean;
  readonly detail: string;
}

const DUO_HOST = "duosecurity.com";

export function isDuoOrigin(url: URL | null): boolean {
  return url?.protocol === "https:" && url.port === "" && url.username === "" && url.password === ""
    && (url.hostname === DUO_HOST || url.hostname.endsWith(`.${DUO_HOST}`));
}

const SETTLE_STEP_MS = 250;
type NavigationChain = Readonly<{ hops: string[]; admitted: ReadonlySet<string> }>;
const navigationChains = new WeakMap<Page, NavigationChain>();

/** The origins of every route configured for the system: the applications a login may be redirected from. */
function configuredOrigins(config: Config, system: BrowserSystemId): ReadonlySet<string> {
  const routes: Readonly<Record<string, string>> = config.urls[system === "new-kronos" ? "newKronos" : system === "old-kronos" ? "oldKronos" : system].prod;
  return new Set(Object.values(routes).flatMap(route => URL.parse(route)?.origin ?? []));
}

/**
 * Records every main-frame navigation the login makes, HTTP redirect hops included (each is its own navigation request),
 * so a Duo landing can be traced to the document that sent it.
 */
function watchNavigationChain(page: Page, admitted: ReadonlySet<string>): () => void {
  const chain: NavigationChain = { hops: [], admitted: new Set([...admitted, PINNED_SSO_ORIGIN]) };
  const request = (value: Request) => {
    if (value.isNavigationRequest() && value.frame() === page.mainFrame()) chain.hops.push(value.url());
  };
  const commit = (frame: Frame) => { if (frame === page.mainFrame()) chain.hops.push(frame.url()); };
  page.on("request", request);
  page.on("framenavigated", commit);
  navigationChains.set(page, chain);
  return () => {
    page.off("request", request);
    page.off("framenavigated", commit);
    if (navigationChains.get(page) === chain) navigationChains.delete(page);
  };
}

// Duo is admitted only when the last non-Duo hop before it is a configured application of the login's system or the pinned UCSD SSO.
export function isAdmittedDuoLanding(page: Page): boolean {
  if (!isDuoOrigin(URL.parse(page.url()))) return false;
  const chain = navigationChains.get(page);
  const predecessor = chain?.hops.map(hop => URL.parse(hop)).findLast(hop => hop !== null && !isDuoOrigin(hop));
  return predecessor?.protocol === "https:" && chain?.admitted.has(predecessor.origin) === true;
}

// Observe, without driving, an admitted top-frame arrival on Duo. Race it beside a primary wait: it can only win,
// so it never settles otherwise and never delays or replaces the primary wait's own failure.
export function waitForDuoTopFrame(page: Page, timeout: number): Promise<void> {
  if (isAdmittedDuoLanding(page)) return Promise.resolve();
  return Promise.resolve().then(() => page.waitForEvent("framenavigated", {
    predicate: frame => frame === page.mainFrame() && isAdmittedDuoLanding(page),
    timeout,
  })).then(() => undefined, async () => await new Promise<never>(() => undefined));
}

/**
 * Runs a signing scope and reports the page's first admitted Duo landing through `admit`. The broker signs nothing before
 * that report, so a Duo page reached any other way is never answered.
 */
export async function withDuoAdmission<Result>(page: Page, admit: () => Promise<void>, run: () => Promise<Result>): Promise<Result> {
  let admitting: Promise<void> | undefined;
  const observe = (frame: Frame): void => {
    if (admitting !== undefined || frame !== page.mainFrame() || !isAdmittedDuoLanding(page)) return;
    admitting = admit();
    void admitting.then(undefined, () => { /* Surfaces below once the scope's own work has settled. */ });
  };
  page.on("framenavigated", observe);
  try {
    observe(page.mainFrame());
    const result = await run();
    await admitting;
    return result;
  } finally { page.off("framenavigated", observe); }
}

function describeCause(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Require a nonempty session cookie on the exact expected domain without logging its value.
export async function probeSessionCookie(page: Page, input: Readonly<{
  assertCurrent: () => void;
  name: string;
  domainSuffix: string;
  issuer: string;
}>): Promise<ObservedFact> {
  input.assertCurrent();
  let issued: readonly { name: string; domain: string; value: string }[];
  try {
    input.assertCurrent();
    issued = await page.context().cookies(page.url());
    input.assertCurrent();
  } catch (error) {
    input.assertCurrent();
    return {
      holds: false,
      detail: `the browser context store could not be read, so ${input.issuer} cannot be proven: ${describeCause(error)}`,
    };
  }
  const domain = input.domainSuffix.toLowerCase();
  const matched = issued.filter((entry) =>
    entry.name === input.name
    && entry.value.length > 0
    && (entry.domain.toLowerCase() === domain || entry.domain.toLowerCase().endsWith(`.${domain}`)));
  if (matched.length === 0) {
    const observedNames = [...new Set(issued.map((entry) => entry.name))].sort();
    return {
      holds: false,
      detail: `${input.issuer} never issued its ${input.name} session cookie for ${input.domainSuffix} (context holds ${String(observedNames.length)} name(s): ${observedNames.length === 0 ? "none" : observedNames.join(", ")})`,
    };
  }
  return {
    holds: true,
    detail: `${input.issuer} issued a non-empty ${input.name} session cookie for ${input.domainSuffix}`,
  };
}

// A failed absence probe is not proof that the sign-in form is absent.
export async function probeAbsentControl(page: Page, input: Readonly<{
  assertCurrent: () => void;
  selector: string;
  description: string;
}>): Promise<ObservedFact> {
  input.assertCurrent();
  let present: number;
  try {
    input.assertCurrent();
    present = await page.locator(input.selector).count();
    input.assertCurrent();
  } catch (error) {
    input.assertCurrent();
    return {
      holds: false,
      detail: `${input.description} could not be probed, so its absence is unproven: ${describeCause(error)}`,
    };
  }
  return present > 0
    ? { holds: false, detail: `${input.description} is still present on the page` }
    : { holds: true, detail: `${input.description} is absent` };
}


export async function assertAuthenticatedApplication(
  system: BrowserSystemId,
  context: AuthenticationVerificationContext,
  verify: AuthenticatedApplicationVerifier,

  refusal = "the login could not prove the authenticated application",
): Promise<AuthenticatedApplicationEvidence> {
  context.assertCurrent();
  const probe = await verify(context, "landing");
  context.assertCurrent();
  if (!probe.authenticated) {
    throw new BrowserLoginError(system, "verify-landing", `${refusal}: ${probe.reason}`, probe.observedUrl, undefined, undefined, probe.check);
  }
  if (probe.evidence.system !== system) {
    throw new BrowserLoginError(
      system,
      "verify-landing",
      `authentication evidence was produced for ${probe.evidence.system}, not ${system}`,
      context.page.url(),
      undefined,
      undefined,
      "evidence-system",
    );
  }
  context.recordEvidence(probe.evidence);
  return probe.evidence;
}


async function signInFormVisible(page: Page): Promise<boolean> {
  return await page.locator('#ssopassword:visible, input[type="password"]:visible').count() > 0;
}

// Resolves on the next main-frame commit or after `ms`, whichever comes first; neither outcome is a proof.
function nextMainFrameCommit(page: Page, ms: number): Promise<void> {
  return new Promise(resolve => {
    const done = () => { clearTimeout(timer); page.off("framenavigated", wake); resolve(); };
    const wake = (frame: Frame) => { if (frame === page.mainFrame()) done(); };
    const timer = setTimeout(done, ms);
    page.on("framenavigated", wake);
  });
}

// Waits within the navigation budget for a proved landing: the authenticated application, an admitted Duo prompt or a
// visible sign-in form. An idle page proves none of them; reaching the budget proves nothing and the ceremony decides.
async function settleNavigation(page: Page, timeout: number, probe: () => Promise<AuthenticationProbe>): Promise<AuthenticationProbe> {
  const deadline = systemClock.monotonicMs() + timeout;
  for (;;) {
    const landed = await probe();
    const remaining = deadline - systemClock.monotonicMs();
    if (landed.authenticated || isAdmittedDuoLanding(page) || await signInFormVisible(page) || remaining <= 0) return landed;
    await nextMainFrameCommit(page, Math.min(SETTLE_STEP_MS, remaining));
  }
}

export function defineVerifiedLoginRecipe(input: Readonly<{
  system: BrowserSystemId;
  verify: AuthenticatedApplicationVerifier;
  navigate: (context: SystemLoginContext) => Promise<void>;
  ceremony: (context: SystemLoginContext, token: DuoCeremonyLeaseToken) => Promise<void>;
}>): SystemLoginRecipe {
  return async (context: SystemLoginContext): Promise<LoginResult> => {
    context.assertCurrent();
    const probe = async (): Promise<AuthenticationProbe> => {
      context.assertCurrent();
      const result = await input.verify(context);
      context.assertCurrent();
      return result;
    };
    if ((await probe()).authenticated) {
      await assertAuthenticatedApplication(input.system, context, input.verify);
      return LoginResultSchema.parse("already-authenticated");
    }
    context.assertCurrent();
    const run = () => navigateAndSignIn(context, input, probe);
    return await (context.withLogin === undefined ? run() : context.withLogin(run));
  };
}

async function navigateAndSignIn(context: SystemLoginContext, input: Parameters<typeof defineVerifiedLoginRecipe>[0],
  probe: () => Promise<AuthenticationProbe>): Promise<LoginResult> {
  context.assertCurrent();
  const stopWatching = watchNavigationChain(context.page, configuredOrigins(context.config, input.system));
  try {
    return await signIn(context, input, probe);
  } finally { stopWatching(); }
}

async function signIn(context: SystemLoginContext, input: Parameters<typeof defineVerifiedLoginRecipe>[0],
  probe: () => Promise<AuthenticationProbe>): Promise<LoginResult> {
  await input.navigate(context);
  context.assertCurrent();
  // A shared SSO session can still be redirecting into the app; only a positive probe skips the ceremony.
  const landed = await settleNavigation(context.page, context.config.timeouts.navigationMs, probe);
  if (landed.authenticated) {
    await assertAuthenticatedApplication(input.system, context, input.verify);
    return LoginResultSchema.parse("already-authenticated");
  }
  context.assertCurrent();
  await context.duoCeremony.withCeremony(async (token) => {
    const ceremony = async () => {
      context.assertCurrent();
      await input.ceremony(context, token);
      context.assertCurrent();
      await assertAuthenticatedApplication(input.system, context, input.verify);
      context.assertCurrent();
    };
    if (context.withDuoSigningScope === undefined) await ceremony();
    else await context.withDuoSigningScope(token, ceremony);
  });
  context.assertCurrent();
  return LoginResultSchema.parse("logged-in");
}
