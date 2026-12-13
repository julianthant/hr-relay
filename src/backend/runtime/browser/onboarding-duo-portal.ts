import { randomUUID } from "node:crypto";
import { PROFILE_ONBOARDING_STATE } from "../../../models/profiles/public-profile.js";
import { submitPinnedUcsdSsoCredentials, waitForUcsdDuoSignIn } from "../../systems/browser-shared/ucsd-sso.js";
import type { DraftDuoBrowserOwner } from "../../profiles/onboarding-duo.js";
import type { Locator, Page, Worker } from "playwright";
import { z } from "zod";
import { ProfileOnboardingDuoEventSchema, COPY_DUO_FRAME_LIMIT, DUO_SCREENS, DuoFrameOriginSchema, DuoScreenSchema, type CopyDuoScreen } from "../../../models/profiles/profile.js";
import { ProfileOnboardingDuoProviderError, DuoDiagnosticReportError, reportDuoEvent, type OnboardingDuoProviderOptions,
  CopySigninDuoGateError, workerCall, type ProviderSession, type OwnedBrowser, type DuoRuntime,
  failureEvent, browserCurrent, sameOwner, slowOperation, closedWindow } from "./onboarding-duo-state.js";

function trustedPortalUrl(value: string): boolean {
  const url = URL.parse(value);
  return url !== null && url.protocol === "https:" && !url.port && !url.username && !url.password
    && (url.hostname === "a5.ucsd.edu" && url.pathname.startsWith("/tritON/")
      || url.hostname === "duo.ucsd.edu" || url.hostname === "duosecurity.com" || url.hostname.endsWith(".duosecurity.com"));
}

function duoSignInHost(value: string): boolean {
  const url = URL.parse(value);
  return url !== null && url.protocol === "https:" && url.port === "" && url.username === "" && url.password === ""
    && (url.hostname === "duo.ucsd.edu" || url.hostname === "duosecurity.com" || url.hostname.endsWith(".duosecurity.com"));
}

const DUO_CAPTURE_DEADLINE_MS = 2000;
type DuoScreenCapture = Omit<CopyDuoScreen, "stage">;

function allowlistedOrigin(href: string): z.infer<typeof DuoFrameOriginSchema> {
  const url = URL.parse(href);
  if (url === null || url.protocol !== "https:" || url.port !== "") return "not-allowlisted";
  if (url.hostname === "duosecurity.com" || url.hostname.endsWith(".duosecurity.com")) return "duo";
  if (url.hostname === "duo.ucsd.edu") return "ucsd-duo";
  return url.hostname === "a5.ucsd.edu" ? "ucsd-sso" : "not-allowlisted";
}

async function readDuoScreen(page: Page): Promise<DuoScreenCapture> {
  const all = page.frames();
  const frames = all.slice(0, COPY_DUO_FRAME_LIMIT).map(frame => ({ frame, origin: allowlistedOrigin(frame.url()) }));
  const found = new Set<string>();
  await Promise.all(frames.map(({ frame, origin }) => inspectFrame(frame, origin, found)));
  const top = allowlistedOrigin(page.url());
  const screen = DUO_SCREENS.find(name => found.has(name))
      ?? (top === "ucsd-sso" ? "sso-page" : top === "not-allowlisted" ? "unknown" : "duo-gate");
  return { screen, frames: frames.map(({ origin }) => origin), ...(all.length > COPY_DUO_FRAME_LIMIT ? { framesTruncated: true as const } : {}) };
}

async function inspectFrame(frame: import("playwright").Frame, origin: ReturnType<typeof allowlistedOrigin>, found: Set<string>) {
  if (origin !== "duo" && origin !== "ucsd-duo") return;
  try {

    const match = DuoScreenSchema.safeParse(await frame.evaluate(() => {

      const seen = { any(selector: string, pattern: RegExp): boolean {
        return [...document.querySelectorAll(selector)].some(element => element.checkVisibility({ visibilityProperty: true })
          && pattern.test((element.textContent ?? "").replace(/\s+/gu, " ").trim()));
      } };
      const controls = "button, a[href], [role=button], [role=link]", text = "h1, h2, h3, h4, h5, h6, [role=heading], [role=status], [aria-live], p";
      if (seen.any("[role=alert]", /./u)) return "duo-error";
      if (seen.any(text, /Is this your device\?/iu)) return "trust-prompt";
      if (seen.any(text, /Pushed a login request|Check for a Duo Push/iu)) return "push-sent";
      if (seen.any(controls, /^Add a device\b/iu)) return "device-list";
      if (seen.any(controls, /^(?:Verified )?Duo Push\b/iu)) return "push-options";
      if (seen.any(controls, /^Other options$/iu)) return "other-options";
      return null;
    }));
    if (match.success) found.add(match.data);
  } catch { return; }
}

export async function duoScreenSnapshot(page: Page, deadlineMs = DUO_CAPTURE_DEADLINE_MS): Promise<DuoScreenCapture> {
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<DuoScreenCapture>(resolve => { timer = setTimeout(() => resolve({ screen: "capture-timeout", frames: [] }), deadlineMs); });
  try { return await Promise.race([readDuoScreen(page), timedOut]); } finally { clearTimeout(timer); }
}

function copySetup(runtime: DuoRuntime, session: OwnedBrowser) { return runtime.options.copySignin !== undefined && session.owner.readState().state === PROFILE_ONBOARDING_STATE; }
export async function ownedPage(runtime: DuoRuntime, session: OwnedBrowser, url: string, install = false): Promise<Page> {
  const { context, worker } = session;
  if (!context || !worker) throw new ProfileOnboardingDuoProviderError("unavailable", "worker");
  const token = randomUUID(), marker = `about:blank#relay-target=${token}`;
  const opened = context.waitForEvent("page", { predicate: page => page.waitForURL(marker, { waitUntil: "commit",
    timeout: runtime.options.closeProofMs }).then(() => true, () => false), timeout: runtime.options.closeProofMs });
  const [page, raw] = await Promise.all([opened, workerCall(worker, install ? "browserInstall" : "browserPage", install ? [token, copySetup(runtime, session)] : [marker])]);
  const target = z.strictObject({ tabId: z.number().int().nonnegative(), windowId: z.number().int().nonnegative(), url: z.literal(marker) }).parse(raw);
  browserCurrent(runtime, session);
  if (page.url() !== target.url) throw new ProfileOnboardingDuoProviderError("refused", "scope");
  session.targets.set(page, target);
  if (!install) await page.goto(url, { waitUntil: "domcontentloaded", timeout: runtime.options.closeProofMs });
  browserCurrent(runtime, session);
  return page;
}
async function selectPage(runtime: DuoRuntime, session: OwnedBrowser, page: Page): Promise<void> {
  browserCurrent(runtime, session);
  const target = session.targets.get(page);
  if (!target || !session.worker || page.isClosed()) throw new ProfileOnboardingDuoProviderError("refused", "scope");
  const url = page.url();
  await workerCall(session.worker, "browserSelect", [target.tabId, target.windowId]);
  browserCurrent(runtime, session);
  if (page.url() !== url) throw new ProfileOnboardingDuoProviderError("refused", "scope");
}
export async function selectSetup(runtime: DuoRuntime, resource: ProviderSession): Promise<void> {
  const session = runtime.browser;
  if (!session || session.revoked || session.enrollingCopy || !session.setup || session.setup.isClosed()) return;
  if (session.context !== resource.context || session.worker !== resource.worker || session.profileDirectory !== resource.profileDirectory
    || !sameOwner(session.owner, resource.attempt)) throw new ProfileOnboardingDuoProviderError("refused", "scope");
  if (!session.worker || session.setup.url() !== new URL("options.html", session.worker.url()).href) throw new ProfileOnboardingDuoProviderError("refused", "scope");
  await selectPage(runtime, session, session.setup);
}

async function waitForManualUcsdSignIn(runtime: DuoRuntime, page: Page, session: OwnedBrowser): Promise<void> {
  const attempt = runtime.active !== undefined && sameOwner(session.owner, runtime.active.attempt) ? runtime.active : undefined;

  const deadline = attempt === undefined ? runtime.options.clock.nowMs() + 600_000 : Date.parse(attempt.attempt.expiresAt);
  for (;;) {
    browserCurrent(runtime, session);
    if (session.portal !== page || page.isClosed() || duoSignInHost(page.url())) return;
    const remaining = deadline - runtime.options.clock.nowMs();
    if (remaining <= 0) break;
    await new Promise(resolve => setTimeout(resolve, Math.min(20, Math.max(1, remaining))));
  }
  const cause = new Error("sign-in wait");
  cause.name = "TimeoutError";
  throw new Error("UCSD_SSO_SUBMIT_TIMEOUT", { cause });
}

type Enrollment = {
  session: OwnedBrowser;
  page: Page;
  landing: "sso-form" | "duo";
  copy: NonNullable<OnboardingDuoProviderOptions["copySignin"]>;
  snapshots: CopyDuoScreen[];
};

function copyControls(runtime: DuoRuntime, { session, page, copy }: Enrollment, duo: (url: URL) => boolean, timeout: number) {
  const ownedDuoOrigin = () => {
    browserCurrent(runtime, session);
    const url = URL.parse(page.url());
    if (page.isClosed() || session.portal !== page || url === null || !duo(url)) throw new Error("copy-signin-duo-scope");
    return url.origin;
  };
  let origin = ownedDuoOrigin();
  const current = () => {
    if (ownedDuoOrigin() !== origin) throw new Error("copy-signin-duo-scope");
  };
  const control = (name: RegExp) => page.getByRole("button", { name }).or(page.getByRole("link", { name })).filter({ visible: true });
  const click = async (locator: Locator, approval?: "phone") => {
    current();
    await selectPage(runtime, session, page);
    current();
    const target = await locator.elementHandle({ timeout });
    try {
      current();
      if (approval === "phone") {
        if (runtime.copyPhonePrompted) throw new Error("copy-signin-duo-phone-already-requested");
        runtime.copyPhonePrompted = true;
      }
      await target.click({ timeout });
      if (approval === "phone") copy.phone();
    } finally { await target.dispose(); }
    if (approval === "phone") ownedDuoOrigin();
    else current();
  };
  return { click, control, current, refresh: () => { origin = ownedDuoOrigin(); } };
}

async function submitCopyCredentials(runtime: DuoRuntime, { page, copy, session }: Enrollment) {
  try {
    await submitPinnedUcsdSsoCredentials(page, async () => copy.credentials(), () => browserCurrent(runtime, session),
      { timeout: runtime.options.closeProofMs, path: "/tritON/profile/SAML2/Redirect/SSO" });
  } catch { throw new Error("UCSD_SSO_FIELDS"); }
}

async function enrollCopy(runtime: DuoRuntime, input: Enrollment): Promise<void> {
  const { session, page, landing, copy, snapshots } = input;
  if (landing === "sso-form") await submitCopyCredentials(runtime, input);
  const duo = (url: URL) => url.hostname !== "duo.ucsd.edu" && duoSignInHost(url.href);
  const timeout = 120_000;
  await page.waitForURL(duo, { timeout });
  const { click, control, current, refresh } = copyControls(runtime, input, duo, timeout);
  const snapshot = async (stage: CopyDuoScreen["stage"]) => {
    try { if (!page.isClosed()) snapshots.push({ stage, ...await duoScreenSnapshot(page, copy.captureDeadlineMs) }); } catch { return; }
  };
  const timedOut = gateTimeout(snapshots);
  const add = control(/^Add a device\b/iu);
  const other = control(/^Other options$/iu);
  await add.or(other).first().waitFor({ timeout }).catch(async (cause: unknown) => { await snapshot("gate"); timedOut("copy-signin-duo-gate-unavailable")(cause); });
  if (!await add.isVisible()) {
    await snapshot("gate");
    await click(other);
    await snapshot("push-options");
    await click(control(/^(?:Verified )?Duo Push\b/iu), "phone");
    await add.waitFor({ timeout }).catch(async (cause: unknown) => { await snapshot("after-push"); timedOut("copy-signin-duo-push-unanswered")(cause); });
    refresh();
    if (!await add.isVisible()) throw new Error("copy-signin-duo-device-list-unavailable");
  }
  current();
  const state = session.owner.readState().methods.key.state;
  if (state === "complete") return;
  if (state !== "idle") throw new Error("copy-signin-duo-method-unavailable");
  await session.owner.start("key");
  await click(add);
  const added = page.getByRole("heading", { name: /^Added security key\b/iu });
  const next = control(/^(?:Continue|Done)$/iu);
  await click(control(/^Security key\b/iu));
  await added.or(next).first().waitFor({ timeout });
  if (!await added.isVisible()) await click(next);
  const deadline = runtime.options.clock.monotonicMs() + timeout;
  for (;;) {
    current();
    const result = session.owner.readState().methods.key.state;
    if (result === "complete") break;
    if (result !== "pending" || runtime.options.clock.monotonicMs() >= deadline) throw new Error("copy-signin-duo-receipt-unavailable");
    await new Promise<void>(resolve => setTimeout(resolve, 100));
  }
  if (!await add.isVisible()) await click(next);
}

function gateTimeout(snapshots: CopyDuoScreen[]) {
  const timedOut = (code: string) => (cause: unknown) => {
    if (cause instanceof Error && cause.name === "TimeoutError") throw new CopySigninDuoGateError(code, [...snapshots], { cause });
    throw cause;
  };
  return timedOut;
}

export async function openPortal(runtime: DuoRuntime, session: OwnedBrowser): Promise<void> {
  const snapshots: CopyDuoScreen[] = [];
  try { await openPortalNow(runtime, session, snapshots); }
  finally { if (snapshots.length > 0) runtime.options.copySignin?.screens?.(snapshots); }
}

async function navigatePortal(runtime: DuoRuntime, session: OwnedBrowser, snapshots: CopyDuoScreen[]) {
  const started = runtime.options.clock.monotonicMs();
  try {
    const page = session.portal ?? await ownedPage(runtime, session, "about:blank");
    session.portal = page;
    browserCurrent(runtime, session);
    await selectPage(runtime, session, page);
    await page.goto("https://duo.ucsd.edu", { waitUntil: "domcontentloaded", timeout: runtime.options.closeProofMs }).catch((cause: unknown) => {
      if (cause instanceof Error && cause.name === "TimeoutError") throw new Error("UCSD_DUO_NAVIGATION_TIMEOUT", { cause });
      throw cause;
    });
    browserCurrent(runtime, session);
    const landing = await waitForUcsdDuoSignIn(page, () => browserCurrent(runtime, session), runtime.options.closeProofMs);
    browserCurrent(runtime, session);
    if (runtime.options.copySignin !== undefined && copySetup(runtime, session)) {
      session.enrollingCopy = true;
      try { await enrollCopy(runtime, { session, page, landing, copy: runtime.options.copySignin, snapshots }); }
      finally { delete session.enrollingCopy; }
    } else if (landing === "sso-form") await waitForManualUcsdSignIn(runtime, page, session);
    browserCurrent(runtime, session);
  } catch (error) {
    try { reportDuoEvent(session.owner, failureEvent(error, "portal-open", Math.max(0, runtime.options.clock.monotonicMs() - started))); }
    catch (diagnostic) { throw new DuoDiagnosticReportError(diagnostic, error); }
    throw new ProfileOnboardingDuoProviderError("refused", "scope", error);
  }
}

async function openPortalNow(runtime: DuoRuntime, session: OwnedBrowser, snapshots: CopyDuoScreen[]): Promise<void> {
  browserCurrent(runtime, session);
  const context = session.context;
  if (!context) throw new ProfileOnboardingDuoProviderError("unavailable", "provider");
  if (session.portal?.isClosed()) { session.portal = undefined; session.portalOpening = undefined; }
  session.portalOpening ??= navigatePortal(runtime, session, snapshots);
  const opening = session.portalOpening;
  try { await opening; }
  catch (error) {
    if (!copySetup(runtime, session) && session.portalOpening === opening) delete session.portalOpening;
    if (session.portal && trustedPortalUrl(session.portal.url())) await focusPage(runtime, session, session.portal);
    throw error;
  }
  browserCurrent(runtime, session);
  const page = session.portal;
  if (session.portalOpening !== opening || !page || page.isClosed()) throw new ProfileOnboardingDuoProviderError("refused", "scope");
  const url = new URL(page.url());
  if (!trustedPortalUrl(url.href)) throw new ProfileOnboardingDuoProviderError("refused", "scope");
  await focusPage(runtime, session, page);
  if (page.url() !== url.href) throw new ProfileOnboardingDuoProviderError("refused", "scope");
}

export async function focusPage(runtime: DuoRuntime, session: OwnedBrowser, page: Page): Promise<void> {
  browserCurrent(runtime, session);
  await selectPage(runtime, session, page);
  browserCurrent(runtime, session);
  try {
    if (!session.worker) throw new ProfileOnboardingDuoProviderError("unavailable", "worker");
    await workerCall(session.worker, "browserFocus");
    browserCurrent(runtime, session);
    if (!session.context) throw new ProfileOnboardingDuoProviderError("unavailable", "provider");
    await runtime.focus.show(session.context, page);
  }
  catch (error) {
    browserCurrent(runtime, session);
    reportDuoEvent(session.owner, { ...failureEvent(error, "browser-focus"), code: "ONBOARDING_DUO_FOCUS_FAILED" });
    if ((runtime.options.platform ?? process.platform) !== "darwin") throw new ProfileOnboardingDuoProviderError("unavailable", "provider", error);
  }
  browserCurrent(runtime, session);
}

const BrowserRequestSchema = z.discriminatedUnion("kind", [
  z.strictObject({ id: z.uuid(), kind: z.enum(["state", "portal", "portal-show", "start", "cancel", "confirm"]), method: z.literal("key").optional(), attemptId: z.uuid().optional() }),
  z.strictObject({ id: z.uuid(), kind: z.literal("return") }),
  z.strictObject({ id: z.uuid(), kind: z.literal("window-closed") }),
  z.strictObject({ id: z.uuid(), kind: z.literal("event"), event: ProfileOnboardingDuoEventSchema }),
]);
type BrowserRequest = z.infer<typeof BrowserRequestSchema>;

async function windowAction(runtime: DuoRuntime, session: OwnedBrowser, request: BrowserRequest) {
  const { owner } = session;
  if (request.kind === "portal") await openPortal(runtime, session);
  else if (request.kind === "portal-show") {
    if (!session.portal || !trustedPortalUrl(session.portal.url())) throw new ProfileOnboardingDuoProviderError("refused", "scope");
    await focusPage(runtime, session, session.portal);
  }
  else if (request.kind === "return") {
    if (!session.relayTarget) throw new ProfileOnboardingDuoProviderError("refused", "provider");
    try { await runtime.focus.returnToRelay(session.relayTarget); }
    catch (error) {
      browserCurrent(runtime, session);
      reportDuoEvent(owner, { ...failureEvent(error, "browser-return"), code: "ONBOARDING_DUO_FOCUS_FAILED" });
      if ((runtime.options.platform ?? process.platform) !== "darwin") throw error;
    }
  }
  else await attemptAction(owner, request);
}

async function attemptAction(owner: DraftDuoBrowserOwner, request: BrowserRequest) {
  if (request.kind === "start") { if (!request.method || request.attemptId) throw new Error("scope"); await owner.start(request.method); }
  else if (request.kind === "cancel" || request.kind === "confirm") {
    if (!request.method || !request.attemptId) throw new Error("scope");
    if (request.kind === "cancel") await owner.cancel(request.method, request.attemptId);
    else owner.confirm(request.method, request.attemptId);
  }
}

function portalFailureCode(session: OwnedBrowser, request: BrowserRequest, error: unknown) {
  let portalFailure: "untrusted" | "sign-in" | undefined;
  const page = session.portal;
  if (request.kind === "portal" && page && !page.isClosed()) {
    const original = error instanceof ProfileOnboardingDuoProviderError ? error.cause : error;
    if (!trustedPortalUrl(page.url())) portalFailure = "untrusted";
    else if (original instanceof Error && ["UCSD_DUO_NAVIGATION_TIMEOUT", "UCSD_SSO_REDIRECT_TIMEOUT", "UCSD_SSO_FORM_TIMEOUT", "UCSD_SSO_SUBMIT_TIMEOUT"].includes(original.message)) portalFailure = "sign-in";
  }
  return portalFailure;
}

function observeEvent(runtime: DuoRuntime, owner: DraftDuoBrowserOwner, event: Extract<BrowserRequest, { kind: "event" }>["event"]) {
  if (event.stage === "intercepted" && runtime.active) {
    if (runtime.active.enrollmentRequestId && runtime.active.enrollmentRequestId !== event.requestId) throw new ProfileOnboardingDuoProviderError("refused", "scope");
    runtime.active.enrollmentRequestId = event.requestId;
  }
  reportDuoEvent(owner, event);
}

function reportRequestFailure(runtime: DuoRuntime, owner: DraftDuoBrowserOwner, error: unknown, started: number) {
  if (!(error instanceof DuoDiagnosticReportError)) reportDuoEvent(owner, failureEvent(error, "browser-request", Math.max(0, runtime.options.clock.monotonicMs() - started)));
}

export async function pumpWindow(runtime: DuoRuntime, session: OwnedBrowser, worker: Worker) {
  const { owner } = session;
  while (!session.revoked) {
    const raw = await workerCall(worker, "browserNext");
    if (raw === null && session.revoked) return;
    const request = BrowserRequestSchema.parse(raw);
    const started = runtime.options.clock.monotonicMs();
    let operationFailure: unknown;
    try {
      browserCurrent(runtime, session);
      if (request.kind === "window-closed") {
        closedWindow(runtime);
        continue;
      }
      if (request.kind === "event") {
        observeEvent(runtime, owner, request.event);
        await workerCall(worker, "browserReply", [request.id, { ok: true, value: { observed: true } }]);
        continue;
      }
      await windowAction(runtime, session, request);
      browserCurrent(runtime, session);
      await workerCall(worker, "browserReply", [request.id, { ok: true, value: owner.readState() }]);
    } catch (error) {
      operationFailure = error;
      const portalFailure = portalFailureCode(session, request, error);
      try {
        reportRequestFailure(runtime, owner, error, started);
      } catch (reportError) { operationFailure = new DuoDiagnosticReportError(reportError, error); }
      finally { await workerCall(worker, "browserReply", [request.id, { ok: false, ...(portalFailure === undefined ? {} : { portalFailure }) }]); }
      if (operationFailure instanceof DuoDiagnosticReportError) throw operationFailure;
    } finally {
      if (!(operationFailure instanceof DuoDiagnosticReportError)) {
        slowOperation({ owner, clock: runtime.options.clock }, "browser-request", started, operationFailure);
      }
    }
  }
}
