import { nativeSsoGuardKeys, requireSsoPath, withPinnedSsoPost, type NativeSsoGuardKeys, type UcsdSsoPath } from "./ucsd-sso-guard.js";
import type { JSHandle, Locator, Page } from "playwright";
import { isDuoOrigin } from "./authenticated-application.js";
import { systemClock } from "../../../rules/time/clock.js";

export const SSO_SUBMIT_SELECTOR = 'button[name="_eventId_proceed"]';
export const SSO_USERNAME_SELECTOR = '#ssousername, input[name="urn:mace:ucsd.edu:sso:username"]';
const SSO_PASSWORD_SELECTOR = '#ssopassword, input[name="urn:mace:ucsd.edu:sso:password"]';

type SsoFormAction = { kind: "prove" | "check-worker" } | { kind: "arm" | "submit"; keys: NativeSsoGuardKeys | undefined } | { kind: "username" | "password"; value: string };

interface FormActionInput {
  password: SVGElement | HTMLElement;
  button: SVGElement | HTMLElement;
  form: HTMLFormElement | null;
  action: SsoFormAction;
  pinnedDestination: string | undefined;
  path: UcsdSsoPath;
  url: string;
  selectors: { user: string; password: string; button: string };
}

async function applyPinnedSsoAction(user: SVGElement | HTMLElement, input: FormActionInput): Promise<boolean | string> {
  const { password, button, form, action, selectors } = input;
  if (!(user instanceof HTMLInputElement) || !(password instanceof HTMLInputElement)
    || !(button instanceof HTMLButtonElement) || !(form instanceof HTMLFormElement)) return false;

  const proof = {
    matches(selector: string, control: HTMLElement) {
      const nodes = document.querySelectorAll(selector);
      if (nodes.length !== 1 || nodes[0] !== control) return false;
      return control.getClientRects().length > 0 && getComputedStyle(control).visibility === "visible" && !control.matches(":disabled");
    },
    allowed(raw: string) {
      const target = URL.parse(raw);
      return target?.origin === "https://a5.ucsd.edu" && !target.username && !target.password && target.pathname === input.path;
    },
    destination() { return button.hasAttribute("formaction") ? button.formAction : form.action; },
    baseTarget() { return form.target !== "" || ["", "_self"].includes(document.querySelector("base[target]")?.getAttribute("target") ?? ""); },
    controls() {
      return [user, password, button].every(control => control.form === form) && ["text", "email"].includes(user.type)
        && !user.readOnly && !password.readOnly && password.type === "password" && button.type === "submit"
        && form.method === "post" && ["", "post"].includes(button.formMethod) && ["", "_self"].includes(form.target)
        && ["", "_self"].includes(button.formTarget) && this.baseTarget();
    },
    valid() {
      return (input.pinnedDestination === undefined || this.destination() === input.pinnedDestination) && location.href === input.url
        && this.allowed(location.href) && this.matches(selectors.user, user) && this.matches(selectors.password, password)
        && this.matches(selectors.button, button) && this.controls() && this.allowed(form.action) && this.allowed(button.formAction);
    },
    perform(destination: string) {
      if (action.kind === "username" || action.kind === "password") {
        if (navigator.serviceWorker.controller !== null) return false;
        const field = action.kind === "username" ? user : password;
        field.value = action.value;
        for (const event of ["input", "change"]) field.dispatchEvent(new Event(event, { bubbles: true }));
        return true;
      }
      const guard = window.relaySsoFormGuard;
      if (!("keys" in action) || !action.keys || !guard || guard.installationId !== action.keys.installationId) return false;
      if (action.kind === "arm") return guard.arm(action.keys.actionKey, { form, button, password, destination, valid() { return proof.valid(); } });
      return guard.click(action.keys.actionKey, form);
    },
  };
  if (!proof.valid()) return false;
  const destination = proof.destination();
  if (action.kind === "prove") return destination;
  if (action.kind === "arm" || action.kind === "check-worker") {
    if (await navigator.serviceWorker.getRegistration(destination) || !proof.valid() || proof.destination() !== destination) return false;
    if (action.kind === "check-worker") return navigator.serviceWorker.controller === null;
  }
  return proof.perform(destination);
}

type Submission = {
  page: Page;
  acquire: () => Promise<Readonly<{ userId: string; password: string }>>;
  assertCurrent: () => void;
  timeout: number;
  path: UcsdSsoPath;
  onAction?: ((kind: "typed" | "clicked", targetId: string) => void) | undefined;
};

function formScope(page: Page, path: UcsdSsoPath, assertCurrent: () => void) {
  assertCurrent();
  const url = page.url();
  requireSsoPath(path);
  const allowed = (value: string) => {
    const parsed = URL.parse(value);
    return parsed?.origin === "https://a5.ucsd.edu" && parsed.username === "" && parsed.password === "" && parsed.port === "" && parsed.pathname === path;
  };
  const check = () => { assertCurrent(); if (page.url() !== url || !allowed(url)) throw new Error("UCSD_SSO_SCOPE"); };
  check();
  return { url, check };
}

async function submitCredentials(args: Submission, check: () => void,
  evaluateAction: (action: SsoFormAction, destination: string | undefined) => Promise<string | boolean>) {
  const { page, acquire, assertCurrent, timeout, onAction } = args;
  const keys = nativeSsoGuardKeys(page.context());
  const destination = await evaluateAction({ kind: "prove" }, undefined);
  if (typeof destination !== "string") throw new Error("UCSD_SSO_FIELDS");
  const act = (action: SsoFormAction) => evaluateAction(action, destination);
  await act({ kind: "arm", keys });
  check();
  const credentials = await acquire();
  await act({ kind: "username", value: credentials.userId });
  onAction?.("typed", "ucsd.sso.username");
  await act({ kind: "check-worker" });
  await withPinnedSsoPost(page, destination, assertCurrent, async (allowPost, verifyCommit) => {
    await act({ kind: "password", value: credentials.password });
    onAction?.("typed", "ucsd.sso.password");
    const stop = new AbortController();
    const navigation = page.waitForNavigation({ waitUntil: "commit", timeout, signal: stop.signal })
      .then(response => ({ response }), (error: unknown) => ({ error }));
    try {
      allowPost();
      await act({ kind: "submit", keys });
      const outcome = await navigation;
      if ("error" in outcome) throw outcome.error;
      verifyCommit(outcome.response);
    } finally { stop.abort(); }
  });
  assertCurrent();
  onAction?.("clicked", "ucsd.sso.submit");
}

function requireUniqueControls(users: number, passwords: number, buttons: number) {
  if (users === 0) throw new Error("UCSD_SSO_USERNAME_MISSING");
  if (passwords === 0) throw new Error("UCSD_SSO_PASSWORD_MISSING");
  if (users !== 1 || passwords !== 1 || buttons !== 1) throw new Error("UCSD_SSO_FIELDS");
}

export async function submitPinnedUcsdSsoCredentials(page: Page, acquire: Submission["acquire"], assertCurrent: () => void,
  { timeout, path, onAction }: Pick<Submission, "timeout" | "path" | "onAction">): Promise<void> {
  const { url, check } = formScope(page, path, assertCurrent);
  const username = page.locator(SSO_USERNAME_SELECTOR), password = page.locator(SSO_PASSWORD_SELECTOR), submit = page.locator(SSO_SUBMIT_SELECTOR);
  const users = await username.count(); check();
  const passwords = await password.count(); check();
  const buttons = await submit.count(); check();
  requireUniqueControls(users, passwords, buttons);
  let user: Awaited<ReturnType<typeof username.elementHandle>> | null = null;
  let secret: Awaited<ReturnType<typeof password.elementHandle>> | null = null;
  let button: Awaited<ReturnType<typeof submit.elementHandle>> | null = null;
  let formHandle: JSHandle<HTMLFormElement | null> | undefined;
  let failure: { error: unknown } | undefined;
  const cleanup: unknown[] = [];
  try {
    user = await username.elementHandle({ timeout }); check();
    secret = await password.elementHandle({ timeout }); check();
    button = await submit.elementHandle({ timeout }); check();
    if (!user || !secret || !button) throw new Error("UCSD_SSO_FIELDS");
    const pinnedUser = user, pinnedSecret = secret, pinnedSubmit = button;
    formHandle = await pinnedUser.evaluateHandle(el => el instanceof HTMLInputElement ? el.form : null);
    check();
    const pinnedForm = formHandle;
    const evaluateAction = async (action: SsoFormAction, pinnedDestination: string | undefined) => {
      check();
      const valid = await pinnedUser.evaluate(applyPinnedSsoAction, { password: pinnedSecret, button: pinnedSubmit, form: pinnedForm, action, path, url, pinnedDestination,
        selectors: { user: SSO_USERNAME_SELECTOR, password: SSO_PASSWORD_SELECTOR, button: SSO_SUBMIT_SELECTOR } });
      assertCurrent();
      if (!valid) throw new Error("UCSD_SSO_FIELDS");
      return valid;
    };
    await submitCredentials({ page, acquire, assertCurrent, timeout, path, onAction }, check, evaluateAction);
  } catch (error) { failure = { error }; }
  finally {
    for (const handle of [user, secret, button, formHandle]) {
      try { await handle?.dispose(); } catch (error) { cleanup.push(error); }
    }
  }
  if (cleanup.length !== 0) throw new AggregateError(failure === undefined ? cleanup : [failure.error, ...cleanup], "UCSD_SSO_CLEANUP");
  if (failure !== undefined) throw failure.error;
}

export function ssoSubmitButton(page: Page): Locator {
  return page.locator(SSO_SUBMIT_SELECTOR).first();
}

export async function isSsoFormPresent(page: Page, assertCurrent: () => void): Promise<boolean> {
  assertCurrent();
  const count = await ssoSubmitButton(page).count();
  assertCurrent();
  return count > 0;
}

export async function waitForUcsdDuoSignIn(page: Page, assertCurrent: () => void, timeout: number): Promise<"sso-form" | "duo"> {
  const deadline = systemClock.monotonicMs() + timeout;
  const remaining = () => Math.max(1, deadline - systemClock.monotonicMs());
  const allowed = (url: URL) => url.protocol === "https:" && url.port === "" && url.username === "" && url.password === ""
    && (url.hostname === "a5.ucsd.edu" && url.pathname === "/tritON/profile/SAML2/Redirect/SSO"
      || isDuoOrigin(url));
  assertCurrent();
  try {
    await page.waitForURL(allowed, { waitUntil: "domcontentloaded", timeout: remaining() });
  } catch (cause) {
    assertCurrent();
    if (cause instanceof Error && cause.name === "TimeoutError") throw new Error("UCSD_SSO_REDIRECT_TIMEOUT", { cause });
    throw cause;
  }
  assertCurrent();
  const landing = new URL(page.url());
  if (!allowed(landing)) throw new Error("UCSD_SSO_SCOPE");
  if (landing.hostname !== "a5.ucsd.edu") return "duo";
  try {
    const ready = await page.waitForFunction(selectors => {
      const url = new URL(location.href);
      if (url.origin !== "https://a5.ucsd.edu" || url.username || url.password || url.pathname !== "/tritON/profile/SAML2/Redirect/SSO") return false;
      const controls = selectors.map(selector => document.querySelectorAll(selector));
      return controls.every(matches => matches.length === 1) && controls.every(matches => {
        const element = matches[0];
        return (element instanceof HTMLInputElement || element instanceof HTMLButtonElement)
          && !element.disabled && !(element instanceof HTMLInputElement && element.readOnly)
          && getComputedStyle(element).visibility === "visible" && element.getClientRects().length > 0;
      });
    }, [SSO_USERNAME_SELECTOR, SSO_PASSWORD_SELECTOR, SSO_SUBMIT_SELECTOR], { timeout: remaining() });
    await ready.dispose();
  } catch (cause) {
    assertCurrent();
    if (cause instanceof Error && cause.name === "TimeoutError") throw new Error("UCSD_SSO_FORM_TIMEOUT", { cause });
    throw cause;
  }
  assertCurrent();
  return "sso-form";
}
