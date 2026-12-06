import { readProtectedCredentials } from "../../../models/config/secrets.js";
import type { ExclusiveSessionLease } from "../../../models/sessions/exclusive-session-lease.js";
import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import { createNativeBrowserProbe, BrowserLaunchUncertainError, chromiumProfileInUse, DEFAULT_BROWSER_LAUNCHER as DEFAULT_LAUNCHER, closeContextWithProof, observeContextLifecycle, type ContextLifecycle, type BrowserDeadlineScheduler, type PersistentContextLauncher } from "./native-browser.js";
import { BrowserProfileStillClosingError, BrowserSessionClosureUnprovedError } from "../../../workflow-kit/session.js";
import type { BrowserRoots, BrowserRootLaunch, BrowserRootLaunchInput } from "../../storage/browser-roots.js";
import type { AuthorityDatabase } from "../../storage/sqlite/authority-database.js";
import { hasUnprovedSourceClosure, retainAuthoritySourceClosure } from "../../storage/source-closure.js";
import { provisionWorkflowDuo } from "./workflow-duo-provider.js";
import type { DuoSigningSource } from "../../storage/configuration/duo-signing.js";
import { deleteOwnedExtension, stageFastDuoExtension } from "./fast-duo-extension.js";
import { ProfileCustodyUnavailableError, profileReservations, assertPrivateProfilePath, workerProfileDirectory } from "../../storage/browser-roots.js";
export { ProfileCustodyUnavailableError, PROFILE_CUSTODY_UNAVAILABLE_TEXT, workerProfileDirectory } from "../../storage/browser-roots.js";
export type { BrowserDeadlineScheduler, PersistentContextLauncher } from "./native-browser.js";
import { UCPATH_PENDING_READ_RECIPES } from "../../systems/ucpath/driver/ui-registry.js";
import { UCPATH_HIRE_UI } from "../../systems/ucpath/driver/hire-ui-registry.js";
import { I9_CREATION_UI, I9_UI_REGISTRY } from "../../systems/i9/driver/ui-registry.js";
import { z } from "zod";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { mkdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import type { BrowserContext, Frame, Locator, Page } from "playwright";
import type {
  BrowserSessionCloseProof,
  BrowserSessionCloseReason,
  WorkerBrowserResource,
  WorkerBrowserSessionFactory,
  BrowserScreenshotEvidence,
} from "../../../workflow-kit/session.js";
import { assertDuoCeremonyLeaseToken, type DuoCeremonyLeaseToken, type DuoCeremonyGate } from "../../../workflow-kit/duo-ceremony-lease.js";
import type { RuntimeIsolation } from "../../../models/config/define-runtime-isolation.js";
import type { Clock } from "../../../rules/time/clock.js";
import { RuntimeInstanceSchema, resolveSystemEntryUrl } from "../../../models/config/instance.js";
import type { RuntimeInstance } from "../../../models/config/instance.js";
import { AbsolutePathSchema } from "../../../models/config/schema.js";
import type { Config } from "../../../models/config/schema.js";
import { BrowserPresentationModeSchema } from "../../../models/run/envelope.js";
import type { BrowserPresentationMode } from "../../../models/run/envelope.js";
import {
  BrowserSessionIdSchema,
  BrowserSystemIdSchema,
  FingerprintSchema,
  WorkerIdSchema,
  WorkflowIdSchema,
  PositiveIntSchema,
} from "../../../rules/identity/ids.js";
import type { BrowserSystemId, Fingerprint, WorkerId, WorkflowId } from "../../../rules/identity/ids.js";
import {
  requireSecret,
  type ProtectedSecretSource,
} from "../../../models/config/secrets.js";
import { assertAuthenticatedApplication } from "../../systems/browser-shared/authenticated-application.js";
import type { AuthenticatedApplicationEvidence } from "../../systems/browser-shared/login-contract.js";
import type { SystemLoginContext } from "../../systems/browser-shared/login-contract.js";
import { BROWSER_SYSTEM_BINDINGS } from "./system-bindings.js";
import type { BrowserSystemBinding, BrowserSystemBindings } from "./system-bindings.js";
import { attachBrowserDiagnostics } from "./browser-diagnostics.js";
import type { DebugEvent } from "../../../models/events/timeline.js";
import { sha256Hex } from "../../../rules/validation/sha256.js";
import { captureFullPage, FullPageCaptureFailedError, FullPageCaptureRefusedError, FullPageCaptureRestoreError } from "./full-page-capture.js";
import { serializeErrorCauses } from "../../../models/failures/error-origins.js";
import { WORKFLOW_BROWSER_DIRECTORY } from "../../storage/browser-root-contract.js";
import type { WorkflowBrowserClient } from "./workflow-browser-client.js";

export const BrowserProfileAdmissionSchema = z.strictObject({
  workerId: WorkerIdSchema, system: BrowserSystemIdSchema, instance: RuntimeInstanceSchema,
  configFingerprint: FingerprintSchema, browserMode: BrowserPresentationModeSchema,
  signInFingerprint: FingerprintSchema,
  profileDirectory: AbsolutePathSchema, profileRevision: PositiveIntSchema,
  resetRequired: z.boolean(),
});
export type BrowserProfileAdmission = z.infer<typeof BrowserProfileAdmissionSchema>;

export interface BrowserSessionFactoryOptions {
  readonly browserRoots: BrowserRoots;
  readonly browserOwner: Readonly<{ database: AuthorityDatabase; profileId: string }>;
  readonly config: Config;
  readonly duo?: DuoSigningSource;
  readonly protectedSecrets: ProtectedSecretSource;
  readonly isolation: RuntimeIsolation;
  readonly clock: Clock;
  readonly scheduler: BrowserDeadlineScheduler;
  readonly newSessionId: () => string;
  readonly assertCurrent: (workerId: WorkerId) => void;
  readonly slotOrdinal: (workerId: WorkerId, system: BrowserSystemId) => number;
  readonly admitProfile: (input: Readonly<{ workerId: WorkerId; system: BrowserSystemId; instance: RuntimeInstance;
    configFingerprint: Fingerprint; signInFingerprint: Fingerprint; browserMode: BrowserPresentationMode; profileDirectory: string }>, purpose?: "acquire" | "cleanup") => Promise<BrowserProfileAdmission>;
  readonly bindings?: BrowserSystemBindings;
  readonly launcher?: PersistentContextLauncher;
  readonly host?: WorkflowBrowserClient;
  // Session proof diagnostics name the observed marker, never its sensitive value.
  readonly onAuthenticationEvidence?: (evidence: AuthenticatedApplicationEvidence) => void;

  readonly onNavigation?: (url: string) => void;
  readonly onDebug?: (workerId: WorkerId, event: Pick<DebugEvent, "phase" | "correlationId"> & Partial<Pick<DebugEvent, "code" | "durationMs" | "pinned" | "message" | "stack" | "reason" | "area">>) => void;
}

/** Resolved once per authentication; never logged, never interpolated. */
interface SsoCredentials {
  readonly userId: string;
  readonly password: string;
}


function browserModeFor(
  requested: BrowserPresentationMode | undefined,
  configuredHeadless: boolean,
): BrowserPresentationMode {
  const configured = configuredHeadless ? "headless" : "headed";
  return BrowserPresentationModeSchema.parse(requested === undefined ? configured : requested);
}

export function assertFastDuoReady(config: Config, duo?: DuoSigningSource): void {
  if (!config.features.duoWebAuthn) return;
  const manifest = join(config.paths.duoExtensionDir, "workflow-manifest.json");
  let isFile: boolean;
  try {
    isFile = statSync(manifest).isFile();
  } catch (error) {
    throw new Error(
      `Fast Duo extension is not loadable: ${manifest} is unreadable. Duo cannot clear unattended without it; place the unpacked extension there or set features.duoWebAuthn=false and expect a manual prompt.`,
      { cause: error },
    );
  }
  if (!isFile) {
    throw new Error(`Fast Duo extension is not loadable: ${manifest} is not a regular file`);
  }
  if (duo === undefined) throw new DuoProvisioningError();
  duo.assertCurrent();
  duo.credentials();
}

function bindingFor(bindings: BrowserSystemBindings, system: BrowserSystemId): BrowserSystemBinding {
  const binding = bindings[system];
  if (binding === undefined) {
    throw new Error(
      `${system} has no landed browser-session binding (driver + login recipe); refusing to open a browser that cannot be used`,
    );
  }
  return binding;
}

/** Every form recipe's SSN control in one frame, addressed as its driver addresses it: the I-9 and Hire forms fill the top-level page. */
const ssnRecipes = (page: Page, frame: Frame): Locator[] => [frame.locator(UCPATH_PENDING_READ_RECIPES.ssn), ...frame === page.mainFrame()
  ? [UCPATH_HIRE_UI.field(page, "ssn"), I9_CREATION_UI.field(page, "ssn"), I9_UI_REGISTRY.ssn(I9_UI_REGISTRY.dialog(page))] : []];
const SSN_CONTROL_NAME = /social security|national id|\bssn\b/iu;
/** Marks the elements a band boundary settled, so the screenshot masks exactly those rather than resolving the recipes again. */
const CAPTURE_MASK_ATTRIBUTE = "data-relay-capture-mask";
type SsnWatchWindow = Window & { __relaySsnWatch?: { settle(covered: Node[]): boolean | "observer-unavailable"; stop(): void } };

/** Watches one frame for an SSN-named control outside the settled masks, and for any text-entry control in a shadow tree it cannot watch. Names come from the DOM, so an ARIA-hidden control counts. */
async function watchSsnControls(frame: Frame): Promise<void> {
  await frame.evaluate(({ source, flags, mark }) => {
    const pattern = new RegExp(source, flags);
    const controlSelector = "input, textarea, [role=textbox], [role=spinbutton]";
    const nonTextInputs = ["button", "checkbox", "color", "file", "hidden", "image", "radio", "range", "reset", "submit"];
    const marked = new Set<Element>();
    // Object methods: tsx wraps a named inner function in a __name helper the page realm lacks.
    const scan = {
      shown(el: Element): boolean {
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 && el.checkVisibility({ visibilityProperty: true });
      },
      // Called only on connected elements, whose root is a document or a shadow root.
      named(el: Element): boolean {
        const root = el.getRootNode() as Document | ShadowRoot;
        const labelledBy = (el.getAttribute("aria-labelledby") ?? "").split(/\s+/u).filter(id => id !== "").map(id => root.getElementById(id)?.textContent ?? null);
        const labels = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? [...el.labels ?? []].map(label => label.textContent) : [];
        return [el.getAttribute("aria-label"), el.getAttribute("placeholder"), el.getAttribute("title"), ...labelledBy, ...labels]
          .some(name => name !== null && pattern.test(name));
      },
      controls(root: ParentNode): Element[] {
        return [...root.querySelectorAll(controlSelector)].filter(el => el.isConnected && scan.named(el));
      },
      covered(el: Element): boolean {
        return marked.has(el) && el.getAttribute(mark) === "";
      },
      uncovered(): boolean {
        return scan.controls(document).some(el => scan.shown(el) && !scan.covered(el));
      },
      // A control a person can type into, whatever its name.
      textEntry(el: Element): boolean {
        return el instanceof HTMLInputElement ? !nonTextInputs.includes(el.type) : el.matches(controlSelector);
      },
      shadowRoots(root: ParentNode): ShadowRoot[] {
        return [...root.querySelectorAll("*")].flatMap(el => el.shadowRoot === null ? [] : [el.shadowRoot]);
      },
      // The observer cannot watch a shadow tree, so any text-entry control there that no recipe mask covers refuses, painted or not.
      shadowed(): boolean {
        const roots = scan.shadowRoots(document);
        for (const root of roots) {
          if ([...root.querySelectorAll(controlSelector)].some(el => scan.textEntry(el) && !scan.covered(el))) return true;
          roots.push(...scan.shadowRoots(root));
        }
        return false;
      },
      // A text-entry control that left this document but stays connected moved into a tree the observer cannot see, where its name may no longer resolve.
      escaped(record: MutationRecord): boolean {
        return [...record.removedNodes].some(node => node instanceof Element
          && [node, ...node.querySelectorAll(controlSelector)].some(el => el.matches(controlSelector) && el.isConnected && !document.contains(el) && scan.textEntry(el)));
      },
      unmarked(record: MutationRecord): boolean {
        return record.attributeName === mark && record.target instanceof Element && marked.has(record.target) && record.target.getAttribute(mark) !== "";
      },
    };
    const target = window as SsnWatchWindow;
    target.__relaySsnWatch?.stop();
    let seen: boolean | "observer-unavailable" = false;
    const observer = new MutationObserver(records => {
      if (seen === "observer-unavailable") return;
      try { if (scan.uncovered() || records.some(record => scan.escaped(record) || scan.unmarked(record))) seen = true; }
      catch { seen = "observer-unavailable"; }
    });
    target.__relaySsnWatch = {
      // Marks the recipe matches for every later band, then reports exposure latched since the last boundary or present now.
      settle(next) {
        if (seen === "observer-unavailable") return seen;
        for (const node of next) if (node instanceof Element) { node.setAttribute(mark, ""); marked.add(node); }
        const exposed = seen || scan.uncovered() || scan.shadowed();
        seen = false;
        return exposed;
      },
      stop() {
        observer.disconnect();
        for (const el of marked) el.removeAttribute(mark);
        delete target.__relaySsnWatch;
      },
    };
    observer.observe(document, { subtree: true, childList: true, characterData: true, attributes: true,
      attributeFilter: ["class", "style", "hidden", "open", "aria-label", "aria-labelledby", "placeholder", "title", "for", "id", mark] });
  }, { source: SSN_CONTROL_NAME.source, flags: SSN_CONTROL_NAME.flags, mark: CAPTURE_MASK_ATTRIBUTE });
}

// A Playwright message starts "<object>.<method>: [<Class>: ]", and the page chooses the class text; only these fixed names leave it.
const PLAYWRIGHT_OBJECTS = new Set(["page", "frame", "locator", "elementHandle", "jsHandle", "browserContext"]);
const PLAYWRIGHT_METHODS = new Set(["evaluate", "evaluateAll", "evaluateHandle", "screenshot", "setViewportSize", "waitForTimeout", "count",
  "cookies", "isVisible", "waitFor", "inputValue", "textContent", "frameElement", "goto"]);
const PAGE_ERROR_CLASSES = new Set(["Error", "TypeError", "ReferenceError", "RangeError", "SyntaxError", "EvalError", "URIError", "AggregateError"]);
const DETACHED_FRAME_FAILURE = /^(?:frame\.evaluate|locator\.count): (?:Frame was detached|Frame has been detached\.)$/u;
const DESTROYED_FRAME_CONTEXT = /^(?:frame\.evaluate|locator\.count): Execution context was destroyed, most likely because of a navigation\.?$/u;
/** The capture stage and failing call or error class, as a value-free kebab token for logs and failures. */
function captureFailureDetail(stage: "sign-in-check" | "secret-check" | "page-capture" | "final-sign-in-check", error: unknown, errorName: string): string {
  const failed = playwrightCall(error) ?? (errorName.replace(/([a-z0-9])([A-Z])/gu, "$1-$2").toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-|-$/gu, "") || "error");
  return `${stage}-${failed}`.slice(0, 128).replace(/-$/u, "");
}

function playwrightCall(error: unknown): string | undefined {
  const match = error instanceof Error ? /^([A-Za-z]+)\.([A-Za-z]+): (?:([A-Za-z]+): )?/u.exec(error.message) : null;
  if (match === null) return undefined;
  const [, object, method, errorClass] = match;
  const call = PLAYWRIGHT_OBJECTS.has(object) && PLAYWRIGHT_METHODS.has(method) ? `${object}-${method}`.toLowerCase() : "unknown-call";
  return errorClass === undefined ? call : `${call}-${PAGE_ERROR_CLASSES.has(errorClass) ? errorClass.toLowerCase() : "page-error"}`;
}

export class PlaywrightWorkerSessionFactory implements WorkerBrowserSessionFactory {
  readonly #options: BrowserSessionFactoryOptions;
  readonly #bindings: BrowserSystemBindings;
  readonly #launcher: PersistentContextLauncher;
  readonly #launches = new Map<string, BrowserRootLaunch>();
  readonly #owned = new Map<string, Readonly<{ context: BrowserContext; lifecycle: ContextLifecycle; duo?: Awaited<ReturnType<typeof provisionWorkflowDuo>> }>>();
  readonly sharedBrowserHost: boolean;

  constructor(options: BrowserSessionFactoryOptions) {
    this.#options = options;
    this.#bindings = options.bindings ?? BROWSER_SYSTEM_BINDINGS;
    this.#launcher = options.launcher ?? DEFAULT_LAUNCHER;
    this.sharedBrowserHost = options.host !== undefined;
  }

  async probeProfile(input: Parameters<WorkerBrowserSessionFactory["probeProfile"]>[0]): Promise<void> {
    input.signal.throwIfAborted();
    this.#options.assertCurrent(WorkerIdSchema.parse(input.workerId));
    const { config, clock, scheduler } = this.#options, system = BrowserSystemIdSchema.parse(input.system);
    if (this.#options.host !== undefined) return this.#options.host.probe(join(config.paths.browserProfileRoot, WORKFLOW_BROWSER_DIRECTORY), input.signal);
    const profileDirectory = workerProfileDirectory({ profileRoot: config.paths.browserProfileRoot,
      slotOrdinal: this.#options.slotOrdinal(WorkerIdSchema.parse(input.workerId), system), system });
    assertPrivateProfilePath(config.paths.browserProfileRoot, profileDirectory);
    if (profileReservations.has(profileDirectory)) throw new ProfileCustodyUnavailableError();
    try {
      await this.#options.browserRoots.probe(this.#rootInput(WorkerIdSchema.parse(input.workerId), profileDirectory, null), createNativeBrowserProbe({
        launcher: this.#launcher, clock, scheduler, closeProofMs: config.browser.closeProofMs,
        launchTimeoutMs: config.timeouts.sessionAcquireMs, signal: input.signal }));
    } catch (error) {
      if (error instanceof BrowserProfileStillClosingError || error instanceof ProfileCustodyUnavailableError) throw error;
      throw new BrowserSessionClosureUnprovedError([error], `${system} native profile probe closure is unproved`, { cause: error });
    }
    this.#options.assertCurrent(WorkerIdSchema.parse(input.workerId));
  }

  async open(input: Readonly<{
    workerId: WorkerId;
    workflowId: WorkflowId;
    system: BrowserSystemId;
    instance?: string;
    configFingerprint: Fingerprint;
    browserMode?: BrowserPresentationMode;
    acceptDownloads: boolean;
    exclusive: boolean;
    signal: AbortSignal;
    duoCeremony: DuoCeremonyGate;
    acquisitionRemainingMs?: () => number;
    extendAcquisition?: () => void;
    claimStaleRequestRecovery?: () => boolean;
    replacesSessionId?: string;
  }>): Promise<WorkerBrowserResource> {
    const { config, host } = this.#options;
    const workerId = WorkerIdSchema.parse(input.workerId);
    let hosted: Awaited<ReturnType<WorkflowBrowserClient["open"]>> | undefined;
    let refusal: Readonly<{ error: unknown }> | undefined;
    const assertCurrent = (): void => {
      if (refusal !== undefined) throw refusal.error;
      this.#options.assertCurrent(workerId);
      if (hosted?.page.isClosed()) throw new Error("Shared browser attachment is disconnected");
    };
    assertCurrent();
    WorkflowIdSchema.parse(input.workflowId);
    const system = BrowserSystemIdSchema.parse(input.system);
    const configFingerprint = FingerprintSchema.parse(input.configFingerprint);
    const browserMode = browserModeFor(input.browserMode, config.browser.headless);
    const instance = RuntimeInstanceSchema.parse(input.instance);
    const binding = bindingFor(this.#bindings, system);
    if ((binding.exclusive === true) !== input.exclusive) throw new Error("browser-session-exclusivity-mismatch");
    if (input.signal.aborted) throw new Error(`${system} browser session open was cancelled before launch`);
    const profileDirectory = host === undefined ? workerProfileDirectory({
      profileRoot: config.paths.browserProfileRoot,
      slotOrdinal: this.#options.slotOrdinal(workerId, system), system,
    }) : join(config.paths.browserProfileRoot, WORKFLOW_BROWSER_DIRECTORY);
    const signInFingerprint = browserSignInFingerprint(config, this.#options.protectedSecrets, system, instance, this.#options.duo);
    const profileIdentity = { workerId, system, instance, configFingerprint, signInFingerprint, browserMode, profileDirectory };
    const { profileRevision, resetRequired, ...admittedIdentity } = host === undefined
      ? BrowserProfileAdmissionSchema.parse(await this.#options.admitProfile(profileIdentity))
      : { ...profileIdentity, profileRevision: 1, resetRequired: false };
    assertCurrent();
    if (canonicalJsonStringify(admittedIdentity) !== canonicalJsonStringify(profileIdentity)) throw new ProfileCustodyUnavailableError();
    if (profileReservations.has(profileDirectory)) throw new ProfileCustodyUnavailableError();
    assertPrivateProfilePath(config.paths.browserProfileRoot, profileDirectory);
    assertFastDuoReady(config, this.#options.duo);
    const sessionId = BrowserSessionIdSchema.parse(this.#options.newSessionId());
    const exclusiveLease = input.exclusive ? await this.#acquireExclusiveSession({ workerId, workflowId: input.workflowId, sessionId, system, instance,
      ...(input.extendAcquisition === undefined ? {} : { extendAcquisition: input.extendAcquisition }), signal: input.signal, assertCurrent, ...(input.replacesSessionId === undefined ? {} : { replacesSessionId: input.replacesSessionId }), ...(input.acquisitionRemainingMs === undefined ? {} : { remainingMs: input.acquisitionRemainingMs }) }) : undefined;
    const custody: { launch?: BrowserRootLaunch; reserved?: true } = {};
    let context: BrowserContext;
    try {
      input.signal.throwIfAborted(); assertCurrent();
      if (host === undefined) {
        context = await this.#launchProfile({ workerId, system, profileDirectory, signInFingerprint, browserMode,
          acceptDownloads: input.acceptDownloads, resetRequired }, custody, () => { input.signal.throwIfAborted(); assertCurrent(); });
      } else {
        if (input.acceptDownloads) throw new Error("Shared browser attachment cannot accept downloads");
        hosted = await host.open({ system, browserMode, profileDirectory, fingerprint: signInFingerprint,
          signal: input.signal, timeoutMs: config.timeouts.sessionAcquireMs, ...(input.extendAcquisition === undefined ? {} : { waiting: input.extendAcquisition }) });
        context = hosted.page.context();
      }
    } catch (error) {
      if (custody.launch === undefined && !hasUnprovedSourceClosure(error) && !(host !== undefined && error instanceof BrowserSessionClosureUnprovedError)) {
        if (custody.reserved) profileReservations.delete(profileDirectory);
        if (exclusiveLease !== undefined) {
          try { this.#options.browserOwner.database.authority.exclusiveSessionLeases.release(exclusiveLease, this.#options.clock.now().toISOString()); }
          catch (releaseError) { throw new AggregateError([error, releaseError], "exclusive session prelaunch cleanup failed", { cause: releaseError }); }
        }
      }
      throw error;
    }
    const lifecycle = observeContextLifecycle(context);
    const closeBrowser = async (reason: BrowserSessionCloseReason) => {
      if (hosted !== undefined) {
        const closeTab = input.exclusive || (reason !== "worker-stop" && reason !== "parked");
        await hosted.close(closeTab);
        return closeTab ? { tabReleased: true, pagesClosed: true } as const : { tabReleased: true } as const;
      }
      await this.#closeWithProof(context, lifecycle, system, reason);
      this.#releaseProfile(profileDirectory);
      return { pagesClosed: true, contextClosed: true } as const;
    };
    let signingToken: DuoCeremonyLeaseToken | undefined;
    try {
      if (hosted === undefined) this.#owned.set(profileDirectory, { context, lifecycle });
      assertCurrent();
      if (hosted === undefined && config.features.duoWebAuthn) {
        const source = this.#options.duo;
        if (source === undefined) throw new DuoProvisioningError();
        const duo = await provisionWorkflowDuo({ context, config, source, accountName: requireSecret("ucpathUserId", this.#options.protectedSecrets),
          assertSigningScope: () => {
            assertCurrent();
            assertDuoCeremonyLeaseToken(signingToken, { system });
            if (signingToken.holder.workerId !== workerId || signingToken.credentialKey !== source.identity()
              || this.#options.clock.nowMs() >= Date.parse(signingToken.expiresAt)) throw new DuoProvisioningError();
          },
          assertOwner: () => { input.signal.throwIfAborted(); assertCurrent();
            if (lifecycle.closed() || this.#owned.get(profileDirectory)?.context !== context) throw new DuoProvisioningError(); } }).catch(error => { throw new DuoProvisioningError({ cause: error }); });
        this.#owned.set(profileDirectory, { context, lifecycle, duo });
      }
      assertCurrent();
      const page = hosted?.page ?? context.pages()[0] ?? await context.newPage();
      assertCurrent();
      const recordEvidence = (evidence: AuthenticatedApplicationEvidence): void => { assertCurrent(); this.#options.onAuthenticationEvidence?.(evidence); };
      let pageVersion = 1;
      let mainPageVersion = pageVersion;
      const childNavigations = new WeakMap<Frame, number>();
      const detach = (): void => {
        page.off("framenavigated", navigated);
        page.off("frameattached", frameChanged);
        page.off("framedetached", frameChanged);
      };
      const observeEvent = (): Readonly<{ state: "current" | "revoked" }> => {
        try { assertCurrent(); return { state: "current" }; }
        catch (error) {
          const errors = [error];
          refusal = { error };
          try { detach(); } catch (cleanupError) { errors.push(cleanupError); }
          try { diagnostics.dispose(); } catch (cleanupError) { errors.push(cleanupError); }
          if (errors.length > 1) refusal = { error: new AggregateError(errors, "Browser event subscription cleanup failed") };
          return { state: "revoked" };
        }
      };
      const navigated = (frame: Frame): void => {
        if (observeEvent().state === "revoked") return;
        pageVersion += 1;
        if (frame === page.mainFrame()) {
          mainPageVersion = pageVersion;
          this.#options.onNavigation?.(frame.url());
        } else {
          childNavigations.set(frame, pageVersion);
        }
      };
      const frameChanged = (): void => { if (observeEvent().state === "current") pageVersion += 1; };
      const diagnostics = attachBrowserDiagnostics(page, this.#options.clock, observeEvent);
      page.on("framenavigated", navigated);
      page.on("frameattached", frameChanged);
      page.on("framedetached", frameChanged);
      let closeProof: BrowserSessionCloseProof | undefined;
      let browserClosed: Awaited<ReturnType<typeof closeBrowser>> | undefined;
      const emit = (phase: DebugEvent["phase"], code?: string): void => { assertCurrent(); this.#options.onDebug?.(workerId, { phase, correlationId: sessionId, ...(code === undefined ? {} : { code }) }); };
      const label = `worker ${workerId} ${system} session`;
      const resource: WorkerBrowserResource = {
        sessionId,
        system,
        ...(input.instance === undefined ? {} : { instance: input.instance }),
        configFingerprint,
        signInFingerprint,
        browserMode,
        profileDirectory,
        profileRevision: hosted?.revision ?? profileRevision,
        acceptDownloads: input.acceptDownloads,
        exclusive: input.exclusive,
        driver: binding.createDriver(page, this.#options.clock, assertCurrent),
        beginDiagnostics: () => { assertCurrent(); diagnostics.begin(); },
        endDiagnostics: () => diagnostics.end(),
        screenshot: async (sampleLabels?: readonly string[]): Promise<BrowserScreenshotEvidence> => {
          assertCurrent();
          const version = pageVersion;
          const mainVersion = mainPageVersion;
          let captureSettled = false;
          const pageChanged = (): boolean => captureSettled ? mainPageVersion !== mainVersion : pageVersion !== version;
          const lostSettledChildContext = (frame: Frame, navigation: number | undefined, error: unknown): boolean => {
            if (!captureSettled || pageChanged() || page.isClosed() || frame === page.mainFrame() || !(error instanceof Error)) return false;
            const contextDestroyed = DESTROYED_FRAME_CONTEXT.test(error.message);
            if (frame.isDetached()) return contextDestroyed || DETACHED_FRAME_FAILURE.test(error.message);
            return contextDestroyed && childNavigations.get(frame) !== navigation;
          };
          const identity = { pageVersion: version, sessionId, observedAt: this.#options.clock.now().toISOString() };
          const unavailable = (reason: Extract<BrowserScreenshotEvidence, { state: "unavailable" }>["reason"], detail?: string): BrowserScreenshotEvidence =>
            Object.freeze({ ...identity, state: "unavailable", reason, ...(detail === undefined ? {} : { detail }) });
          if (page.isClosed()) return unavailable("page-closed");
          let stage: Parameters<typeof captureFailureDetail>[0] = "sign-in-check";
          try {
            const proof = await binding.verifyAuthenticated({ page, config, recordEvidence, assertCurrent });
            assertCurrent();
            if (!proof.authenticated) return unavailable("authentication-unverified", `sign-in-check-${proof.check}`);
            stage = "secret-check";
            const frames = page.frames();
            const secretControls = 'input[type="password"], input[autocomplete="one-time-code"], input[autocomplete="current-password"], input[autocomplete="new-password"]';
            // The capture observer watches only the light DOM, so an unpainted control is tolerated there alone.
            const secretPresent = async (frame: Frame): Promise<boolean> => {
              assertCurrent();
              const painted = await frame.locator(secretControls).filter({ visible: true }).count();
              assertCurrent();
              if (painted > 0) return true;
              const reachable = await frame.locator(secretControls).count();
              assertCurrent();
              const watched = await frame.evaluate(selector => document.querySelectorAll(selector).length, secretControls);
              assertCurrent();
              return reachable !== watched;
            };
            for (const frame of frames) {
              if (await secretPresent(frame)) return unavailable("secret-controls-present");
            }
            if (pageVersion !== version) return unavailable("page-changed");
            stage = "page-capture";
            const ssnWatched: Frame[] = [];
            const unwatch = async (): Promise<unknown[]> => {
              const errors: unknown[] = [];
              for (const frame of ssnWatched) {
                if (frame.isDetached()) continue;
                const navigation = childNavigations.get(frame);
                try { await frame.evaluate(() => { (window as SsnWatchWindow).__relaySsnWatch?.stop(); }); }
                catch (error) { if (!lostSettledChildContext(frame, navigation, error)) errors.push(error); }
              }
              return errors;
            };
            // A boundary marks the recipe matches resolved now; the screenshot masks the marked elements.
            const settleSsnWatch = async (frame: Frame): Promise<void> => {
              assertCurrent();
              const covered = (await Promise.all(ssnRecipes(page, frame).map(recipe => recipe.elementHandles()))).flat();
              try {
                assertCurrent();
                const exposed = await frame.evaluate(next => (window as SsnWatchWindow).__relaySsnWatch?.settle(next) ?? "observer-unavailable", covered);
                assertCurrent();
                if (exposed === "observer-unavailable") throw new FullPageCaptureFailedError(exposed);
                if (exposed) throw new FullPageCaptureRefusedError("secret-controls-present");
              } finally { await Promise.all(covered.map(handle => handle.dispose())); }
            };
            let capture: Awaited<ReturnType<typeof captureFullPage>>;
            try {
              for (const frame of frames) { assertCurrent(); ssnWatched.push(frame); await watchSsnControls(frame); }
              capture = await captureFullPage(page, {
                ...(sampleLabels === undefined ? {} : { sampleLabels }),
                assertCurrent,
                secretControls,
                onBandRetry: detail => this.#options.onDebug?.(workerId, {
                  phase: "reset", correlationId: sessionId, reason: "capture-band-retry", message: detail,
                }),
                afterCapture: async () => {
                  stage = "final-sign-in-check";
                  assertCurrent();
                  const after = await binding.verifyAuthenticated({ page, config, recordEvidence, assertCurrent });
                  assertCurrent();
                  if (!after.authenticated || pageVersion !== version) throw new FullPageCaptureRefusedError("page-changed");
                },
                mask: frame => [frame.locator(`[${CAPTURE_MASK_ATTRIBUTE}]`), frame.locator(UCPATH_PENDING_READ_RECIPES.ssn)],
                assertSafe: async () => {
                  assertCurrent();
                  if (pageVersion !== version) throw new FullPageCaptureRefusedError("page-changed");
                  for (const frame of page.frames()) {
                    if (await secretPresent(frame)) throw new FullPageCaptureRefusedError("secret-controls-present");
                    await settleSsnWatch(frame);
                  }
                  if (pageVersion !== version) throw new FullPageCaptureRefusedError("page-changed");
                },
              });
              captureSettled = pageVersion === version;
            } catch (error) {
              const errors = await unwatch();
              throw errors.length === 0 ? error : new FullPageCaptureRestoreError([error, ...errors]);
            }
            const stopErrors = await unwatch();
            if (stopErrors.length > 0) throw new FullPageCaptureRestoreError(stopErrors);
            assertCurrent();
            stage = "secret-check";
            if (pageChanged()) return unavailable("page-changed");
            for (const frame of frames) {
              if (frame !== page.mainFrame() && frame.isDetached()) continue;
              const navigation = childNavigations.get(frame);
              try { if (await secretPresent(frame)) return unavailable("secret-controls-present"); }
              catch (error) {
                assertCurrent();
                if (!lostSettledChildContext(frame, navigation, error)) throw error;
              }
            }
            if (pageChanged()) return unavailable("page-changed");
            return Object.freeze({ ...identity, state: "available", ...capture, diagnosticAttachments: diagnostics.snapshot() });
          } catch (error) {
            if (error instanceof FullPageCaptureRestoreError) throw error;
            assertCurrent();
            if (error instanceof FullPageCaptureFailedError) return unavailable(error.reason, error.detail);
            if (error instanceof FullPageCaptureRefusedError) return unavailable(error.reason);
            if (pageChanged()) return unavailable("page-changed");
            const causes = serializeErrorCauses(error);
            const detail = captureFailureDetail(stage, error, causes[0]?.name ?? "error");
            for (const [index, cause] of causes.entries()) {
              this.#options.onDebug?.(workerId, { phase: "failed", correlationId: sessionId,
                reason: "capture-cause", code: cause.code, message: cause.name, stack: cause.stack, ...(index === 0 ? { area: detail } : {}) });
            }
            return unavailable("verification-failed", detail);
          }
        },
        authentication: {
          authenticate: async (requested: BrowserSystemId, options): Promise<"logged-in" | "already-authenticated"> => {
            assertCurrent();
            if (requested !== system) {
              throw new Error(`${system} browser session cannot authenticate ${requested}`);
            }
            if (options.instance !== undefined && options.instance !== instance) {
              throw new Error(
                `${system} browser session was opened for instance ${instance} but login requested ${options.instance}`,
              );
            }
            const claimStaleRequestRecovery = input.claimStaleRequestRecovery;
            const acquisitionRemainingMs = input.acquisitionRemainingMs;
            const loginContext: SystemLoginContext = {
              page,
              assertCurrent,
              config,
              instance,
              label,
              signal: options.signal ?? input.signal,
              credentials: readSsoCredentials(this.#options.protectedSecrets),
              recordEvidence,
              duoCeremony: input.duoCeremony,
              withDuoSigningScope: async (token, run) => {
                assertCurrent();
                assertDuoCeremonyLeaseToken(token, { system });
                if (signingToken !== undefined || token.holder.workerId !== workerId) throw new DuoProvisioningError();
                signingToken = token;
                try { const result = await (hosted === undefined || !config.features.duoWebAuthn ? run() : hosted.withDuo(token, run)); assertCurrent(); return result; }
                finally { signingToken = undefined; }
              },
              ...(claimStaleRequestRecovery === undefined ? {} : { claimStaleRequestRecovery: () => { assertCurrent(); return claimStaleRequestRecovery.call(input); } }),
              ...(acquisitionRemainingMs === undefined ? {} : { acquisitionRemainingMs: () => { assertCurrent(); return acquisitionRemainingMs.call(input); } }),
            };
            emit("started");
            try {
              this.#owned.get(profileDirectory)?.duo?.assertCurrent();
              const result = await binding.login(loginContext);
              assertCurrent();
              this.#owned.get(profileDirectory)?.duo?.assertCurrent();
              emit("settled");
              return result;
            } catch (error) { emit("failed", "session-authentication-failed"); throw error; }
          },
        },
        reset: async (resetInput): Promise<void> => {
          assertCurrent();
          try { await this.#resetToNeutralState(binding, page, instance, label, resetInput.signal, assertCurrent, recordEvidence); }
          catch (error) { emit("failed", "session-reset-failed"); throw error; }
          emit("reset");
        },
        close: async (closeInput): Promise<BrowserSessionCloseProof> => {
          if (closeProof !== undefined) return closeProof;
          detach();
          browserClosed ??= await closeBrowser(closeInput.reason);
          diagnostics.dispose();
          if (exclusiveLease !== undefined) this.#options.browserOwner.database.authority.exclusiveSessionLeases.release(exclusiveLease, this.#options.clock.now().toISOString());
          closeProof = Object.freeze({ sessionId, system, ...browserClosed,
            ...(exclusiveLease === undefined ? {} : { exclusiveLeaseReleased: true }) });
          if (observeEvent().state === "current") emit("released");
          return closeProof;
        },
      };
      return Object.freeze(resource);
    } catch (error) {
      // Setup failed before returning a resource, so the factory must prove closure.
      try {
        await closeBrowser("login-failed");
        if (exclusiveLease !== undefined) this.#options.browserOwner.database.authority.exclusiveSessionLeases.release(exclusiveLease, this.#options.clock.now().toISOString());
      } catch (closeError) {
        throw new BrowserSessionClosureUnprovedError(
          [error, closeError],
          `${system} browser session setup failed and its context could not be proven closed`,
          { cause: closeError },
        );
      }
      throw error;
    }
  }

  async discardProfile(input: Readonly<{
    workerId: WorkerId;
    system: BrowserSystemId;
    instance?: string;
    configFingerprint: Fingerprint;
    browserMode?: BrowserPresentationMode;
  }>): Promise<Readonly<{ profileDirectory: string }>> {
    const { config } = this.#options;
    this.#options.assertCurrent(input.workerId);
    if (this.#options.host !== undefined) {
      const profileDirectory = join(config.paths.browserProfileRoot, WORKFLOW_BROWSER_DIRECTORY);
      await this.#options.host.discard(profileDirectory);
      return Object.freeze({ profileDirectory });
    }
    const browserMode = browserModeFor(input.browserMode, config.browser.headless);
    const profileDirectory = workerProfileDirectory({
      profileRoot: config.paths.browserProfileRoot,
      slotOrdinal: this.#options.slotOrdinal(input.workerId, input.system),
      system: input.system,
    });
    const instance = RuntimeInstanceSchema.parse(input.instance);
    const identity = { ...input, instance, browserMode, profileDirectory, signInFingerprint: browserSignInFingerprint(config, this.#options.protectedSecrets, input.system, instance, this.#options.duo) };
    const { profileRevision: _revision, resetRequired: _reset, ...admitted } = BrowserProfileAdmissionSchema.parse(await this.#options.admitProfile(identity, "cleanup"));
    this.#options.assertCurrent(input.workerId);
    if (canonicalJsonStringify(admitted) !== canonicalJsonStringify(identity)) throw new ProfileCustodyUnavailableError();
    if (profileReservations.has(profileDirectory)) throw new ProfileCustodyUnavailableError();
    assertPrivateProfilePath(config.paths.browserProfileRoot, profileDirectory);
    await this.#unusedProfile(this.#rootInput(input.workerId, profileDirectory, identity.signInFingerprint), async unused => { unused.remove(); });
    return Object.freeze({ profileDirectory });
  }

  #rootInput(workerId: WorkerId, profileDirectory: string, credentialFingerprint: string | null): BrowserRootLaunchInput {
    return { profileId: this.#options.browserOwner.profileId, profileRoot: this.#options.config.paths.browserProfileRoot,
      profileDirectory, credentialFingerprint, owner: { kind: "worker", database: this.#options.browserOwner.database, workerId } };
  }

  async #unusedProfile(owner: BrowserRootLaunchInput, body: Parameters<BrowserRoots["withUnused"]>[2]): Promise<void> {
    const { config, clock, scheduler } = this.#options;
    await this.#options.browserRoots.withUnused(owner.profileDirectory, createNativeBrowserProbe({ launcher: this.#launcher,
      clock, scheduler, closeProofMs: config.browser.closeProofMs, launchTimeoutMs: config.timeouts.sessionAcquireMs,
      signal: new AbortController().signal }), body, owner);
  }

  async #launchProfile(input: Readonly<{ workerId: WorkerId; system: BrowserSystemId; profileDirectory: string;
    signInFingerprint: Fingerprint; browserMode: BrowserPresentationMode; acceptDownloads: boolean; resetRequired: boolean }>,
  custody: { launch?: BrowserRootLaunch; reserved?: true }, assertCurrent: () => void): Promise<BrowserContext> {
    const { config } = this.#options, { profileDirectory, system, browserMode, acceptDownloads } = input;
    const rootOwner = this.#rootInput(input.workerId, profileDirectory, input.signInFingerprint);
    if (profileReservations.has(profileDirectory)) throw new ProfileCustodyUnavailableError();
    if (input.resetRequired) await this.#unusedProfile(rootOwner, async unused => { assertCurrent(); unused.remove(); });
    assertCurrent();
    if (profileReservations.has(profileDirectory)) throw new ProfileCustodyUnavailableError();
    profileReservations.add(profileDirectory); custody.reserved = true;
    const launch = this.#options.browserRoots.beginLaunch(rootOwner); custody.launch = launch;
    this.#launches.set(profileDirectory, launch);
    const extensionDirectory = join(profileDirectory, "relay-extension");
    try {
      mkdirSync(dirname(profileDirectory), { recursive: true, mode: 0o700 });
      if (config.features.duoWebAuthn) {
        mkdirSync(profileDirectory, { recursive: true, mode: 0o700 });
        deleteOwnedExtension(config.paths.browserProfileRoot, extensionDirectory);
        stageFastDuoExtension(config.paths.duoExtensionDir, extensionDirectory, "workflow");
      }
    } catch (error) {
      launch.uncertain(error);
    }
    let context: BrowserContext | undefined;
    try {
      context = await this.#launcher.launch({ profileDirectory, ...(config.features.duoWebAuthn ? {} : { nativeOnly: true }), headless: browserMode === "headless",
        extensionDirectory, acceptDownloads, downloadsPath: config.paths.downloadsDir,
        viewport: browserMode === "headless" ? { width: config.display.screenWidth, height: config.display.screenHeight } : null });
      launch.opened();
      return context;
    } catch (error) {
      if (context === undefined && chromiumProfileInUse(error)) {
        launch.closing(); launch.closed(); this.#launches.delete(profileDirectory); profileReservations.delete(profileDirectory);
        throw new BrowserProfileStillClosingError(error);
      }
      const uncertain = new BrowserLaunchUncertainError([error], `${system} browser launch closure is unproved`, { cause: error });
      const failure = retainAuthoritySourceClosure([uncertain], { directory: { context, profileDirectory, system } });
      try { return launch.uncertain(failure); }
      catch (retained) { throw new BrowserLaunchUncertainError([error, retained], `${system} browser launch closure is unproved`, { cause: error }); }
    }
  }

  #releaseProfile(profileDirectory: string): void {
    const owned = this.#owned.get(profileDirectory);
    if (owned === undefined || !owned.lifecycle.closed() || owned.context.pages().length !== 0) throw new ProfileCustodyUnavailableError();
    const launch = this.#launches.get(profileDirectory);
    if (launch === undefined) throw new ProfileCustodyUnavailableError();
    launch.closed(); this.#launches.delete(profileDirectory);
    this.#owned.delete(profileDirectory);
    profileReservations.delete(profileDirectory);
  }

  // Neutral reset must pass the same authenticated-application proof as login.
  async #resetToNeutralState(
    binding: BrowserSystemBinding,
    page: Page,
    instance: RuntimeInstance,
    label: string,
    signal: AbortSignal,
    assertCurrent: () => void,
    recordEvidence: (evidence: AuthenticatedApplicationEvidence) => void,
  ): Promise<void> {
    const { config } = this.#options;
    if (signal.aborted) {
      throw new Error(`${binding.system} neutral reset was cancelled before navigation`);
    }
    const entry = resolveSystemEntryUrl(config, binding.system, instance, label);
    assertCurrent();
    await page.goto(entry, {
      waitUntil: "domcontentloaded",
      timeout: config.timeouts.navigationMs,
    });
    assertCurrent();
    await assertAuthenticatedApplication(
      binding.system,
      { page, config, recordEvidence, assertCurrent },
      binding.verifyAuthenticated,
      "the neutral reset did not land on the authenticated application; the session is no longer reusable",
    );
  }

  async #acquireExclusiveSession(input: Readonly<{ workerId: WorkerId; workflowId: WorkflowId; sessionId: string; system: BrowserSystemId; instance: RuntimeInstance;
    signal: AbortSignal; assertCurrent: () => void; remainingMs?: () => number; extendAcquisition?: () => void; replacesSessionId?: string }>): Promise<ExclusiveSessionLease> {
    const entry = new URL(resolveSystemEntryUrl(this.#options.config, input.system, input.instance, `${input.system} identity lease`));
    const account = requireSecret("ucpathUserId", this.#options.protectedSecrets).trim().toLocaleLowerCase("en-US");
    if (account.length === 0) throw new Error("onbase-session-identity-unavailable");
    const identityKey = sha256Hex(canonicalJsonStringify({ application: new URL(".", entry).href, account }));
    const { sessionAcquireMs } = this.#options.config.timeouts;
    let deadline = this.#options.clock.monotonicMs() + sessionAcquireMs;
    for (;;) {
      input.signal.throwIfAborted(); input.assertCurrent();
      const outcome = this.#options.browserOwner.database.authority.exclusiveSessionLeases.acquire({ identityKey,
        workerId: input.workerId, sessionId: input.sessionId, now: this.#options.clock.now().toISOString(),
        ...(input.replacesSessionId === undefined ? {} : { replacesSessionId: input.replacesSessionId }) });
      if (outcome.state === "acquired") return outcome.lease;
      // Another worker actively running this workflow keeps the wait alive.
      if (outcome.lease.workerId !== input.workerId
        && this.#options.browserOwner.database.authority.runs.listActiveOwners(input.workflowId).some(owner => owner.workerId === outcome.lease.workerId)) {
        deadline = this.#options.clock.monotonicMs() + sessionAcquireMs; input.extendAcquisition?.();
      }
      const remaining = Math.min(deadline - this.#options.clock.monotonicMs(), input.remainingMs?.() ?? Infinity);
      if (remaining <= 0) throw new OnbaseSessionHeldError();
      await new Promise<void>((resolve, reject) => {
        const timer = this.#options.scheduler.schedule(this.#options.clock.monotonicMs() + Math.min(200, remaining), () => {
          input.signal.removeEventListener("abort", aborted); resolve();
        });
        const aborted = () => {
          timer.cancel();
          const cause: unknown = input.signal.reason;
          reject(cause instanceof Error ? cause : new Error("onbase-session-acquisition-cancelled", { cause }));
        };
        input.signal.addEventListener("abort", aborted, { once: true });
        if (input.signal.aborted) { input.signal.removeEventListener("abort", aborted); aborted(); }
      });
    }
  }

  async #closeWithProof(
    context: BrowserContext,
    lifecycle: ContextLifecycle,
    system: BrowserSystemId,
    reason: BrowserSessionCloseReason,
  ): Promise<void> {
    const owned = [...this.#owned.entries()].find(([, owned]) => owned.context === context), duo = owned?.[1].duo;
    const launch = owned === undefined ? undefined : this.#launches.get(owned[0]);
    const errors: unknown[] = [];
    try { if (launch === undefined) throw new ProfileCustodyUnavailableError(); launch.closing(); }
    catch (error) { errors.push(error); }
    const deadline = this.#options.clock.monotonicMs() + this.#options.config.browser.closeProofMs;
    let timer: ReturnType<BrowserDeadlineScheduler["schedule"]> | undefined;
    const brokerClose = duo === undefined ? undefined : Promise.race([duo.stop(), new Promise<never>((_resolve, reject) => {
      timer = this.#options.scheduler.schedule(deadline,
        () => reject(new Error("duo-broker-close-unproved")));
    })]);
    if (brokerClose !== undefined) {
      try { await brokerClose; } catch (error) { errors.push(error); }
    }
    timer?.cancel();
    try {
      await closeContextWithProof({ clock: this.#options.clock, scheduler: this.#options.scheduler,
        closeProofMs: Math.max(0, deadline - this.#options.clock.monotonicMs()) }, context, lifecycle, system, reason);
    } catch (error) { errors.push(error); }
    if (errors.length > 0) {
      const failure = retainAuthoritySourceClosure(errors, { directory: { context, owned, launch } });
      try { if (launch !== undefined) launch.uncertain(failure); }
      catch (retained) { errors.push(retained); }
      throw new BrowserSessionClosureUnprovedError([...errors, failure], `${system} browser session closure is unproved`, { cause: errors[0] });
    }
  }
}

export class DuoProvisioningError extends Error {
  readonly code = "duo-extension-provisioning-unavailable";
  constructor(options?: ErrorOptions) { super("Duo extension session provisioning could not be verified.", options); this.name = "DuoProvisioningError"; }
}

export function browserSignInFingerprint(config: Config, secrets: ProtectedSecretSource, system: BrowserSystemId, instance: RuntimeInstance, duo?: DuoSigningSource): Fingerprint {
  const { entries } = readProtectedCredentials(secrets);
  const urls = system === "new-kronos" ? config.urls.newKronos : system === "old-kronos" ? config.urls.oldKronos : config.urls[system];
  return FingerprintSchema.parse(sha256Hex(canonicalJsonStringify({ system, instance, urls,
    credentialIds: { userId: entries.ucpathUserId?.valueId ?? null, password: entries.ucpathPassword?.valueId ?? null },
    duo: { enabled: config.features.duoWebAuthn, extensionPath: config.paths.duoExtensionDir, publicIdentity: config.features.duoWebAuthn
      ? (() => { if (duo === undefined) throw new DuoProvisioningError(); duo.assertCurrent(); return duo.identity(); })() : null },
  })));
}

// UCSD systems share an SSO realm and credential pair, but hold distinct application sessions.
function readSsoCredentials(source: ProtectedSecretSource): SsoCredentials {
  let record: unknown;
  const captured: ProtectedSecretSource = { read: () => record ??= source.read() }; // One authentication sees one stored record.
  return { userId: requireSecret("ucpathUserId", captured),
    get password() { return requireSecret("ucpathPassword", captured); } }; // Read at guarded form submission only; a Duo-first sign-in never reads it.
}

export class OnbaseSessionHeldError extends Error {
  readonly code = "ONBASE_SESSION_HELD";
  constructor() { super(ERROR_CATALOG.ONBASE_SESSION_HELD.text); this.name = "OnbaseSessionHeldError"; }
}
