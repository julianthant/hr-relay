import type { DuoBrowserFocus, NativeFocusTarget } from "./native-browser-focus.js";
import type { createNativeBrowserProbe, OwnedBrowserProcess, PersistentContextLauncher } from "./native-browser.js";
import type { ProfileOnboardingBrowser } from "../../../models/profiles/public-profile.js";
import type { BrowserContext, Page, Worker } from "playwright";
import type { RuntimeProfile } from "../../../models/config/define-runtime-isolation.js";
import type { Clock } from "../../../rules/time/clock.js";
import type { BrowserRoots, BrowserRootLaunch, BrowserRootLaunchInput } from "../../storage/browser-roots.js";
import type { DraftDuoAttempt, DraftDuoBrowserOwner, DraftDuoCapability } from "../../profiles/onboarding-duo.js";
import { type CopyDuoScreen, DuoDiagnosticExceptionTypeSchema, DuoPortalDiagnosticCodeSchema, type ProfileOnboardingDuoEvent, type ProfileOnboardingDuoFailure } from "../../../models/profiles/profile.js";

export class ProfileOnboardingDuoProviderError extends Error {
  constructor(readonly kind: "unavailable" | "refused" | "unknown",
    readonly reason: ProfileOnboardingDuoFailure["causeTag"],
    cause?: unknown) {
    super("Duo onboarding provider could not complete.", cause === undefined ? undefined : { cause });
    this.name = "ProfileOnboardingDuoProviderError";
  }
}

export class DuoDiagnosticReportError extends Error {
  constructor(error: unknown, original?: unknown) {
    super("Duo diagnostic reporting failed.", { cause: original === undefined ? error : new AggregateError([original, error]) });
    this.name = "DuoDiagnosticReportError";
  }
}

export function reportDuoEvent(owner: DraftDuoBrowserOwner, event: ProfileOnboardingDuoEvent): void {
  try { owner.reportEvent(event); }
  catch (error) { throw new DuoDiagnosticReportError(error); }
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

export class CopySigninDuoGateError extends Error {
  constructor(code: string, readonly screens: readonly CopyDuoScreen[], options: ErrorOptions) { super(code, options); }
}

export async function workerCall(worker: Worker, method: "install" | "next" | "reply" | "stop" | "assertContext" | "browserInstall" | "browserFocus" | "browserPage" | "browserSelect" | "browserBounds" | "browserNext" | "browserReply" | "browserStop", args: readonly unknown[] = []): Promise<unknown> {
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

export type ProviderSession = {
  attempt: DraftDuoAttempt; profileDirectory: string; context?: BrowserContext; launching?: Promise<BrowserContext>; worker?: Worker;
  capability?: DraftDuoCapability; credentialId?: string; requestId?: string; keyRequested?: boolean; accepted: boolean; revoked: boolean;
  startup?: Promise<void>; pump?: Promise<void>;
  pollFailures: Set<ProfileOnboardingDuoProviderError>;
  reportFailure: (error: Error) => Promise<void>; reporting?: Promise<void>; failure?: ProfileOnboardingDuoProviderError;
    retentionFailed?: boolean; stopFailureAfterSettlement?: ProfileOnboardingDuoProviderError;
    expiry?: ReturnType<typeof setTimeout>; close?: Promise<Readonly<{ state: "closed" | "uncertain" }>>;
  enrollmentRequestId?: string;
};

export type OwnedBrowser = {
  owner: DraftDuoBrowserOwner; profileDirectory: string; launch: BrowserRootLaunch; rootInput: BrowserRootLaunchInput; context?: BrowserContext; worker?: Worker;
  launching?: Promise<BrowserContext>; startup?: Promise<void>; pump?: Promise<void>; setup?: Page; setupOpening?: Promise<Page>; portal?: Page; portalOpening?: Promise<void>;
  enrollingCopy?: true;
  revoked: boolean; contextClosed: boolean; launchStarted: boolean; closureFailure?: unknown; pumpFailure?: unknown; close?: Promise<Readonly<{ state: "closed" | "uncertain" }>>;
  targets: Map<Page, { tabId: number; windowId: number }>; relayTarget?: NativeFocusTarget;
  process?: OwnedBrowserProcess; draining?: Promise<void>; profileRemovalProved?: true;
};

export interface DuoRuntime {
  options: OnboardingDuoProviderOptions;
  browserLauncher: PersistentContextLauncher;
  focus: DuoBrowserFocus;
  probeOptions: ReturnType<typeof createNativeBrowserProbe>;
  workersClosedBeforeContext: WeakSet<Worker>;
  browser?: OwnedBrowser;
  copyPhonePrompted: boolean;
  windowState: ProfileOnboardingBrowser;
  reopening?: Promise<void>;
  reopeningGeneration?: number;
  reopeningOwner?: DraftDuoBrowserOwner;
  active?: ProviderSession;
  stopping?: Promise<void>;
}

export function closingPollFailure(runtime: DuoRuntime, error: unknown, context: BrowserContext | undefined, worker: Worker | undefined): boolean {

  return error instanceof ProfileOnboardingDuoProviderError && error.reason === "browser-lifetime"
    && error.cause instanceof Error && /^TargetClosedError\d*$/u.test(error.cause.constructor.name)
    && worker !== undefined && !runtime.workersClosedBeforeContext.has(worker) && context?.isClosed() === true;
}
export function failureEvent(error: unknown, operation?: ProfileOnboardingDuoEvent["operation"], durationMs?: number): ProfileOnboardingDuoEvent {
  const exceptionType = DuoDiagnosticExceptionTypeSchema.safeParse(error instanceof Error ? error.name : undefined);
  const portalCode = DuoPortalDiagnosticCodeSchema.safeParse(error instanceof Error ? error.message : undefined);
  return { stage: "refused", detail: error instanceof ProfileOnboardingDuoProviderError ? error.reason : "backend", code: portalCode.success ? portalCode.data : error instanceof Error && error.message === "ONBOARDING_DUO_WORKER_UNAVAILABLE" ? "ONBOARDING_DUO_WORKER_UNAVAILABLE" : "ONBOARDING_DUO_PROVIDER_FAILED",
    ...(exceptionType.success ? { exceptionType: exceptionType.data } : {}),
    ...(operation === undefined ? {} : { operation }), ...(durationMs === undefined ? {} : { durationMs }),
    ...(error instanceof CopySigninDuoGateError && error.screens.length > 0 ? { screens: [...error.screens] } : {}) };
}

export function slowOperation({ owner, clock }: { owner: DraftDuoBrowserOwner; clock: Clock }, operation: NonNullable<ProfileOnboardingDuoEvent["operation"]>, started: number, original?: unknown): void {
  const durationMs = Math.max(0, clock.monotonicMs() - started);
  if (durationMs < 1000) return;
  try { reportDuoEvent(owner, { stage: "slow-operation", code: "ONBOARDING_DUO_SLOW_OPERATION", operation, durationMs }); }
  catch (error) { throw new DuoDiagnosticReportError(error, original); }
}

export function browserState(runtime: DuoRuntime, operationId: string): ProfileOnboardingBrowser {
  if (runtime.browser && runtime.browser.owner.operationId !== operationId) return { state: "checking", generation: 0 };
  return runtime.windowState;
}
export function closedWindow(runtime: DuoRuntime) { if (runtime.windowState.state !== "reopening") runtime.windowState = { state: "closed", generation: runtime.windowState.generation }; }

export function browserCurrent(runtime: DuoRuntime, session: OwnedBrowser): void {
  if (runtime.stopping !== undefined || runtime.browser !== session || session.revoked) throw new ProfileOnboardingDuoProviderError("refused", "revoked");
  session.owner.assertCurrent();
}
export const sameOwner = (a: DraftDuoBrowserOwner, b: Pick<DraftDuoBrowserOwner, "operationId" | "profileId" | "accountId" | "generation">): boolean =>
  a.operationId === b.operationId && a.profileId === b.profileId && a.accountId === b.accountId && a.generation === b.generation;

export const keyMayExist = (session: ProviderSession): boolean => session.keyRequested === true || session.requestId !== undefined;
export const failureKind = (session: ProviderSession) => keyMayExist(session) ? "unknown" as const : "refused" as const;
