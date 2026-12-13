import { NEW_KRONOS_SSO_PATH, requireSsoPath } from "./ucsd-sso-guard.js";
import type { Locator, Page } from "playwright";
import { recordBrowserAction } from "./action-notes.js";
import { assertDuoCeremonyLeaseToken } from "../../../workflow-kit/duo-ceremony-lease.js";
import type { DuoCeremonyLeaseToken } from "../../../workflow-kit/duo-ceremony-lease.js";
import { isAdmittedDuoLanding, isDuoOrigin, waitForDuoTopFrame } from "./authenticated-application.js";
import { BrowserLoginError, BrowserLandingStallError } from "./login-contract.js";
import { duoTerminalRefusal, observeDuoScreens, readDuoScreen, withDuoScreen } from "./duo-landing-screens.js";
import type { BrowserLoginStep, BrowserLandingStallCode, SystemLoginContext } from "./login-contract.js";
import type { BrowserSystemId } from "../../../rules/identity/ids.js";
import { systemClock } from "../../../rules/time/clock.js";

import { SSO_USERNAME_SELECTOR, isSsoFormPresent, ssoSubmitButton, submitPinnedUcsdSsoCredentials } from "./ucsd-sso-form.js";
import { abortIfCancelled, raceCancellation } from "./ucsd-verification.js";

export { isSsoFormPresent, ssoSubmitButton, submitPinnedUcsdSsoCredentials, waitForUcsdDuoSignIn } from "./ucsd-sso-form.js";
export { abortIfCancelled, raceCancellation, verifyUcsdAuthenticatedApplication } from "./ucsd-verification.js";

const TRAINING_REMINDER_SELECTOR = 'input[type="submit"][value*="Continue Log In"], button:has-text("Continue Log In")';

const STALE_REQUEST_TEXT = "Web Login Service - Stale Request";
const DUO_TERMINAL_REFUSAL_PATTERN = /login request .*(?:canceled|cancelled) or timed out/i;

export async function waitForSsoForm(
  system: BrowserSystemId,
  context: SystemLoginContext,
  token: DuoCeremonyLeaseToken,
): Promise<"sso-form" | "duo"> {
  context.assertCurrent();
  assertDuoCeremonyLeaseToken(token, { system });
  context.assertCurrent();
  const timeout = context.config.timeouts.navigationMs;
  const landing = await raceCancellation(
    () => Promise.race([
      ssoSubmitButton(context.page).waitFor({ state: "visible", timeout }).then(() => "sso-form" as const),
      waitForDuoTopFrame(context.page, timeout).then(() => "duo" as const),
    ]),
    system,
    "sso-form",
    context,
  ).catch((error: unknown) => {
    context.assertCurrent();
    if (error instanceof BrowserLoginError) throw error;
    throw new BrowserLoginError(
      system,
      "sso-form",
      "the UCSD SSO form never rendered",
      { observedUrl: context.page.url(), options: { cause: error } },
    );
  });
  context.assertCurrent();
  return landing;
}

export async function submitSsoForm(
  system: BrowserSystemId,
  context: SystemLoginContext,
  token: DuoCeremonyLeaseToken,
): Promise<void> {
  let step: BrowserLoginStep = "credential-fill";
  const assertCurrent = (): void => {
    abortIfCancelled(system, step, context);
    assertDuoCeremonyLeaseToken(token, { system });
  };
  assertCurrent();
  const { page } = context;
  if (isAdmittedDuoLanding(page)) return;
  try {
    const path = requireSsoPath(new URL(page.url()).pathname);
    if (path === NEW_KRONOS_SSO_PATH && system !== "new-kronos") throw new Error("UCSD_SSO_SCOPE");
    await submitPinnedUcsdSsoCredentials(page, async () => context.credentials, assertCurrent,
      { timeout: context.config.timeouts.navigationMs, path, onAction: (kind, targetId) => {
        if (targetId === "ucsd.sso.password") step = "sso-submit";
        recordBrowserAction(kind, targetId);
      } });
  } catch (error) {
    if (error instanceof AggregateError) throw error;
    assertCurrent();
    const detail = error instanceof Error && error.message === "UCSD_SSO_USERNAME_MISSING"
      ? `the SSO username field matched no element (${SSO_USERNAME_SELECTOR})`
      : error instanceof Error && error.message === "UCSD_SSO_PASSWORD_MISSING"
        ? "the SSO password field matched no element"
        : "the pinned UCSD SSO form could not be proved or submitted";
    throw new BrowserLoginError(system, step, detail, { observedUrl: page.url(), options: { cause: error } });
  }
}

interface DuoRefusal {
  readonly duoUrl: string;
}

async function findDuoRefusal(page: Page, assertCurrent: () => void): Promise<DuoRefusal | undefined> {
  assertCurrent();
  for (const frame of page.frames()) {
    const url = frame.url();
    if (!isDuoOrigin(URL.parse(url))) continue;
    const matches = frame.getByText(DUO_TERMINAL_REFUSAL_PATTERN).filter({ visible: true });
    const refused = await matches.evaluateAll((nodes, expectedUrl) =>
      nodes.length > 0 && location.href === expectedUrl, url);
    assertCurrent();
    if (refused) return { duoUrl: url };
  }
  return undefined;
}

async function observeDuoTerminalRefusal(page: Page, isWaiting: () => boolean, assertCurrent: () => void): Promise<DuoRefusal> {
  while (isWaiting()) {
    try {
      const refusal = await findDuoRefusal(page, assertCurrent);
      if (refusal && isWaiting()) return refusal;
    } catch {
      assertCurrent();
    }
    if (isWaiting()) await new Promise<void>(resolve => setTimeout(resolve, 100));
  }
  return await new Promise<DuoRefusal>(() => undefined);
}

async function observeStaleRequest(page: Page, timeoutMs: number, assertCurrent: () => void): Promise<"stale-request"> {
  assertCurrent();
  try {
    await page.getByText(STALE_REQUEST_TEXT).first().waitFor({ state: "visible", timeout: timeoutMs });
    assertCurrent();
    if (URL.parse(page.url())?.hostname === "a5.ucsd.edu") return "stale-request";
  } catch {
    assertCurrent();
  }
  assertCurrent();
  return await new Promise<"stale-request">(() => undefined);
}

async function clickReminder(system: BrowserSystemId, context: SystemLoginContext,
  control: Locator, timing: { remaining: () => number; isWaiting: () => boolean }) {
  const { remaining, isWaiting } = timing;
  context.assertCurrent();
  try {
    const element = await control.elementHandle({ timeout: remaining() });
    if (element === null) throw new Error("training reminder control disappeared");
    let clickFailure: unknown;
    try {
      context.assertCurrent();
      if (!isWaiting() || URL.parse(context.page.url())?.hostname !== "a5.ucsd.edu") return;
      context.assertCurrent();
      await element.click({ timeout: remaining() });
      context.assertCurrent();
      recordBrowserAction("clicked", "ucsd.sso.training-reminder-continue");
    } catch (error) {
      clickFailure = error;
      throw error;
    } finally {
      await element.dispose().catch((disposeError: unknown) => {
        throw clickFailure === undefined ? disposeError : new AggregateError([clickFailure, disposeError]);
      });
    }
  } catch (error) {
    throw new BrowserLoginError(system, "duo-clearance",
      "the UCSD training reminder Continue Log In control could not be clicked", { observedUrl: "", options: { cause: error } });
  }
}

async function observeTrainingReminder(
  system: BrowserSystemId,
  context: SystemLoginContext,
  { deadline, isWaiting, ownClick }: {
    deadline: number; isWaiting: () => boolean; ownClick: (operation: Promise<void>) => void;
  },
): Promise<"TRAINING_REMINDER_REPEATED"> {
  context.assertCurrent();
  const control = context.page.locator(TRAINING_REMINDER_SELECTOR).first();
  const remaining = (): number => Math.max(1, deadline - systemClock.monotonicMs());
  try {
    context.assertCurrent();
    await control.waitFor({ state: "visible", timeout: remaining() });
    context.assertCurrent();
  } catch {
    context.assertCurrent();
    return await new Promise<"TRAINING_REMINDER_REPEATED">(() => undefined);
  }
  if (!isWaiting() || URL.parse(context.page.url())?.hostname !== "a5.ucsd.edu") {
    context.assertCurrent();
    return await new Promise<"TRAINING_REMINDER_REPEATED">(() => undefined);
  }
  const navigated = context.page.waitForEvent("framenavigated", {
    predicate: frame => frame === context.page.mainFrame(), timeout: remaining(),
  });
  void navigated.catch(() => undefined);
  const click = clickReminder(system, context, control, { remaining, isWaiting });
  ownClick(click);
  await click;
  context.assertCurrent();
  if (!isWaiting()) return await new Promise<"TRAINING_REMINDER_REPEATED">(() => undefined);
  try {
    context.assertCurrent();
    await Promise.race([navigated, control.waitFor({ state: "hidden", timeout: remaining() })]);
    context.assertCurrent();
    if (isWaiting()) {
      context.assertCurrent();
      await control.waitFor({ state: "visible", timeout: remaining() });
      context.assertCurrent();
    }
    if (isWaiting() && URL.parse(context.page.url())?.hostname === "a5.ucsd.edu") {
      return "TRAINING_REMINDER_REPEATED";
    }
  } catch {
    context.assertCurrent();
  }
  context.assertCurrent();
  return await new Promise<"TRAINING_REMINDER_REPEATED">(() => undefined);
}

function requireLanding(system: BrowserSystemId, context: SystemLoginContext,
  outcome: "landed" | DuoRefusal | "stale-request" | "TRAINING_REMINDER_REPEATED") {
  if (outcome === "TRAINING_REMINDER_REPEATED") {
    const observed = URL.parse(context.page.url());
    throw new BrowserLandingStallError(system, outcome, {
      host: observed?.hostname ?? "", path: observed?.pathname ?? "", title: "",
    });
  }
  if (outcome === "stale-request") throw new Error("Shibboleth stale request observed");
  if (typeof outcome === "object") {
    throw duoTerminalRefusal(system, context, outcome.duoUrl);
  }
}

function failLandingClick(system: BrowserSystemId, context: SystemLoginContext,
  result: { error: unknown } | { outcome: unknown }, clickError: unknown): never {
  if (context.signal.aborted || ("error" in result && result.error !== clickError)) {
    throw new BrowserLoginError(system, "duo-clearance", context.signal.aborted
      ? "the session was cancelled" : "the landing wait and training reminder click both failed", { observedUrl: "", options: {
      cause: "error" in result && result.error !== clickError
        ? new AggregateError([result.error, clickError]) : clickError,
    } });
  }
  throw clickError;
}

async function observeLanding(system: BrowserSystemId, context: SystemLoginContext,
  landed: (url: string) => boolean, { deadline, landingMs }: { deadline: number; landingMs: number }) {
  let waiting = true;
  let activeClick: Promise<void> | undefined;
  const isWaiting = (): boolean => waiting && !context.signal.aborted
    && systemClock.monotonicMs() < deadline && !landed(context.page.url());
  const timing = { deadline, isWaiting, ownClick: (operation: Promise<void>) => { activeClick = operation; } };
  context.assertCurrent();
  const result = await raceCancellation(
    () => Promise.race<"landed" | DuoRefusal | "stale-request" | "TRAINING_REMINDER_REPEATED">([
      context.page.waitForURL((url) => landed(url.href), { timeout: landingMs })
        .then(() => "landed"),
      observeDuoTerminalRefusal(context.page, isWaiting, context.assertCurrent),
      observeStaleRequest(context.page, landingMs, context.assertCurrent),
      observeTrainingReminder(system, context, timing),
      observeDuoScreens(system, context, timing),
    ]),
    system,
    "duo-clearance",
    context,
  ).finally(() => { waiting = false; }).then(
    outcome => ({ outcome }), (error: unknown) => ({ error }),
  );
  try {
    await activeClick;
  } catch (clickError) {
    failLandingClick(system, context, result, clickError);
  }
  if ("error" in result) throw result.error;
  abortIfCancelled(system, "duo-clearance", context);
  requireLanding(system, context, result.outcome);
}

export async function waitForAuthenticatedLanding(
  system: BrowserSystemId,
  context: SystemLoginContext,
  token: DuoCeremonyLeaseToken,
  { landed, timeoutMs }: { landed: (url: string) => boolean; timeoutMs: number },
): Promise<void> {
  context.assertCurrent();
  assertDuoCeremonyLeaseToken(token, { system });
  const remaining = context.acquisitionRemainingMs?.() ?? timeoutMs + 1_000;
  const landingMs = Math.max(1, Math.min(timeoutMs, remaining - Math.min(1_000, remaining / 2)));
  const deadline = systemClock.monotonicMs() + landingMs;
  try {
    await observeLanding(system, context, landed, { deadline, landingMs });
  } catch (error) {
    if (error instanceof BrowserLoginError) throw error;
    context.assertCurrent();
    const observed = URL.parse(context.page.url());
    let title = "";
    let screen: Awaited<ReturnType<typeof readDuoScreen>> | undefined;
    let diagnosis: BrowserLandingStallCode | DuoRefusal = "LANDING_PROBE_UNAVAILABLE";
    const budget = Math.max(1, Math.min(900, (context.acquisitionRemainingMs?.() ?? 1_000) - 100));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      context.assertCurrent();
      const result = await raceCancellation(() => Promise.race([
        Promise.all([describeStalledLanding(context), context.page.title(), readDuoScreen(context.page)]),
        new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("landing diagnosis deadline")), budget); }),
      ]), system, "duo-clearance", context);
      context.assertCurrent();
      [diagnosis, title, screen] = result;
    } catch (probeError) {
      context.assertCurrent();
      if (context.signal.aborted) throw probeError;
    } finally {
      clearTimeout(timer);
    }
    if (typeof diagnosis === "object") {
      throw duoTerminalRefusal(system, context, diagnosis.duoUrl, { options: { cause: error }, title });
    }
    throw new BrowserLandingStallError(system, diagnosis, { host: observed?.hostname ?? "", path: observed?.pathname ?? "", title },
      { cause: withDuoScreen(screen, error) });
  }
}

async function describeStalledLanding(
  context: Pick<SystemLoginContext, "page" | "assertCurrent">,
): Promise<BrowserLandingStallCode | DuoRefusal> {
  context.assertCurrent();
  try {
    if (URL.parse(context.page.url())?.hostname === "a5.ucsd.edu") {
      const count = await context.page.getByText(STALE_REQUEST_TEXT).count();
      context.assertCurrent();
      if (count > 0) return "SHIBBOLETH_STALE_REQUEST";
    }
    const duo = isDuoOrigin(URL.parse(context.page.url()));
    try {
      const refusal = await findDuoRefusal(context.page, context.assertCurrent);
      if (refusal) return refusal;
    } catch (error) {
      context.assertCurrent();
      if (duo) return "DUO_REFUSAL_UNPROVEN";
      throw error;
    }
    if (duo) return "DUO_PROMPT_STALLED";
    if (await isSsoFormPresent(context.page, context.assertCurrent)) return "SSO_FIRST_FACTOR_REJECTED";
    context.assertCurrent();
    return "AUTHENTICATED_LANDING_MISSING";
  } catch {
    context.assertCurrent();
    return "LANDING_PROBE_UNAVAILABLE";
  }
}
