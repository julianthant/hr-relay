import type { Frame, Page } from "playwright";
import { probeAbsentControl } from "./authenticated-application.js";
import type { ObservedFact } from "./authenticated-application.js";
import { BrowserLoginError } from "./login-contract.js";
import type { AuthenticationProbe, BrowserLoginStep, SystemLoginContext } from "./login-contract.js";
import type { BrowserSystemId } from "../../../rules/identity/ids.js";

import { SSO_SUBMIT_SELECTOR, SSO_USERNAME_SELECTOR } from "./ucsd-sso-form.js";

export function abortIfCancelled(
  system: BrowserSystemId,
  step: BrowserLoginStep,
  context: Pick<SystemLoginContext, "page" | "signal" | "assertCurrent">,
): void {
  context.assertCurrent();
  if (!context.signal.aborted) return;
  throw new BrowserLoginError(system, step, "the session was cancelled", { observedUrl: context.page.url() });
}

export async function raceCancellation<Result>(
  operation: () => Promise<Result>,
  system: BrowserSystemId,
  step: BrowserLoginStep,
  context: Pick<SystemLoginContext, "page" | "signal" | "assertCurrent">,
): Promise<Result> {
  abortIfCancelled(system, step, context);
  let removeListener = (): void => undefined;
  const cancelled = new Promise<never>((_resolve, reject) => {
    const listener = (): void => {
      try { context.assertCurrent(); } catch (error) {
        reject(error instanceof Error ? error : new Error("Browser session authority refused", { cause: error }));
        return;
      }
      reject(new BrowserLoginError(system, step, "the session was cancelled", { observedUrl: context.page.url() }));
    };
    context.signal.addEventListener("abort", listener, { once: true });
    removeListener = (): void => context.signal.removeEventListener("abort", listener);
  });
  try {
    const owned = Promise.resolve().then(() => {
      abortIfCancelled(system, step, context);
      return operation();
    });
    const result = await Promise.race([owned, cancelled]);
    abortIfCancelled(system, step, context);
    return result;
  } finally {
    removeListener();
  }
}

async function probeSsoFormAbsent(page: Page, assertCurrent: () => void): Promise<ObservedFact> {
  assertCurrent();
  return probeAbsentControl(page, {
    assertCurrent,
    selector: `${SSO_SUBMIT_SELECTOR}, ${SSO_USERNAME_SELECTOR}`,
    description: "the UCSD TritON SSO form",
  });
}

type Verification = Readonly<{
  assertCurrent: () => void;
  signal?: AbortSignal;
  urlIsApplication: (url: string) => boolean;
  urlRefusal: string;
  positive: () => Promise<ObservedFact>;
  additionalAbsences?: readonly (() => Promise<ObservedFact>)[];
}>;

async function verifyDocument(system: BrowserSystemId, page: Page, input: Verification, location: { url: string; navigated: boolean }): Promise<AuthenticationProbe> {
  const { url } = location;
  input.assertCurrent();
  const positive = await input.positive();
  input.assertCurrent();
  if (!positive.holds) return { authenticated: false, observedUrl: url, reason: positive.detail, check: "positive-evidence" };

  const absences = [await probeSsoFormAbsent(page, input.assertCurrent)];
  for (const absence of input.additionalAbsences ?? []) {
    input.assertCurrent();
    absences.push(await absence());
  }
  input.assertCurrent();
  if (location.navigated || page.url() !== url) {
    return { authenticated: false, observedUrl: url, reason: "the application page navigated during verification", check: "application-route" };
  }
  const present = absences.find((fact) => !fact.holds);
  if (present !== undefined) return { authenticated: false, observedUrl: url, reason: present.detail, check: "sign-in-form-absent" };

  return {
    authenticated: true,
    evidence: {
      system,
      url,
      positive: positive.detail,
      negative: absences.map((fact) => fact.detail).join("; "),
    },
  };
}

export async function verifyUcsdAuthenticatedApplication(
  system: BrowserSystemId,
  page: Page,
  input: Verification,
): Promise<AuthenticationProbe> {
  input.assertCurrent();
  const url = page.url();
  if (!input.urlIsApplication(url)) return { authenticated: false, observedUrl: url, reason: input.urlRefusal, check: "application-route" };

  const location = { url, navigated: false };
  const onNavigation = (frame: Frame): void => {
    if (frame === page.mainFrame()) location.navigated = true;
  };
  page.on("framenavigated", onNavigation);
  const verify = () => verifyDocument(system, page, input, location);
  try {
    if (input.signal === undefined) return await verify();
    return await raceCancellation(verify, system, "verify-landing", {
      page, signal: input.signal, assertCurrent: input.assertCurrent,
    });
  } finally {
    page.off("framenavigated", onNavigation);
  }
}
