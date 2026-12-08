import { createHash, randomUUID } from "node:crypto";
import { createDuoBrowserFocus, type DuoBrowserFocus, type NativeFocusTarget } from "./native-browser-focus.js";
import { createNativeBrowserProbe, DEFAULT_BROWSER_LAUNCHER, type OwnedBrowserProcess, type PersistentContextLauncher } from "./native-browser.js";
import { PROFILE_ONBOARDING_STATE, type ProfileOnboardingBrowser } from "../../../models/profiles/public-profile.js";
import { privatePathRejects } from "../../storage/private-path.js";
import { DuoAssertionRequestSchema } from "../../storage/configuration/duo-signing.js";
import { stageFastDuoExtension } from "./fast-duo-extension.js";
import { lstatSync, mkdirSync, realpathSync, readdirSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import { submitPinnedUcsdSsoCredentials, waitForUcsdDuoSignIn } from "../../systems/browser-shared/ucsd-sso.js";
import type { BrowserContext, Locator, Page, Worker } from "playwright";
import type { RuntimeProfile } from "../../../models/config/define-runtime-isolation.js";
import { copySigninFixtureWorkspace } from "../../app/config/runtime-isolation.js";
import { z } from "zod";
import { BrowserDocumentIdSchema, DuoKeyNameSchema, PROFILE_ENROLLMENT_EXTENSION_MODE } from "../../../models/config/duo-credential-store.js";
import type { Clock } from "../../../rules/time/clock.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { type BrowserRoots, type BrowserRootLaunch, type BrowserRootLaunchInput, type SignupBrowserRootInput } from "../../storage/browser-roots.js";
import { createTimeoutDeadlineScheduler } from "../scheduling/timeout-deadline-scheduler.js";
import type { DraftDuoAttempt, DraftDuoBrowserOwner, DraftDuoCapability, DraftDuoObservedContext, ProfileOnboardingDuoProvider } from "../../profiles/onboarding-duo.js";
import { COPY_DUO_FRAME_LIMIT, DUO_SCREENS, DuoFrameOriginSchema, DuoScreenSchema, type CopyDuoScreen, DuoDiagnosticExceptionTypeSchema, DuoPortalDiagnosticCodeSchema, ProfileOnboardingDuoEventSchema, ProfileOnboardingDuoFailureSchema, type ProfileOnboardingDuoEvent, type ProfileOnboardingDuoFailure } from "../../../models/profiles/profile.js";

export class ProfileOnboardingDuoProviderError extends Error {
  constructor(readonly kind: "unavailable" | "refused" | "unknown",
    readonly reason: ProfileOnboardingDuoFailure["causeTag"],
    cause?: unknown) {
    super("Duo onboarding provider could not complete.", cause === undefined ? undefined : { cause });
    this.name = "ProfileOnboardingDuoProviderError";
  }
}

class DuoDiagnosticReportError extends Error {
  constructor(error: unknown, original?: unknown) {
    super("Duo diagnostic reporting failed.", { cause: original === undefined ? error : new AggregateError([original, error]) });
    this.name = "DuoDiagnosticReportError";
  }
}

function reportDuoEvent(owner: DraftDuoBrowserOwner, event: ProfileOnboardingDuoEvent): void {
  try { owner.reportEvent(event); }
  catch (error) { throw new DuoDiagnosticReportError(error); }
}

const IdSchema = z.string().min(1).max(4096);
const ReceiptSchema = z.strictObject({ credentialId: IdSchema, requestId: z.uuid() });
const PendingSchema = z.strictObject({
  credentialId: IdSchema, privateKeyPkcs8: z.string().min(1).max(16384), publicKeySpki: z.string().min(1).max(16384),
  userHandle: z.string().min(1).max(4096).optional(), transport: z.literal("usb"),
  isResidentCredential: z.boolean(), createdAt: z.iso.datetime(),
});
const BrokerRequestSchema = z.discriminatedUnion("kind", [
  z.strictObject({ id: z.uuid(), kind: z.literal("enrollment-failed"), data: z.strictObject({ requestId: z.uuid(), reason: ProfileOnboardingDuoFailureSchema.shape.causeTag.extract(["aborted", "timed-out", "request-refused"]) }) }),
  z.strictObject({ id: z.uuid(), kind: z.literal("bind"), data: z.strictObject({
    documentId: BrowserDocumentIdSchema, tabId: z.number().int().nonnegative(), origin: z.url(), rpId: z.literal("duosecurity.com"),
  }) }),
  z.strictObject({ id: z.uuid(), kind: z.literal("persist"), data: PendingSchema }),
  z.strictObject({ id: z.uuid(), kind: z.literal("sign"), data: DuoAssertionRequestSchema }),
  z.strictObject({ id: z.uuid(), kind: z.literal("scope-lost"), data: z.strictObject({ requestId: z.uuid() }) }),
  z.strictObject({ id: z.uuid(), kind: z.literal("portal-accepted"), data: ReceiptSchema.extend({ name: DuoKeyNameSchema.optional() }) }),
  ...(["software-created", "exact-request"] as const).map(kind =>
    z.strictObject({ id: z.uuid(), kind: z.literal(kind), data: ReceiptSchema })),
]);
type BrokerRequest = z.infer<typeof BrokerRequestSchema>;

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

export interface OnboardingDuoProviderOptions {
  readonly browserRoots: BrowserRoots;
  readonly browserRoot: string;
  readonly extensionDirectory: string;
  readonly clock: Clock;
  readonly closeProofMs: number;
  readonly launcher?: PersistentContextLauncher;
  readonly platform?: NodeJS.Platform;
  readonly focus?: DuoBrowserFocus;
  readonly copySignin?: Readonly<{
    profile: Exclude<RuntimeProfile, "production">;
    credentials(): Readonly<{ userId: string; password: string }>;
    phone(): void;
    screens?(screens: readonly CopyDuoScreen[]): void;
    captureDeadlineMs?: number;
  }>;
}


const DUO_CAPTURE_DEADLINE_MS = 2000;
type DuoScreenCapture = Omit<CopyDuoScreen, "stage">;

/** A copy sign-in gate failure; it carries the Duo screens seen so far to its log entry. */
export class CopySigninDuoGateError extends Error {
  constructor(code: string, readonly screens: readonly CopyDuoScreen[], options: ErrorOptions) { super(code, options); }
}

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
  await Promise.all(frames.map(async ({ frame, origin }) => {
    if (origin !== "duo" && origin !== "ucsd-duo") return;
    try {
      // Page text is matched in the frame and only the screen name crosses back.
      const match = DuoScreenSchema.safeParse(await frame.evaluate(() => {
        // An object method: tsx wraps a named inner function in a __name helper the page realm lacks.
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
    } catch { /* a detached or crashed frame matches no screen */ }
  }));
  const top = allowlistedOrigin(page.url());
  const screen = DUO_SCREENS.find(name => found.has(name))
    ?? (top === "ucsd-sso" ? "sso-page" : top === "not-allowlisted" ? "unknown" : "duo-gate");
  return { screen, frames: frames.map(({ origin }) => origin), ...(all.length > COPY_DUO_FRAME_LIMIT ? { framesTruncated: true as const } : {}) };
}

/** Bounded so a slow page never holds back a click or the gate's own error. */
export async function duoScreenSnapshot(page: Page, deadlineMs = DUO_CAPTURE_DEADLINE_MS): Promise<DuoScreenCapture> {
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<DuoScreenCapture>(resolve => { timer = setTimeout(() => resolve({ screen: "capture-timeout", frames: [] }), deadlineMs); });
  try { return await Promise.race([readDuoScreen(page), timedOut]); } finally { clearTimeout(timer); }
}

async function workerCall(worker: Worker, method: "install" | "next" | "reply" | "stop" | "assertContext" | "browserInstall" | "browserFocus" | "browserPage" | "browserSelect" | "browserBounds" | "browserNext" | "browserReply" | "browserStop", args: readonly unknown[] = []): Promise<unknown> {
  try { return await worker.evaluate(async input => {
    const owner: unknown = Reflect.get(globalThis, "relayOnboarding");
    if (typeof owner !== "object" || owner === null) throw new Error("ONBOARDING_DUO_WORKER_UNAVAILABLE");
    const operation: unknown = Reflect.get(owner, input.method);
    if (typeof operation !== "function") throw new Error("ONBOARDING_DUO_WORKER_UNAVAILABLE");
    const result: unknown = await Reflect.apply(operation, owner, input.args);
    return result;
  }, { method, args }); }
  catch (error) {
    if (method === "next" || method === "browserNext") throw new ProfileOnboardingDuoProviderError("unknown", "browser-lifetime", error);
    throw error;
  }
}

const FIXTURE_SSO = "https://a5.ucsd.edu/tritON/profile/SAML2/Redirect/SSO";
const FIXTURE_SSO_FORM = `<!doctype html><form action="${FIXTURE_SSO}" method="post"><label for="ssousername">Username</label><input id="ssousername" name="urn:mace:ucsd.edu:sso:username"><label for="ssopassword">Password</label><input id="ssopassword" name="urn:mace:ucsd.edu:sso:password" type="password"><button name="_eventId_proceed">Sign in</button></form>`;

/**
 * A bound copy sign-in fixture runs the real owned browser headless against a synthetic UCSD SSO form with no network.
 * It records only digests of the submitted fields, then refuses the submission so Duo is never reached.
 */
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

export function createProfileOnboardingDuoProvider(options: OnboardingDuoProviderOptions): ProfileOnboardingDuoProvider {
  const workersClosedBeforeContext = new WeakSet<Worker>();
  function closingPollFailure(error: unknown, context: BrowserContext | undefined, worker: Worker | undefined): boolean {
    // Playwright's bundled target-close subtype inherits Error.name.
    return error instanceof ProfileOnboardingDuoProviderError && error.reason === "browser-lifetime"
      && error.cause instanceof Error && /^TargetClosedError\d*$/u.test(error.cause.constructor.name)
      && worker !== undefined && !workersClosedBeforeContext.has(worker) && context?.isClosed() === true;
  }
  function failureEvent(error: unknown, operation?: ProfileOnboardingDuoEvent["operation"], durationMs?: number): ProfileOnboardingDuoEvent {
    const exceptionType = DuoDiagnosticExceptionTypeSchema.safeParse(error instanceof Error ? error.name : undefined);
    const portalCode = DuoPortalDiagnosticCodeSchema.safeParse(error instanceof Error ? error.message : undefined);
    return { stage: "refused", detail: error instanceof ProfileOnboardingDuoProviderError ? error.reason : "backend", code: portalCode.success ? portalCode.data : error instanceof Error && error.message === "ONBOARDING_DUO_WORKER_UNAVAILABLE" ? "ONBOARDING_DUO_WORKER_UNAVAILABLE" : "ONBOARDING_DUO_PROVIDER_FAILED",
      ...(exceptionType.success ? { exceptionType: exceptionType.data } : {}),
      ...(operation === undefined ? {} : { operation }), ...(durationMs === undefined ? {} : { durationMs }),
      ...(error instanceof CopySigninDuoGateError && error.screens.length > 0 ? { screens: [...error.screens] } : {}) };
  }
  function slowOperation(owner: DraftDuoBrowserOwner, operation: NonNullable<ProfileOnboardingDuoEvent["operation"]>, started: number, original?: unknown): void {
    const durationMs = Math.max(0, options.clock.monotonicMs() - started);
    if (durationMs < 1000) return;
    try { reportDuoEvent(owner, { stage: "slow-operation", code: "ONBOARDING_DUO_SLOW_OPERATION", operation, durationMs }); }
    catch (error) { throw new DuoDiagnosticReportError(error, original); }
  }
  const browserLauncher = options.launcher ?? DEFAULT_BROWSER_LAUNCHER;
  const focus = options.focus ?? createDuoBrowserFocus(options.closeProofMs, options.platform);
  const probeOptions = createNativeBrowserProbe({ clock: options.clock, scheduler: createTimeoutDeadlineScheduler(options.clock),
    closeProofMs: options.closeProofMs, launchTimeoutMs: options.closeProofMs, signal: new AbortController().signal, launcher: browserLauncher });
  type ProviderSession = {
    attempt: DraftDuoAttempt; profileDirectory: string; context?: BrowserContext; launching?: Promise<BrowserContext>; worker?: Worker;
    capability?: DraftDuoCapability; credentialId?: string; requestId?: string; keyRequested?: boolean; accepted: boolean; revoked: boolean;
    startup?: Promise<void>; pump?: Promise<void>;
    pollFailures: Set<ProfileOnboardingDuoProviderError>;
    reportFailure: (error: Error) => Promise<void>; reporting?: Promise<void>; failure?: ProfileOnboardingDuoProviderError; retentionFailed?: boolean; stopFailureAfterSettlement?: ProfileOnboardingDuoProviderError; expiry?: ReturnType<typeof setTimeout>; close?: Promise<Readonly<{ state: "closed" | "uncertain" }>>;
    enrollmentRequestId?: string;
  };

  type OwnedBrowser = {
    owner: DraftDuoBrowserOwner; profileDirectory: string; launch: BrowserRootLaunch; rootInput: BrowserRootLaunchInput; context?: BrowserContext; worker?: Worker;
    launching?: Promise<BrowserContext>; startup?: Promise<void>; pump?: Promise<void>; setup?: Page; setupOpening?: Promise<Page>; portal?: Page; portalOpening?: Promise<void>;
    enrollingCopy?: true;
    revoked: boolean; contextClosed: boolean; launchStarted: boolean; closureFailure?: unknown; pumpFailure?: unknown; close?: Promise<Readonly<{ state: "closed" | "uncertain" }>>;
    targets: Map<Page, { tabId: number; windowId: number }>; relayTarget?: NativeFocusTarget;
    process?: OwnedBrowserProcess; draining?: Promise<void>; profileRemovalProved?: true;
  };
  let browser: OwnedBrowser | undefined;
  let copyPhonePrompted = false;
  let windowState: ProfileOnboardingBrowser = { state: "closed", generation: 0 };
  let reopening: Promise<void> | undefined;
  let reopeningGeneration: number | undefined;
  let reopeningOwner: DraftDuoBrowserOwner | undefined;
  function browserState(operationId: string): ProfileOnboardingBrowser {
    if (browser && browser.owner.operationId !== operationId) return { state: "checking", generation: 0 };
    return windowState;
  }
  const closedWindow = () => { if (windowState.state !== "reopening") windowState = { state: "closed", generation: windowState.generation }; };
  let active: ProviderSession | undefined;
  let stopping: Promise<void> | undefined;
  function browserCurrent(session: OwnedBrowser): void {
    if (stopping !== undefined || browser !== session || session.revoked) throw new ProfileOnboardingDuoProviderError("refused", "revoked");
    session.owner.assertCurrent();
  }
  const sameOwner = (a: DraftDuoBrowserOwner, b: Pick<DraftDuoBrowserOwner, "operationId" | "profileId" | "accountId" | "generation">): boolean =>
    a.operationId === b.operationId && a.profileId === b.profileId && a.accountId === b.accountId && a.generation === b.generation;


  const keyMayExist = (session: ProviderSession): boolean => session.keyRequested === true || session.requestId !== undefined;
  const failureKind = (session: ProviderSession) => keyMayExist(session) ? "unknown" as const : "refused" as const;

  function current(session: ProviderSession): void {
    if (active !== session || session.revoked || options.clock.nowMs() >= Date.parse(session.attempt.expiresAt)) throw new ProfileOnboardingDuoProviderError("refused", "revoked");
    if (!browser || !sameOwner(browser.owner, session.attempt)) throw new ProfileOnboardingDuoProviderError("refused", "scope");
    browserCurrent(browser);
    session.capability?.assertCurrent();
  }

  async function observedCurrent(session: ProviderSession): Promise<void> {
    current(session);
    if (!session.worker) throw new ProfileOnboardingDuoProviderError("unknown", "scope");
    await workerCall(session.worker, "assertContext");
    current(session);
  }

  async function scoped<T>(session: ProviderSession, operation: () => Promise<T>): Promise<T> {
    await observedCurrent(session);
    const result = await operation();
    await observedCurrent(session);
    return result;
  }

  async function dispatch(session: ProviderSession, request: BrokerRequest): Promise<unknown> {
    current(session);
    if (request.kind === "enrollment-failed") {
      if (session.enrollmentRequestId !== request.data.requestId) throw new ProfileOnboardingDuoProviderError("unknown", "scope");
      if (browser) reportDuoEvent(browser.owner, { stage: request.data.reason === "request-refused" ? "refused" : request.data.reason, requestId: request.data.requestId });
      throw new ProfileOnboardingDuoProviderError(failureKind(session), request.data.reason);
    }
    if (request.kind === "scope-lost") throw new ProfileOnboardingDuoProviderError(failureKind(session), "scope");
    if (request.kind === "bind") throw new ProfileOnboardingDuoProviderError("refused", "scope");
    const capability = session.capability;
    if (!capability) throw new ProfileOnboardingDuoProviderError("refused", "scope");
    if (request.kind === "persist") {
      if (session.credentialId) throw new ProfileOnboardingDuoProviderError("refused", "scope");
      session.keyRequested = true;
      const result = await scoped(session, () => capability.persistPending(request.data));
      current(session);
      session.credentialId = request.data.credentialId;
      return result;
    }
    if (request.kind === "sign") {
      if (request.data.credentialId !== session.credentialId) throw new ProfileOnboardingDuoProviderError("refused", "scope");
      return scoped(session, () => capability.signAssertion(request.data));
    }
    if (!("credentialId" in request.data)) throw new ProfileOnboardingDuoProviderError("unknown", "provider");
    const { credentialId, requestId } = request.data;
    if (request.kind === "software-created") {
      if (session.requestId || credentialId !== session.credentialId) throw new ProfileOnboardingDuoProviderError("refused", "scope");
      await scoped(session, () => capability.recordCeremony({ credentialId, requestId }));
      current(session);
      session.credentialId = credentialId; session.requestId = requestId;
      return { observed: true };
    }
    if (credentialId !== session.credentialId || !session.requestId) throw new ProfileOnboardingDuoProviderError("refused", "scope");
    if (request.kind === "portal-accepted" && requestId !== session.requestId) throw new ProfileOnboardingDuoProviderError("refused", "scope");
    const enrollmentRequestId = session.requestId;
    await scoped(session, async () => {
      await capability.recordPortalAcceptance({ credentialId, requestId: enrollmentRequestId,
        acceptance: request.kind === "portal-accepted" ? "portal-accepted" : "exact-credential-request",
        ...(request.kind === "portal-accepted" && request.data.name !== undefined ? { name: request.data.name } : {}) });
      session.accepted = true;
    });
    current(session);
    await selectSetup(session);
    return { observed: true };
  }

  function reportFailure(session: ProviderSession, error: unknown, operation?: ProfileOnboardingDuoEvent["operation"], durationMs?: number): Promise<void> {
    if (session.reporting) return session.reporting;
    if (session.accepted) { session.revoked = true; clearTimeout(session.expiry); return Promise.resolve(); }
    session.revoked = true;
    clearTimeout(session.expiry);
    const failure = error instanceof ProfileOnboardingDuoProviderError
      ? keyMayExist(session) && error.kind !== "unknown" ? new ProfileOnboardingDuoProviderError("unknown", error.reason, error) : error
      : new ProfileOnboardingDuoProviderError(failureKind(session), "provider", error);
    session.failure = failure;
    session.reporting = (async () => {
      try {
        if (session.capability && failure.kind === "unknown") await session.capability.retainUnknown({ kind: failure.kind, causeTag: failure.reason });
        // A captured key stays Unknown; physical closure still proves custody.
        if (!(failure.reason === "browser-lifetime" && session.capability && session.requestId)) {
          await session.reportFailure(failure);
        }
      } catch (retentionError) {
        session.retentionFailed = true;
        session.failure = new ProfileOnboardingDuoProviderError("unknown", "provider", new AggregateError([error, retentionError]));
      }
      try { await selectSetup(session); }
      catch (selectionError) { session.failure = new ProfileOnboardingDuoProviderError(session.failure?.kind ?? failure.kind, session.failure?.reason ?? failure.reason,
        new AggregateError([session.failure ?? failure, selectionError], "onboarding-setup-selection-failed")); }
      if (browser && !(error instanceof DuoDiagnosticReportError)
        && !(error instanceof ProfileOnboardingDuoProviderError && error.cause instanceof DuoDiagnosticReportError)) {
        try { reportDuoEvent(browser.owner, failureEvent(error, operation, durationMs)); }
        catch (reportError) { session.failure = new ProfileOnboardingDuoProviderError(session.failure?.kind ?? failure.kind,
          session.failure?.reason ?? failure.reason, new AggregateError([session.failure, reportError])); }
      }
    })();
    return session.reporting;
  }

  function retainPollFailure(session: ProviderSession, error: ProfileOnboardingDuoProviderError): void {
    session.pollFailures.add(error);
    if (session.failure !== error) session.failure = new ProfileOnboardingDuoProviderError(
      session.failure?.kind ?? "unknown", session.failure?.reason ?? "browser-lifetime",
      session.failure === undefined ? error : new AggregateError([session.failure, ...session.pollFailures]));
  }

  async function close(session: ProviderSession): Promise<Readonly<{ state: "closed" | "uncertain" }>> {
    if (session.close) return session.close;
    session.revoked = true; clearTimeout(session.expiry);
    session.close = (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let expired = false;
      let stopFailure: ProfileOnboardingDuoProviderError | undefined;
      try {
        await Promise.race([(async () => {
          await Promise.allSettled([session.startup]);
          clearTimeout(session.expiry);
          if (expired) throw new ProfileOnboardingDuoProviderError("unknown", "browser-lifetime");
          await session.reporting;
          if (session.retentionFailed) throw session.failure ?? new ProfileOnboardingDuoProviderError("unknown", "provider");
          if (session.capability && keyMayExist(session) && !session.accepted) await session.capability.retainUnknown({ kind: "unknown", causeTag: "browser-lifetime" });
          if (expired) throw new ProfileOnboardingDuoProviderError("unknown", "browser-lifetime");
          if (!session.worker) throw new ProfileOnboardingDuoProviderError("unknown", "worker");
          if (!browser?.contextClosed) {
            try { await workerCall(session.worker, "stop"); }
            catch (error) { stopFailure = new ProfileOnboardingDuoProviderError("unknown", "worker", error); }
          }
          await session.pump;
          await session.reporting;
          if (session.retentionFailed) throw session.failure ?? new ProfileOnboardingDuoProviderError("unknown", "provider");
          if (expired) throw new ProfileOnboardingDuoProviderError("unknown", "browser-lifetime");
          if (stopFailure !== undefined) { session.stopFailureAfterSettlement = stopFailure; throw stopFailure; }
          if (active === session) active = undefined;
        })(), new Promise<never>((_resolve, reject) => { timer = setTimeout(() => { expired = true; reject(new ProfileOnboardingDuoProviderError("unknown", "browser-lifetime")); }, options.closeProofMs); })]);
        return { state: "closed" as const };
      } catch (error) {
        const causes = [...new Set([session.failure, ...session.pollFailures, stopFailure, error].filter(value => value !== undefined))];
        session.failure = new ProfileOnboardingDuoProviderError("unknown", "browser-lifetime", causes.length === 1
          ? causes[0] : new AggregateError(causes, "onboarding attempt closure unproved"));
        return { state: "uncertain" as const };
      } finally { clearTimeout(timer); }
    })();
    return session.close;
  }
  async function closeBrowser(session: OwnedBrowser): Promise<Readonly<{ state: "closed" | "uncertain" }>> {
    if (session.close) return session.close;
    session.revoked = true;
    session.close = (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let expired = false;
      let workerStopFailure: unknown;
      let attemptFailure: ProfileOnboardingDuoProviderError | undefined;
      const started = options.clock.monotonicMs();
      const progress: { operation: NonNullable<ProfileOnboardingDuoEvent["operation"]> } = { operation: "close-attempt" };
      try {
        session.draining = (async () => {
          const attempt = active;
          if (attempt) {
            if (!sameOwner(session.owner, attempt.attempt) || attempt.profileDirectory !== session.profileDirectory
              || attempt.context !== session.context || attempt.worker !== session.worker) throw new ProfileOnboardingDuoProviderError("unknown", "scope");
            // An unproved attempt still closes Chromium under this deadline; its failure keeps the closure uncertain.
            if ((await close(attempt)).state !== "closed") {
              if (attempt.stopFailureAfterSettlement === undefined) attemptFailure = attempt.failure ?? new ProfileOnboardingDuoProviderError("unknown", "provider");
              else workerStopFailure = attempt.stopFailureAfterSettlement;
            }
          }
          progress.operation = "close-launch";
          await session.launching;
          session.launch.closing();
          if (session.launchStarted) {
            if (!session.context) throw new ProfileOnboardingDuoProviderError("unknown", "browser-lifetime");
            if (session.worker && !session.contextClosed && attemptFailure === undefined) {
              progress.operation = "close-worker";
              try { await workerCall(session.worker, "browserStop"); }
              catch (error) { workerStopFailure = workerStopFailure === undefined ? error : new AggregateError([workerStopFailure, error]); }
            }
            const pages = [...new Set([...session.context.pages(), ...(session.setup ? [session.setup] : []), ...(session.portal ? [session.portal] : [])])];
            progress.operation = "close-pages";
            for (const page of pages) if (!page.isClosed()) await page.close({ runBeforeUnload: false });
            progress.operation = "close-context";
            if (session.process) await session.process.stop(options.closeProofMs, true);
            await session.context.close();
            if (!session.contextClosed || session.context.pages().length || pages.some(page => !page.isClosed())) throw new ProfileOnboardingDuoProviderError("unknown", "browser-lifetime");
          }
          if (attemptFailure !== undefined) throw attemptFailure;
          progress.operation = "close-callbacks";
          await Promise.allSettled([session.startup, session.setupOpening, session.portalOpening]);
          progress.operation = "close-pump";
          await session.pump;
          if (expired) throw new ProfileOnboardingDuoProviderError("unknown", "browser-lifetime");
          if (browser !== session || active !== undefined && active !== attempt) throw new ProfileOnboardingDuoProviderError("unknown", "scope");
          session.launch.closed();
          progress.operation = "close-native-proof";
          await options.browserRoots.withUnused(session.profileDirectory, probeOptions, async ({ remove }) => {
            if (expired) throw new ProfileOnboardingDuoProviderError("unknown", "browser-lifetime");
            remove();
          }, session.rootInput);
          session.profileRemovalProved = true;
          if (expired) throw new ProfileOnboardingDuoProviderError("unknown", "browser-lifetime");
          if (active === attempt) active = undefined;
          if (browser === session) browser = undefined;
          closedWindow();
        })();
        await Promise.race([session.draining, new Promise<never>((_resolve, reject) => { timer = setTimeout(() => { expired = true; reject(new ProfileOnboardingDuoProviderError("unknown", "browser-lifetime")); }, options.closeProofMs * 2); })]);
        return { state: "closed" as const };
      } catch (error) {
        let closureFailure = error;
        try { reportDuoEvent(session.owner, failureEvent(error, progress.operation, Math.max(0, options.clock.monotonicMs() - started))); }
        catch (diagnostic) { closureFailure = new DuoDiagnosticReportError(diagnostic, error); }
        try { session.launch.uncertain(closureFailure); } catch (failure) { closureFailure = failure; }
        windowState = { state: "failed", generation: windowState.generation, code: progress.operation === "close-native-proof" ? "DUO_SETUP_FILES_BUSY" : "DUO_SETUP_STOP_FAILED" };
        const failures = [...new Set([attemptFailure, workerStopFailure, closureFailure].filter(failure => failure !== undefined))];
        session.closureFailure = failures.length === 1 ? failures[0] : new AggregateError(failures, "onboarding browser closure unproved"); return { state: "uncertain" as const }; }
      finally { clearTimeout(timer); }
    })();
    return session.close;
  }
  // Copy sign-in policy applies only to the sign-up browser; Duo re-enrollment keeps ordinary Open Duo behaviour.
  const copySetup = (session: OwnedBrowser) => options.copySignin !== undefined && session.owner.readState().state === PROFILE_ONBOARDING_STATE;
  async function ownedPage(session: OwnedBrowser, url: string, install = false): Promise<Page> {
    const { context, worker } = session;
    if (!context || !worker) throw new ProfileOnboardingDuoProviderError("unavailable", "worker");
    const token = randomUUID(), marker = `about:blank#relay-target=${token}`;
    const opened = context.waitForEvent("page", { predicate: page => page.waitForURL(marker, { waitUntil: "commit", timeout: options.closeProofMs }).then(() => true, () => false), timeout: options.closeProofMs });
    const [page, raw] = await Promise.all([opened, workerCall(worker, install ? "browserInstall" : "browserPage", install ? [token, copySetup(session)] : [marker])]);
    const target = z.strictObject({ tabId: z.number().int().nonnegative(), windowId: z.number().int().nonnegative(), url: z.literal(marker) }).parse(raw);
    browserCurrent(session);
    if (page.url() !== target.url) throw new ProfileOnboardingDuoProviderError("refused", "scope");
    session.targets.set(page, target);
    if (!install) await page.goto(url, { waitUntil: "domcontentloaded", timeout: options.closeProofMs });
    browserCurrent(session);
    return page;
  }
  async function selectPage(session: OwnedBrowser, page: Page): Promise<void> {
    browserCurrent(session);
    const target = session.targets.get(page);
    if (!target || !session.worker || page.isClosed()) throw new ProfileOnboardingDuoProviderError("refused", "scope");
    const url = page.url();
    await workerCall(session.worker, "browserSelect", [target.tabId, target.windowId]);
    browserCurrent(session);
    if (page.url() !== url) throw new ProfileOnboardingDuoProviderError("refused", "scope");
  }
  async function selectSetup(resource: ProviderSession): Promise<void> {
    const session = browser;
    if (!session || session.revoked || session.enrollingCopy || !session.setup || session.setup.isClosed()) return;
    if (session.context !== resource.context || session.worker !== resource.worker || session.profileDirectory !== resource.profileDirectory || !sameOwner(session.owner, resource.attempt)) throw new ProfileOnboardingDuoProviderError("refused", "scope");
    if (!session.worker || session.setup.url() !== new URL("options.html", session.worker.url()).href) throw new ProfileOnboardingDuoProviderError("refused", "scope");
    await selectPage(session, session.setup);
  }
  async function recoverBrowser(owner: DraftDuoBrowserOwner, generation: number): Promise<void> {
    if (stopping !== undefined) throw new ProfileOnboardingDuoProviderError("refused", "revoked");
    if (reopening) {
      if (reopeningGeneration !== generation || reopeningOwner === undefined || !sameOwner(reopeningOwner, owner)) throw new ProfileOnboardingDuoProviderError("refused", "scope");
      return reopening;
    }
    owner.assertCurrent();
    if (generation !== windowState.generation || browser && !sameOwner(browser.owner, owner)) throw new ProfileOnboardingDuoProviderError("refused", "scope");
    reopeningGeneration = generation;
    reopeningOwner = owner;
    const previous = browser;
    windowState = { state: "reopening", generation };
    reopening = (async () => {
      if (previous) {
        previous.revoked = true;
        let expired = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let code: "DUO_SETUP_STOP_FAILED" | "DUO_SETUP_FILES_BUSY" = "DUO_SETUP_STOP_FAILED";
        try {
          const check = () => { if (expired || browser !== previous) throw new Error("DUO_SETUP_STOP_FAILED"); };
          await Promise.race([(async () => {
            if (!previous.process) throw new Error("DUO_SETUP_STOP_FAILED");
            await previous.process.stop(options.closeProofMs); check();
            await Promise.allSettled([previous.launching, previous.draining, previous.startup, previous.setupOpening, previous.portalOpening, previous.pump]); check();
            const attempt = active;
            if (attempt) {
              if (!sameOwner(owner, attempt.attempt)) throw new Error("DUO_SETUP_STOP_FAILED");
              await Promise.allSettled([attempt.startup, attempt.pump, attempt.reporting]); check();
              if (attempt.retentionFailed) throw attempt.failure ?? new Error("DUO_SETUP_STOP_FAILED");
              if (!attempt.accepted && attempt.capability && keyMayExist(attempt)) await attempt.capability.retainUnknown({ kind: "unknown", causeTag: "browser-lifetime" });
              check(); clearTimeout(attempt.expiry);
            }
            if (previous.context && (!previous.contextClosed || previous.context.pages().some(page => !page.isClosed()))) throw new Error("DUO_SETUP_STOP_FAILED");
            code = "DUO_SETUP_FILES_BUSY";
            await previous.launch.recover(probeOptions, check, async () => {
              check();
              if (previous.profileRemovalProved) {
                if (lstatSync(previous.profileDirectory, { throwIfNoEntry: false }) !== undefined) throw new Error("DUO_SETUP_FILES_BUSY");
              } else {
                await options.browserRoots.withUnused(previous.profileDirectory, probeOptions, async ({ remove }) => { check(); remove(); }, previous.rootInput);
                previous.profileRemovalProved = true;
              }
              check();
            });
            check();
            if (active === attempt) active = undefined;
            browser = undefined;
          })(), new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => { expired = true; reject(new Error(code)); }, options.closeProofMs * 2);
          })]);
        } catch (cause) {
          windowState = { state: "failed", generation, code };
          throw new Error(code, { cause });
        } finally { clearTimeout(timer); }
      }
      owner.assertCurrent();
      windowState = { state: "closed", generation };
    })();
    try { await reopening; }
    finally { reopening = undefined; reopeningGeneration = undefined; reopeningOwner = undefined; }
  }
  async function waitForManualUcsdSignIn(page: Page, session: OwnedBrowser): Promise<void> {
    const attempt = active !== undefined && sameOwner(session.owner, active.attempt) ? active : undefined;
    // shortcut: same 10-minute sign-up attempt window as profile-onboarding start, including when the portal opens before a method starts
    const deadline = attempt === undefined ? options.clock.nowMs() + 600_000 : Date.parse(attempt.attempt.expiresAt);
    for (;;) {
      browserCurrent(session);
      if (session.portal !== page || page.isClosed() || duoSignInHost(page.url())) return;
      const remaining = deadline - options.clock.nowMs();
      if (remaining <= 0) break;
      await new Promise(resolve => setTimeout(resolve, Math.min(20, Math.max(1, remaining))));
    }
    const cause = new Error("sign-in wait");
    cause.name = "TimeoutError";
    throw new Error("UCSD_SSO_SUBMIT_TIMEOUT", { cause });
  }

  async function enrollCopy(session: OwnedBrowser, page: Page, landing: "sso-form" | "duo",
    copy: NonNullable<OnboardingDuoProviderOptions["copySignin"]>, snapshots: CopyDuoScreen[]): Promise<void> {
    if (landing === "sso-form") {
      try {
        await submitPinnedUcsdSsoCredentials(page, async () => copy.credentials(), () => browserCurrent(session),
          options.closeProofMs, "/tritON/profile/SAML2/Redirect/SSO");
      } catch { throw new Error("UCSD_SSO_FIELDS"); }
    }
    const duo = (url: URL) => url.hostname !== "duo.ucsd.edu" && duoSignInHost(url.href);
    const timeout = 120_000;
    await page.waitForURL(duo, { timeout });
    const ownedDuoOrigin = () => {
      browserCurrent(session);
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
      await selectPage(session, page);
      current();
      const target = await locator.elementHandle({ timeout });
      try {
        current();
        if (approval === "phone") {
          if (copyPhonePrompted) throw new Error("copy-signin-duo-phone-already-requested");
          copyPhonePrompted = true;
        }
        await target.click({ timeout });
        if (approval === "phone") copy.phone();
      } finally { await target.dispose(); }
      if (approval === "phone") ownedDuoOrigin();
      else current();
    };
    // Held in memory: the gate error's log entry carries them and openPortal hands them to the launcher.
    const snapshot = async (stage: CopyDuoScreen["stage"]) => {
      try { if (!page.isClosed()) snapshots.push({ stage, ...await duoScreenSnapshot(page, copy.captureDeadlineMs) }); } catch { /* evidence never masks the gate's own outcome */ }
    };
    const timedOut = (code: string) => (cause: unknown) => {
      if (cause instanceof Error && cause.name === "TimeoutError") throw new CopySigninDuoGateError(code, [...snapshots], { cause });
      throw cause;
    };
    const add = control(/^Add a device\b/iu);
    const other = control(/^Other options$/iu);
    await add.or(other).first().waitFor({ timeout }).catch(async (cause: unknown) => { await snapshot("gate"); timedOut("copy-signin-duo-gate-unavailable")(cause); });
    if (!await add.isVisible()) {
      await snapshot("gate");
      await click(other);
      await snapshot("push-options");
      await click(control(/^(?:Verified )?Duo Push\b/iu), "phone");
      await add.waitFor({ timeout }).catch(async (cause: unknown) => { await snapshot("after-push"); timedOut("copy-signin-duo-push-unanswered")(cause); });
      origin = ownedDuoOrigin();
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
    const deadline = options.clock.monotonicMs() + timeout;
    for (;;) {
      current();
      const result = session.owner.readState().methods.key.state;
      if (result === "complete") break;
      if (result !== "pending" || options.clock.monotonicMs() >= deadline) throw new Error("copy-signin-duo-receipt-unavailable");
      await new Promise<void>(resolve => setTimeout(resolve, 100));
    }
    if (!await add.isVisible()) await click(next);
  }

  // The launcher prints which Duo screens showed, since the onboarding browser profile is removed at close.
  async function openPortal(session: OwnedBrowser): Promise<void> {
    const snapshots: CopyDuoScreen[] = [];
    try { await openPortalNow(session, snapshots); }
    finally { if (snapshots.length > 0) options.copySignin?.screens?.(snapshots); }
  }
  async function openPortalNow(session: OwnedBrowser, snapshots: CopyDuoScreen[]): Promise<void> {
    browserCurrent(session);
    const context = session.context;
    if (!context) throw new ProfileOnboardingDuoProviderError("unavailable", "provider");
    if (session.portal?.isClosed()) { session.portal = undefined; session.portalOpening = undefined; }
    if (!session.portalOpening) session.portalOpening = (async () => {
      const started = options.clock.monotonicMs();
      try {
        const page = session.portal ?? await ownedPage(session, "about:blank");
        session.portal = page; browserCurrent(session);
        await selectPage(session, page);
        await page.goto("https://duo.ucsd.edu", { waitUntil: "domcontentloaded", timeout: options.closeProofMs }).catch((cause: unknown) => {
          if (cause instanceof Error && cause.name === "TimeoutError") throw new Error("UCSD_DUO_NAVIGATION_TIMEOUT", { cause });
          throw cause;
        });
        browserCurrent(session);
        const landing = await waitForUcsdDuoSignIn(page, () => browserCurrent(session), options.closeProofMs);
        browserCurrent(session);
        if (options.copySignin !== undefined && copySetup(session)) {
          session.enrollingCopy = true;
          try { await enrollCopy(session, page, landing, options.copySignin, snapshots); }
          finally { delete session.enrollingCopy; }
        } else if (landing === "sso-form") await waitForManualUcsdSignIn(page, session);
        browserCurrent(session);
      } catch (error) {
        try { reportDuoEvent(session.owner, failureEvent(error, "portal-open", Math.max(0, options.clock.monotonicMs() - started))); }
        catch (diagnostic) { throw new DuoDiagnosticReportError(diagnostic, error); }
        throw new ProfileOnboardingDuoProviderError("refused", "scope", error);
      }
    })();
    const opening = session.portalOpening;
    try { await opening; }
    catch (error) {
      if (!copySetup(session) && session.portalOpening === opening) delete session.portalOpening;
      if (session.portal && trustedPortalUrl(session.portal.url())) await focusPage(session, session.portal);
      throw error;
    }
    browserCurrent(session);
    const page = session.portal;
    if (session.portalOpening !== opening || !page || page.isClosed()) throw new ProfileOnboardingDuoProviderError("refused", "scope");
    const url = new URL(page.url());
    if (!trustedPortalUrl(url.href)) throw new ProfileOnboardingDuoProviderError("refused", "scope");
    await focusPage(session, page);
    if (page.url() !== url.href) throw new ProfileOnboardingDuoProviderError("refused", "scope");
  }
  async function focusPage(session: OwnedBrowser, page: Page): Promise<void> {
    browserCurrent(session);
    await selectPage(session, page); browserCurrent(session);
    try {
      if (!session.worker) throw new ProfileOnboardingDuoProviderError("unavailable", "worker");
      await workerCall(session.worker, "browserFocus"); browserCurrent(session);
      if (!session.context) throw new ProfileOnboardingDuoProviderError("unavailable", "provider");
      await focus.show(session.context, page);
    }
    catch (error) {
      browserCurrent(session);
      reportDuoEvent(session.owner, { ...failureEvent(error, "browser-focus"), code: "ONBOARDING_DUO_FOCUS_FAILED" });
      if ((options.platform ?? process.platform) !== "darwin") throw new ProfileOnboardingDuoProviderError("unavailable", "provider", error);
    }
    browserCurrent(session);
  }
  async function showBrowser(owner: DraftDuoBrowserOwner): Promise<void> {
    if (stopping !== undefined) throw new ProfileOnboardingDuoProviderError("refused", "revoked");
    owner.assertCurrent();
    if (browser) {
      if (!sameOwner(browser.owner, owner)) throw new ProfileOnboardingDuoProviderError("refused", "busy");
      const previous = browser;
      if (previous.revoked || previous.contextClosed) {
        if ((await closeBrowser(previous)).state !== "closed") throw new ProfileOnboardingDuoProviderError("unknown", "browser-lifetime", previous.closureFailure);
        owner.assertCurrent();
        if (previous.pumpFailure !== undefined) throw new ProfileOnboardingDuoProviderError("unknown", "worker", previous.pumpFailure);
        return showBrowser(owner);
      }
      browserCurrent(previous); await previous.startup; browserCurrent(previous);
      if (!previous.worker || !previous.context) throw new ProfileOnboardingDuoProviderError("unavailable", "provider");
      const setupUrl = new URL("options.html", previous.worker.url()).href;
      if (previous.setupOpening || !previous.setup || previous.setup.isClosed()) {
        previous.setupOpening ??= (async () => {
          const page = await ownedPage(previous, setupUrl); browserCurrent(previous);
          return page;
        })();
        previous.setup = await previous.setupOpening; browserCurrent(previous);
        previous.setupOpening = undefined;
      }
      if (previous.setup.url() !== setupUrl) throw new ProfileOnboardingDuoProviderError("refused", "scope");
      await focusPage(previous, previous.setup);
      if (previous.setup.url() !== setupUrl) throw new ProfileOnboardingDuoProviderError("refused", "scope");
      return;
    }
    if (!Number.isFinite(options.closeProofMs) || options.closeProofMs <= 0) throw new ProfileOnboardingDuoProviderError("refused", "revoked");
    try {
      if (!isAbsolute(options.browserRoot) || realpathSync(options.browserRoot) !== options.browserRoot || !isAbsolute(options.extensionDirectory)) throw new Error("root");
      const root = process.platform === "win32" ? lstatSync(options.browserRoot, { bigint: true }) : lstatSync(options.browserRoot);
      if (!root.isDirectory() || root.isSymbolicLink() || privatePathRejects(options.browserRoot, root, "private")) throw new Error("root");
    } catch { throw new ProfileOnboardingDuoProviderError("unavailable", "browser-root"); }
    const ownerIdentity={operationId:owner.operationId,profileId:owner.profileId,accountId:owner.accountId,generation:owner.generation};
    const assertOwner=()=>{if(stopping!==undefined)throw new ProfileOnboardingDuoProviderError("refused","revoked");owner.assertCurrent();if(!sameOwner(owner,ownerIdentity))throw new ProfileOnboardingDuoProviderError("refused","scope");};
    const request: SignupBrowserRootInput = { profileId: owner.profileId, profileRoot: options.browserRoot,
      credentialFingerprint: null, owner: { kind: "signup", operationId: owner.operationId, accountId: owner.accountId, providerGeneration: owner.generation } };
    const prior = options.browserRoots.signupRoot(request);
    if(readdirSync(options.browserRoot).some(name=>prior === undefined || name!==basename(prior.profileDirectory))) {
      throw new ProfileOnboardingDuoProviderError("unknown","browser-root");
    }
    if (prior !== undefined && lstatSync(prior.profileDirectory, { throwIfNoEntry: false }) !== undefined) {
      await options.browserRoots.withUnused(prior.profileDirectory, probeOptions, async ({ remove }) => { assertOwner(); remove(); }, prior);
      assertOwner();
    }
    assertOwner();
    const relayTarget = await focus.captureRelay().catch((error: unknown) => {
      throw new ProfileOnboardingDuoProviderError("unavailable", "provider", error);
    });
    assertOwner();
    const launch = options.browserRoots.beginSignupLaunch(request), rootInput = launch.input, profileDirectory = rootInput.profileDirectory;
    windowState = { state: "opening", generation: windowState.generation + 1 };
    const generation = windowState.generation;
    const session: OwnedBrowser = { owner, profileDirectory, launch, rootInput, revoked: false, contextClosed: false, launchStarted: false, targets: new Map(), relayTarget };
    browser = session;
    const setupStarted = options.clock.monotonicMs();
    session.startup = (async () => {
      mkdirSync(session.profileDirectory, { mode: 0o700 });
      mkdirSync(join(session.profileDirectory, "Default"), { mode: 0o700 });
      writeFileSync(join(session.profileDirectory, "Default", "Preferences"), JSON.stringify({ credentials_enable_service: false, profile: { password_manager_enabled: false } }), { mode: 0o600, flag: "wx" });
      const extensionDirectory = join(session.profileDirectory, "relay-extension");
      try { stageFastDuoExtension(options.extensionDirectory, extensionDirectory, PROFILE_ENROLLMENT_EXTENSION_MODE); }
      catch (error) { throw new ProfileOnboardingDuoProviderError("unavailable", "browser-root", error); }
      session.launchStarted = true;
      session.launching = browserLauncher.launch({ profileDirectory: session.profileDirectory, headless: false,
        extensionDirectory, acceptDownloads: false, downloadsPath: session.profileDirectory, viewport: null, timeoutMs: options.closeProofMs, ownedProcess: process => { session.process = process; process.onExit(() => { if (browser === session) closedWindow(); }); }, disablePasswordManager: true }).then(context => {
        session.context = context;
        context.on("close", () => {
          session.contextClosed = true;
          if (browser === session) {
            if (session.process?.exited()) closedWindow();
            else if (windowState.state === "open" || windowState.state === "opening") windowState = { state: "checking", generation: windowState.generation };
          }
          // Context closure precedes native profile release; the next owner operation proves cleanup.
          if (!session.close) {
            session.revoked = true;
            if (active) {
              if (active.accepted || active.requestId) active.revoked = true;
              else void reportFailure(active, new ProfileOnboardingDuoProviderError(keyMayExist(active) ? "unknown" : "unavailable", "browser-lifetime"));
              void close(active);
            }
          }
        });
        return context;
      });
      const context = await session.launching;
      browserCurrent(session);
      session.launch.opened();
      if (session.contextClosed) throw new ProfileOnboardingDuoProviderError("unknown", "browser-lifetime");
      session.worker = context.serviceWorkers().find(worker => worker.url().startsWith("chrome-extension://") && worker.url().endsWith("/src/relay-background.js"))
        ?? await context.waitForEvent("serviceworker", { predicate: worker => worker.url().startsWith("chrome-extension://") && worker.url().endsWith("/src/relay-background.js"), timeout: options.closeProofMs });
      browserCurrent(session);
      const worker = session.worker;
      worker.on("close", () => { if (!context.isClosed()) workersClosedBeforeContext.add(worker); });
      const setupUrl = new URL("options.html", worker.url()).href;
      session.setup = await ownedPage(session, setupUrl, true);
      browserCurrent(session);
      session.pump = (async () => {
        while (!session.revoked) {
          const raw = await workerCall(worker, "browserNext");
          if (raw === null && session.revoked) return;
          const request = z.discriminatedUnion("kind", [
            z.strictObject({ id: z.uuid(), kind: z.enum(["state", "portal", "portal-show", "start", "cancel", "confirm"]), method: z.literal("key").optional(), attemptId: z.uuid().optional() }),
            z.strictObject({ id: z.uuid(), kind: z.literal("return") }),
            z.strictObject({ id: z.uuid(), kind: z.literal("window-closed") }),
            z.strictObject({ id: z.uuid(), kind: z.literal("event"), event: ProfileOnboardingDuoEventSchema }),
          ]).parse(raw);
          const started = options.clock.monotonicMs();
          let operationFailure: unknown;
          try {
            browserCurrent(session);
            if (request.kind === "window-closed") { closedWindow(); continue; }
            if (request.kind === "event") {
              if (request.event.stage === "intercepted" && active) {
                if (active.enrollmentRequestId && active.enrollmentRequestId !== request.event.requestId) throw new ProfileOnboardingDuoProviderError("refused", "scope");
                active.enrollmentRequestId = request.event.requestId;
              }
              reportDuoEvent(owner, request.event);
              await workerCall(worker, "browserReply", [request.id, { ok: true, value: { observed: true } }]);
              continue;
            }
            if (request.kind === "portal") await openPortal(session);
            else if (request.kind === "portal-show") {
              if (!session.portal || !trustedPortalUrl(session.portal.url())) throw new ProfileOnboardingDuoProviderError("refused", "scope");
              await focusPage(session, session.portal);
            }
            else if (request.kind === "return") {
              if (!session.relayTarget) throw new ProfileOnboardingDuoProviderError("refused", "provider");
              try { await focus.returnToRelay(session.relayTarget); }
              catch (error) {
                browserCurrent(session);
                reportDuoEvent(owner, { ...failureEvent(error, "browser-return"), code: "ONBOARDING_DUO_FOCUS_FAILED" });
                if ((options.platform ?? process.platform) !== "darwin") throw error;
              }
            }
            else if (request.kind === "start") { if (!request.method || request.attemptId) throw new Error("scope"); await owner.start(request.method); }
            else if (request.kind === "cancel" || request.kind === "confirm") {
              if (!request.method || !request.attemptId) throw new Error("scope");
              if (request.kind === "cancel") await owner.cancel(request.method, request.attemptId);
              else owner.confirm(request.method, request.attemptId);
            }
            browserCurrent(session);
            await workerCall(worker, "browserReply", [request.id, { ok: true, value: owner.readState() }]);
          } catch (error) {
            operationFailure = error;
            let portalFailure: "untrusted" | "sign-in" | undefined;
            const page = session.portal;
            if (request.kind === "portal" && page && !page.isClosed()) {
              const original = error instanceof ProfileOnboardingDuoProviderError ? error.cause : error;
              if (!trustedPortalUrl(page.url())) portalFailure = "untrusted";
              else if (original instanceof Error && ["UCSD_DUO_NAVIGATION_TIMEOUT", "UCSD_SSO_REDIRECT_TIMEOUT", "UCSD_SSO_FORM_TIMEOUT", "UCSD_SSO_SUBMIT_TIMEOUT"].includes(original.message)) portalFailure = "sign-in";
            }
            try {
              if (!(error instanceof DuoDiagnosticReportError)) reportDuoEvent(owner, failureEvent(error, "browser-request", Math.max(0, options.clock.monotonicMs() - started)));
            } catch (reportError) { operationFailure = new DuoDiagnosticReportError(reportError, error); }
            finally { await workerCall(worker, "browserReply", [request.id, { ok: false, ...(portalFailure === undefined ? {} : { portalFailure }) }]); }
            if (operationFailure instanceof DuoDiagnosticReportError) throw operationFailure;
          } finally {
            if (!(operationFailure instanceof DuoDiagnosticReportError)) {
              slowOperation(owner, "browser-request", started, operationFailure);
            }
          }
        }
      })().catch(async error => {
        const pollFailure = error instanceof ProfileOnboardingDuoProviderError && error.reason === "browser-lifetime";
        if (closingPollFailure(error, context, worker) || session.revoked && !pollFailure) return;
        session.revoked = true;
        session.pumpFailure = error;
        if (browser === session && windowState.state !== "reopening" && windowState.state !== "failed") windowState = { state: "checking", generation: windowState.generation };
        try {
          const attempt = active;
          if (attempt) { await reportFailure(attempt, error); if (pollFailure) retainPollFailure(attempt, error); await close(attempt); }
          else if (!(error instanceof DuoDiagnosticReportError)) reportDuoEvent(owner, failureEvent(error));
        } catch (reportError) { session.pumpFailure = new AggregateError([error, reportError]); }
      });
      if (!session.setup) throw new ProfileOnboardingDuoProviderError("unavailable", "scope");
      await session.setup.goto(setupUrl, { waitUntil: "domcontentloaded", timeout: options.closeProofMs });
      browserCurrent(session);
      for (const page of context.pages()) if (page !== session.setup && page.url() === "about:blank") await page.close();
      await session.setup.waitForLoadState("domcontentloaded");
      if (relayTarget?.workArea) {
        const frame = await session.setup.evaluate(() => ({ width: Math.max(0, window.outerWidth - window.innerWidth), height: Math.max(0, window.outerHeight - window.innerHeight) }));
        await workerCall(worker, "browserBounds", [relayTarget.workArea, frame]); browserCurrent(session);
      }
      session.setup.on("close", () => { if (browser === session && context.pages().every(page => page.isClosed())) closedWindow(); });
      windowState = { state: "open", generation: windowState.generation };
      browserCurrent(session);
    })();
    let failure: { error: unknown } | undefined;
    try {
      await session.startup;
      if (!session.setup) throw new ProfileOnboardingDuoProviderError("unavailable", "provider");
      await focusPage(session, session.setup);
    } catch (error) {
      failure = { error };
      if (!(error instanceof DuoDiagnosticReportError)) {
        try { reportDuoEvent(owner, failureEvent(error, "browser-setup", Math.max(0, options.clock.monotonicMs() - setupStarted))); }
        catch (reportError) { failure.error = new DuoDiagnosticReportError(reportError, error); }
      }
    }
    if (!(failure?.error instanceof DuoDiagnosticReportError)) {
      try { slowOperation(owner, "browser-setup", setupStarted); }
      catch (error) { failure = { error: new DuoDiagnosticReportError(error, failure?.error) }; }
    }
    if (failure !== undefined) {
      windowState = { state: "failed", generation: windowState.generation, code: "DUO_SETUP_OPEN_FAILED" };
      const closure = await closeBrowser(session);
      if (closure.state !== "closed") throw new AggregateError([failure.error, session.closureFailure], "Duo setup and closure failed.");
      if (browser === undefined && windowState.generation === generation) windowState = { state: "failed", generation, code: "DUO_SETUP_OPEN_FAILED" };
      throw failure.error;
    }
  }

  return Object.freeze({
    stop(): Promise<void> {
      stopping ??= (async () => {
        const owned = browser;
        if (owned !== undefined) {
          if ((await closeBrowser(owned)).state !== "closed") throw new ProfileOnboardingDuoProviderError("unknown", "browser-lifetime", owned.closureFailure);
        } else if (active !== undefined) throw new ProfileOnboardingDuoProviderError("unknown", "browser-lifetime");
      })();
      return stopping;
    },
    browserState,
    recoverBrowser,
    async showBrowser(owner: DraftDuoBrowserOwner) {
      const previous = browser, generation = windowState.generation;
      try { await showBrowser(owner); }
      catch (cause) {
        if (windowState.state !== "failed" && browser === previous && windowState.generation === generation && (!previous || sameOwner(previous.owner, owner))) windowState = { state: "failed", generation, code: "DUO_SETUP_OPEN_FAILED" };
        throw cause;
      }
    },
    async openPortal(owner: DraftDuoBrowserOwner) { await showBrowser(owner); if (!browser) throw new ProfileOnboardingDuoProviderError("unavailable", "provider"); await openPortal(browser); },
    async closeBrowser(owner: DraftDuoBrowserOwner) {
      if (!browser) return { state: "closed" as const };
      if (!sameOwner(browser.owner, owner)) throw new ProfileOnboardingDuoProviderError("refused", "scope");
      const session = browser, closure = await closeBrowser(session);
      return closure.state === "closed" ? { state: "closed" as const } : { state: "uncertain" as const, cause: session.closureFailure };
    },
    async start(attempt: DraftDuoAttempt, bindObservedContext: (context: DraftDuoObservedContext) => Promise<DraftDuoCapability>, onFailure: (error: Error) => Promise<void>): Promise<void> {
      if (active) {
        if (canonicalJsonStringify(active.attempt) !== canonicalJsonStringify(attempt) || active.revoked) throw new ProfileOnboardingDuoProviderError("refused", "busy");
        return active.startup;
      }
      if (!(Date.parse(attempt.expiresAt) > options.clock.nowMs()) || !browser || !sameOwner(browser.owner, attempt)) throw new ProfileOnboardingDuoProviderError("refused", "revoked");
      browserCurrent(browser);
      await browser.startup;
      browserCurrent(browser);
      const session: ProviderSession = { attempt, profileDirectory: browser.profileDirectory,
        context: browser.context, worker: browser.worker,
        reportFailure: onFailure, pollFailures: new Set(), accepted: false, revoked: false };
      active = session;
      session.startup = (async () => {
        if (!session.worker) throw new ProfileOnboardingDuoProviderError("unavailable", "worker");
        const setupStarted = options.clock.monotonicMs();
        let setupFailure: unknown;
        try { await workerCall(session.worker, "install", [{ method: attempt.method, nowMs: options.clock.nowMs() }]); }
        catch (error) { setupFailure = error; throw error; }
        finally { if (browser) slowOperation(browser.owner, "attempt-setup", setupStarted, setupFailure); }
        const worker = session.worker;
        session.pump = (async () => {
          while (!session.revoked) {
            const raw = await workerCall(worker, "next");
            if (raw === null && session.revoked) return;
            const request = BrokerRequestSchema.parse(raw);
            const started = options.clock.monotonicMs();
            let operationFailure: unknown;
            try {
              if (request.kind === "bind" && browser) reportDuoEvent(browser.owner, { stage: "backend-received", ...(session.enrollmentRequestId ? { requestId: session.enrollmentRequestId } : {}) });
              let result: unknown;
              if (request.kind === "bind") {
                current(session);
                if (session.capability) throw new ProfileOnboardingDuoProviderError("refused", "scope");
                const url = new URL(request.data.origin);
                if (url.protocol !== "https:" || url.port || url.username || url.password || url.origin !== request.data.origin || !(url.hostname === "duosecurity.com" || url.hostname.endsWith(".duosecurity.com"))) throw new ProfileOnboardingDuoProviderError("refused", "scope");
                await observedCurrent(session);
                const capability = await bindObservedContext({ contextId: request.data.documentId, tabId: request.data.tabId,
                  origin: request.data.origin, rpId: request.data.rpId });
                if (canonicalJsonStringify(capability.attempt) !== canonicalJsonStringify(attempt)
                  || capability.scope.contextId !== request.data.documentId || capability.scope.tabId !== request.data.tabId
                  || capability.scope.accountId !== attempt.accountId || capability.scope.origin !== request.data.origin
                  || capability.scope.rpId !== request.data.rpId) throw new ProfileOnboardingDuoProviderError("refused", "scope");
                capability.assertCurrent();
                session.capability = capability;
                await observedCurrent(session);
                result = { accountId: attempt.accountId };
              } else result = await dispatch(session, request);
              await observedCurrent(session);
              await workerCall(worker, "reply", [request.id, { ok: true, value: result }]);
            } catch (error) {
              operationFailure = error;
              await reportFailure(session, error, "broker-request", Math.max(0, options.clock.monotonicMs() - started));
              try { await workerCall(worker, "reply", [request.id, { ok: false }]); }
              finally { queueMicrotask(() => { void close(session); }); }
              return;
            } finally { if (browser) slowOperation(browser.owner, "broker-request", started, operationFailure); }
          }
        })().catch(async error => {
          if (error instanceof DuoDiagnosticReportError && session.failure) {
            session.failure = new ProfileOnboardingDuoProviderError(session.failure.kind, session.failure.reason, new AggregateError([session.failure, error]));
          }
          const pollFailure = error instanceof ProfileOnboardingDuoProviderError && error.reason === "browser-lifetime";
          if (closingPollFailure(error, session.context, session.worker) || session.revoked && !pollFailure) return;
          await reportFailure(session, error);
          if (pollFailure) retainPollFailure(session, error);
          queueMicrotask(() => { void close(session); });
        });
        session.expiry = setTimeout(() => {
          void reportFailure(session, new ProfileOnboardingDuoProviderError(failureKind(session), "timed-out")).then(() => close(session));
        }, Math.max(1, Date.parse(attempt.expiresAt) - options.clock.nowMs()));

      })();
      try { await session.startup; }
      catch (error) {
        await reportFailure(session, error instanceof ProfileOnboardingDuoProviderError ? error
          : new ProfileOnboardingDuoProviderError("unavailable", "worker", error));
        await close(session);
        throw session.failure ?? new ProfileOnboardingDuoProviderError("unknown", "provider", error);
      }
    },
    async cancel(attempt: DraftDuoAttempt): Promise<Readonly<{ state: "closed" | "uncertain" }>> {
      if (!active) return { state: "closed" };
      if (canonicalJsonStringify(active.attempt) !== canonicalJsonStringify(attempt)) throw new ProfileOnboardingDuoProviderError("refused", "scope");
      const session = active;
      const result = await close(session);
      if (result.state === "uncertain" && session.failure) throw session.failure;
      return result;
    },
  });
}
