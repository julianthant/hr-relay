import { randomUUID } from "node:crypto";
import type { BrowserContext, CDPSession, Page, Response } from "playwright";

export const PINNED_SSO_ORIGIN = "https://a5.ucsd.edu";

export const NEW_KRONOS_SSO_PATH = "/tritON/profile/SAML2/POST/SSO";
const ssoPaths = Object.freeze(["/tritON/profile/SAML2/Redirect/SSO", "/idp/profile/SAML2/Redirect/SSO", NEW_KRONOS_SSO_PATH] as const);
export type UcsdSsoPath = typeof ssoPaths[number];

export function requireSsoPath(pathname: string): UcsdSsoPath {
  const path = ssoPaths.find(candidate => candidate === pathname);
  if (!path) throw new Error("UCSD_SSO_SCOPE");
  return path;
}

interface PinnedFormAttempt {
  readonly form: HTMLFormElement;
  readonly button: HTMLButtonElement;
  readonly password: HTMLInputElement;
  readonly destination: string;
  readonly valid: () => boolean;
}

declare global {
  interface Window {
    readonly relaySsoFormGuard?: {
      readonly installationId: string;
      arm(key: string, attempt: PinnedFormAttempt): boolean;
      click(key: string, form: HTMLFormElement): boolean;
    };
  }
}

export interface NativeSsoGuardKeys {
  readonly installationId: string;
  readonly actionKey: string;
}

const ssoGuards = new WeakMap<BrowserContext, { keys: NativeSsoGuardKeys } | { error: unknown }>();

export function nativeSsoGuardKeys(context: BrowserContext): NativeSsoGuardKeys | undefined {
  const guard = ssoGuards.get(context);
  if (guard && "error" in guard) throw new Error("UCSD_SSO_GUARD_UNAVAILABLE", { cause: guard.error });
  return guard?.keys;
}

const submittingPages = new WeakSet<Page>();

interface PostState {
  armed: boolean;
  postCommitted: boolean;
  bypassRequested: boolean;
  postedId?: string;
  refused?: Promise<unknown>;
  failure?: { error: unknown };
}

function interceptPost(pipe: CDPSession, state: PostState, frameId: string, scope: { pin: URL; assertCurrent: () => void }) {
  const { pin, assertCurrent } = scope;
  const accept = (request: { method: string; url: string }, redirected: string | undefined) => {
    assertCurrent();
    if (state.failure || !state.armed || state.postedId || redirected || request.method !== "POST" || request.url !== pin.href) {
      throw new Error("UCSD_SSO_POST_REFUSED");
    }
  };
  pipe.on("Fetch.requestPaused", event => {
    const { requestId, request } = event;
    let command: Promise<unknown>;
    if (event.responseStatusCode !== undefined || event.responseErrorReason !== undefined) {
      if (event.responseStatusCode === 307 || event.responseStatusCode === 308) {
        state.failure ??= { error: new Error("UCSD_SSO_POST_REDIRECT_REFUSED") };
        command = pipe.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" });
        state.refused = command;
      } else command = pipe.send("Fetch.continueResponse", { requestId });
    } else if (event.frameId === frameId && request.method !== "GET" && request.method !== "HEAD") {
      try {
        accept(request, event.redirectedRequestId);
        state.postedId = requestId;
        command = pipe.send("Fetch.continueRequest", { requestId, interceptResponse: true });
      } catch (error) {
        state.failure ??= { error };
        command = pipe.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" });
        if (!state.postedId || event.redirectedRequestId === state.postedId) state.refused = command;
      }
    } else command = pipe.send("Fetch.continueRequest", { requestId });
    void command.catch((error: unknown) => { state.failure ??= { error }; });
  });
}

function verifyPost(state: PostState, response: Response | null, pin: URL) {
  let request = response?.request();
  let redirectsUsedGet = true;
  while (request) {
    const prior = request.redirectedFrom();
    if (!prior) break;
    if (request.method() !== "GET") redirectsUsedGet = false;
    request = prior;
  }
  if (!state.postedId || !request || request.method() !== "POST" || request.url() !== pin.href) throw new Error("UCSD_SSO_SUBMIT_UNPROVED");
  state.postCommitted = true;
  if (!redirectsUsedGet) throw new Error("UCSD_SSO_SUBMIT_UNPROVED");
}

async function cleanupPost(session: CDPSession, state: PostState, cleanup: unknown[]) {
  let stopPending = state.armed && !state.postCommitted;
  state.armed = false;
  if (state.refused) {
    try {
      await state.refused;
      stopPending = false;
    } catch (error) { cleanup.push(error); }
  }
  if (stopPending) {
    try { await session.send("Page.stopLoading"); } catch (error) { cleanup.push(error); }
  }
  if (state.bypassRequested) {
    try { await session.send("Network.setBypassServiceWorker", { bypass: false }); } catch (error) { cleanup.push(error); }
  }
  try { await session.detach(); } catch (error) { cleanup.push(error); }
}

function submissionScope(page: Page, destination: string) {
  const source = new URL(page.url()), pin = new URL(destination);
  requireSsoPath(source.pathname);
  if (source.origin !== PINNED_SSO_ORIGIN || source.username || source.password
    || pin.origin !== source.origin || pin.username || pin.password || pin.pathname !== source.pathname
    || submittingPages.has(page)) throw new Error("UCSD_SSO_SCOPE");
  pin.hash = "";
  return { source, pin };
}

export async function withPinnedSsoPost(page: Page, destination: string, assertCurrent: () => void,
  submit: (allowPost: () => void, verifyCommit: (response: Response | null) => void) => Promise<void>): Promise<void> {
  assertCurrent();
  const { source, pin } = submissionScope(page, destination);
  submittingPages.add(page);
  let session: CDPSession | undefined;
  const state: PostState = { armed: false, postCommitted: false, bypassRequested: false };
  const cleanup: unknown[] = [];
  try {
    const pipe = await page.context().newCDPSession(page);
    session = pipe;
    const { frameTree } = await pipe.send("Page.getFrameTree");
    interceptPost(pipe, state, frameTree.frame.id, { pin, assertCurrent });
    await pipe.send("Network.enable", { maxPostDataSize: 0 });
    await pipe.send("Fetch.enable", { patterns: [{ resourceType: "Document", requestStage: "Request" }] });
    assertCurrent();
    if (page.url() !== source.href) throw new Error("UCSD_SSO_SCOPE");
    state.bypassRequested = true;
    await pipe.send("Network.setBypassServiceWorker", { bypass: true });
    assertCurrent();
    await submit(() => {
      assertCurrent();
      if (state.failure) throw state.failure.error;
      if (state.armed || page.url() !== source.href) throw new Error("UCSD_SSO_SCOPE");
      state.armed = true;
    }, response => verifyPost(state, response, pin));
    if (!state.postCommitted) throw new Error("UCSD_SSO_SUBMIT_UNPROVED");
  } catch (error) { state.failure ??= { error }; }
  finally {
    if (session) await cleanupPost(session, state, cleanup);
    submittingPages.delete(page);
  }
  if (cleanup.length) throw new AggregateError(state.failure ? [state.failure.error, ...cleanup] : cleanup, "UCSD_SSO_CLEANUP");
  if (state.failure) throw state.failure.error;
}

interface FormState {
  attempt?: PinnedFormAttempt;
  unused: boolean;
  clicking: boolean;
  serialized: boolean;
  permitted: boolean;
  submissions: SubmitEvent[];
}

function formControls({ installationId, actionKey }: NativeSsoGuardKeys, state: FormState) {
  const guard: NonNullable<Window["relaySsoFormGuard"]> = {
    installationId,
    arm(candidate, next) {
      if (candidate !== actionKey || navigator.serviceWorker.controller !== null || !next.valid()) return false;
      next.form.target = "_self";
      state.attempt = next;
      state.unused = true;
      state.permitted = false;
      return true;
    },
    click(candidate, form) {
      const { attempt } = state;
      if (candidate !== actionKey || !state.unused || !attempt || attempt.form !== form || !attempt.valid() || navigator.serviceWorker.controller !== null) return false;
      state.unused = false;
      const button = attempt.button;
      const previous = button.getAttribute("formtarget");
      button.formTarget = "_self";
      state.clicking = true;
      state.serialized = false;
      state.submissions.length = 0;
      state.permitted = false;
      try {
        button.click();
        state.permitted = state.serialized && state.submissions.length === 1 && state.submissions[0]?.defaultPrevented === false && attempt.valid() && button.formTarget === "_self";
        return state.permitted;
      } finally {
        state.clicking = false;
        if (button.formTarget === "_self") {
          if (previous === null) button.removeAttribute("formtarget");
          else button.setAttribute("formtarget", previous);
        }
      }
    },
  };
  return Object.freeze(guard);
}

function installDocumentSsoGuard(keys: NativeSsoGuardKeys & { paths: readonly string[] }, controls: typeof formControls): void {
  const { paths } = keys;
  if (window !== top || location.origin !== "https://a5.ucsd.edu"
    || !paths.includes(location.pathname)) return;
  const navigation: unknown = Reflect.get(window, "navigation");
  const navigateEvent: unknown = Reflect.get(window, "NavigateEvent");
  if (!(navigation instanceof EventTarget) || !Reflect.get(navigation, "currentEntry") || typeof navigateEvent !== "function") return;
  const prototype: unknown = Reflect.get(navigateEvent, "prototype");
  if (typeof prototype !== "object" || prototype === null) return;
  if (!("sourceElement" in prototype) || !("formData" in prototype)) return;

  const state: FormState = { unused: false, clicking: false, serialized: false, permitted: false, submissions: [] };
  window.addEventListener("submit", event => {
    const { attempt } = state;
    if (!event.isTrusted || !attempt || (event.target !== attempt.form && event.target !== attempt.password.form)) return;
    if (!state.clicking || event.submitter !== attempt.button || event.target !== attempt.form || !attempt.valid()) event.preventDefault();
    else state.submissions.push(event);
  }, true);
  window.addEventListener("formdata", event => {
    const { attempt } = state;
    const target = event.target;
    if (!event.isTrusted || !attempt || !(target instanceof HTMLFormElement) || (target !== attempt.form && target !== attempt.password.form)) return;
    if (target === attempt.form && target.target === "_self" && attempt.valid() && (!state.clicking || attempt.button.formTarget === "_self")) {
      if (state.clicking && state.submissions.length === 1) state.serialized = true;
      return;
    }
    state.permitted = false;
    event.stopImmediatePropagation();
    for (const name of new Set(event.formData.keys())) event.formData.delete(name);
    const parent = target.parentNode, next = target.nextSibling;
    target.remove();
    setTimeout(() => {
      if (parent && !target.parentNode) parent.insertBefore(target, next?.parentNode === parent ? next : null);
    }, 0);
  }, true);
  navigation.addEventListener("navigate", event => {
    const { attempt } = state;
    if (!attempt || !("sourceElement" in event) || (event.sourceElement !== attempt.button && event.sourceElement !== attempt.form)) return;
    const destination = "destination" in event && event.destination;
    const allowed = state.permitted && event.sourceElement === attempt.button && "formData" in event && event.formData instanceof FormData
      && typeof destination === "object" && destination !== null && "url" in destination && destination.url === attempt.destination && attempt.valid();
    state.permitted = false;
    if (!allowed) event.preventDefault();
  }, true);
  Object.defineProperty(window, "relaySsoFormGuard", { value: controls(keys, state) });
}

export async function installNativeSsoGuard(context: BrowserContext): Promise<void> {
  const keys = Object.freeze({ installationId: randomUUID(), actionKey: randomUUID() });
  try {
    const input = JSON.stringify({ ...keys, paths: ssoPaths });
    await context.addInitScript(`(${installDocumentSsoGuard.toString()})(${input}, ${formControls.toString()})`);
    ssoGuards.set(context, { keys });
  } catch (error) {
    ssoGuards.set(context, { error });
  }
}
