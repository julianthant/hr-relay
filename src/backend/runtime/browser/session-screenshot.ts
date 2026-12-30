import { NEW_KRONOS_SEARCH_QUERY_LABEL } from "../../../models/ui/new-kronos-timecard.js";
import { peopleSelectors } from "../../systems/new-kronos/driver/pay-rule-ui-registry.js";
import { UCPATH_PENDING_READ_RECIPES } from "../../systems/ucpath/driver/ui-registry.js";
import { UCPATH_HIRE_UI } from "../../systems/ucpath/driver/hire-ui-registry.js";
import { I9_CREATION_UI, I9_UI_REGISTRY } from "../../systems/i9/driver/ui-registry.js";
import type { Frame, Locator, Page } from "playwright";
import type { WorkerBrowserResource, BrowserScreenshotEvidence } from "../../../workflow-kit/session.js";
import type { WorkerId } from "../../../rules/identity/ids.js";
import type { AuthenticatedApplicationEvidence } from "../../systems/browser-shared/login-contract.js";
import type { BrowserSystemBinding } from "./system-bindings.js";
import type { attachBrowserDiagnostics } from "./browser-diagnostics.js";
import { captureFullPage, FullPageCaptureFailedError, FullPageCaptureRefusedError, FullPageCaptureRestoreError } from "./full-page-capture.js";
import { serializeErrorCauses } from "../../../models/failures/error-origins.js";

import type { BrowserSessionFactoryOptions } from "./browser-session-factory.js";

const ssnRecipes = (page: Page, frame: Frame): Locator[] => [frame.locator(UCPATH_PENDING_READ_RECIPES.ssn), ...frame === page.mainFrame()
  ? [UCPATH_HIRE_UI.field(page, "ssn"), I9_CREATION_UI.field(page, "ssn"), I9_UI_REGISTRY.ssn(I9_UI_REGISTRY.dialog(page))] : []];
const SSN_CONTROL_NAME = /social security|national id|\bssn\b/iu;
const CAPTURE_MASK_ATTRIBUTE = "data-relay-capture-mask";
type SsnWatchWindow = Window & { __relaySsnWatch?: { settle(covered: Node[]): boolean | "observer-unavailable"; stop(): void } };

const ssnWatchOptions = {
  source: SSN_CONTROL_NAME.source,
  flags: SSN_CONTROL_NAME.flags,
  mark: CAPTURE_MASK_ATTRIBUTE,
  controlSelector: "input, textarea, [role=textbox], [role=spinbutton]",
  nonTextInputs: ["button", "checkbox", "color", "file", "hidden", "image", "radio", "range", "reset", "submit"],
};

function installSsnWatch({ source, flags, mark, controlSelector, nonTextInputs }: typeof ssnWatchOptions) {
  const pattern = new RegExp(source, flags), marked = new Set<Element>(), target = window as SsnWatchWindow;
  const scan = { shown(el: Element): boolean {
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 && el.checkVisibility({ visibilityProperty: true });
    }, named(el: Element): boolean { const root = el.getRootNode() as Document | ShadowRoot;
      const labelledBy = (el.getAttribute("aria-labelledby") ?? "").split(/\s+/u).filter(id => id !== "").map(id => root.getElementById(id)?.textContent ?? null);
      const labels = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? [...el.labels ?? []].map(label => label.textContent) : [];
      return [el.getAttribute("aria-label"), el.getAttribute("placeholder"), el.getAttribute("title"), ...labelledBy, ...labels].some(name => name !== null && pattern.test(name));
    },
    controls(root: ParentNode): Element[] { return [...root.querySelectorAll(controlSelector)].filter(el => el.isConnected && scan.named(el)); },
    covered(el: Element): boolean { return marked.has(el) && el.getAttribute(mark) === ""; },
    uncovered(): boolean { return scan.controls(document).some(el => scan.shown(el) && !scan.covered(el)); },
    textEntry(el: Element): boolean { return el instanceof HTMLInputElement ? !nonTextInputs.includes(el.type) : el.matches(controlSelector); },
    shadowRoots(root: ParentNode): ShadowRoot[] { return [...root.querySelectorAll("*")].flatMap(el => el.shadowRoot === null ? [] : [el.shadowRoot]); },
    shadowed(): boolean { const roots = scan.shadowRoots(document);
      for (const root of roots) {
        if ([...root.querySelectorAll(controlSelector)].some(el => scan.textEntry(el) && !scan.covered(el))) return true;
        roots.push(...scan.shadowRoots(root));
      }
      return false; },
    escaped(record: MutationRecord): boolean { return [...record.removedNodes].some(node => node instanceof Element
        && [node, ...node.querySelectorAll(controlSelector)].some(el => el.matches(controlSelector) && el.isConnected && !document.contains(el) && scan.textEntry(el))); },
    unmarked(record: MutationRecord): boolean { return record.attributeName === mark && record.target instanceof Element && marked.has(record.target) && record.target.getAttribute(mark) !== ""; },
  };
  target.__relaySsnWatch?.stop();
  let seen: boolean | "observer-unavailable" = false;
  const observer = new MutationObserver(records => {
    if (seen === "observer-unavailable") return;
    try { if (scan.uncovered() || records.some(record => scan.escaped(record) || scan.unmarked(record))) seen = true; }
    catch { seen = "observer-unavailable"; }
  });
  target.__relaySsnWatch = { settle(next) {
      if (seen === "observer-unavailable") return seen;
      for (const node of next) if (node instanceof Element) { node.setAttribute(mark, ""); marked.add(node); }
      const exposed = seen || scan.uncovered() || scan.shadowed();
      seen = false;
      return exposed;
    }, stop() {
      observer.disconnect();
      for (const el of marked) el.removeAttribute(mark);
      delete target.__relaySsnWatch;
    } };
  observer.observe(document, { subtree: true, childList: true, characterData: true, attributes: true,
    attributeFilter: ["class", "style", "hidden", "open", "aria-label", "aria-labelledby", "placeholder", "title", "for", "id", mark] });
}

function watchSsnControls(frame: Frame): Promise<void> {
  return frame.evaluate(installSsnWatch, ssnWatchOptions);
}

const PLAYWRIGHT_OBJECTS = new Set(["page", "frame", "locator", "elementHandle", "jsHandle", "browserContext"]);
const PLAYWRIGHT_METHODS = new Set(["evaluate", "evaluateAll", "evaluateHandle", "screenshot", "setViewportSize", "waitForTimeout", "count",
  "cookies", "isVisible", "waitFor", "inputValue", "textContent", "frameElement", "goto"]);
const PAGE_ERROR_CLASSES = new Set(["Error", "TypeError", "ReferenceError", "RangeError", "SyntaxError", "EvalError", "URIError", "AggregateError"]);
const DETACHED_FRAME_FAILURE = /^(?:frame\.evaluate|locator\.count): (?:Frame was detached|Frame has been detached\.)$/u;
const DESTROYED_FRAME_CONTEXT = /^(?:frame\.evaluate|locator\.count): Execution context was destroyed, most likely because of a navigation\.?$/u;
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

type CaptureInput = {
  page: Page; binding: BrowserSystemBinding; options: BrowserSessionFactoryOptions;
  sessionId: WorkerBrowserResource["sessionId"]; workerId: WorkerId; assertCurrent: () => void;
  recordEvidence: (evidence: AuthenticatedApplicationEvidence) => void;
  events: { pageVersion: number; mainPageVersion: number; childNavigations: WeakMap<Frame, number> };
  diagnostics: ReturnType<typeof attachBrowserDiagnostics>;
};

function captureScope(input: CaptureInput) {
  const { page, assertCurrent, events, sessionId, options } = input;
  assertCurrent();
  const version = events.pageVersion;
  const mainVersion = events.mainPageVersion;
  let captureSettled = false;
  const pageChanged = (): boolean => captureSettled ? events.mainPageVersion !== mainVersion : events.pageVersion !== version;
  const lostSettledChildContext = (frame: Frame, navigation: number | undefined, error: unknown): boolean => {
    if (!captureSettled || pageChanged() || page.isClosed() || frame === page.mainFrame() || !(error instanceof Error)) return false;
    const contextDestroyed = DESTROYED_FRAME_CONTEXT.test(error.message);
    if (frame.isDetached()) return contextDestroyed || DETACHED_FRAME_FAILURE.test(error.message);
    return contextDestroyed && events.childNavigations.get(frame) !== navigation;
  };
  const identity = { pageVersion: version, sessionId, observedAt: options.clock.now().toISOString() };
  const unavailable = (reason: Extract<BrowserScreenshotEvidence, { state: "unavailable" }>["reason"], detail?: string): BrowserScreenshotEvidence =>
    Object.freeze({ ...identity, state: "unavailable", reason, ...(detail === undefined ? {} : { detail }) });

  const secretControls = 'input[type="password"], input[autocomplete="one-time-code"], input[autocomplete="current-password"], input[autocomplete="new-password"]';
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
  return { ...input, identity, version, unavailable, pageChanged, lostSettledChildContext, secretControls, secretPresent,
    settle: () => { captureSettled = events.pageVersion === version; } };
}

type Scope = ReturnType<typeof captureScope>;
type Stage = Parameters<typeof captureFailureDetail>[0];

function captureOptions(scope: Scope, sampleLabels: readonly string[] | undefined, verifying: () => void): Parameters<typeof captureFullPage>[1] {
  const { page, binding, recordEvidence, options, options: { config }, workerId, sessionId, version, events, assertCurrent, secretPresent, secretControls } = scope;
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
  return {
    ...(sampleLabels === undefined ? {} : { sampleLabels }),
    assertCurrent,
    secretControls,
    onBandRetry: detail => options.onDebug?.(workerId, {
      phase: "reset", correlationId: sessionId, reason: "capture-band-retry", message: detail,
    }),
    afterCapture: async () => {
      verifying();
      assertCurrent();
      const after = await binding.verifyAuthenticated({ page, config, recordEvidence, assertCurrent });
      assertCurrent();
      if (!after.authenticated || events.pageVersion !== version) throw new FullPageCaptureRefusedError("page-changed");
    },
    mask: frame => [frame.locator(`[${CAPTURE_MASK_ATTRIBUTE}]`), frame.locator(UCPATH_PENDING_READ_RECIPES.ssn),
      ...binding.system === "new-kronos" ? [
        frame.locator(peopleSelectors.person), frame.getByRole("textbox", { name: NEW_KRONOS_SEARCH_QUERY_LABEL, exact: true }),
        frame.locator('[role="menuitemradio"]'),
      ] : []],
    assertSafe: async () => {
      assertCurrent();
      if (events.pageVersion !== version) throw new FullPageCaptureRefusedError("page-changed");
      for (const frame of page.frames()) {
        if (await secretPresent(frame)) throw new FullPageCaptureRefusedError("secret-controls-present");
        await settleSsnWatch(frame);
      }
      if (events.pageVersion !== version) throw new FullPageCaptureRefusedError("page-changed");
    },
  };
}

async function watchedCapture(scope: Scope, frames: Frame[], sampleLabels: readonly string[] | undefined, verifying: () => void) {
  const { page, assertCurrent, events: { childNavigations }, lostSettledChildContext } = scope;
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
  let capture: Awaited<ReturnType<typeof captureFullPage>>;
  try {
    for (const frame of frames) { assertCurrent(); ssnWatched.push(frame); await watchSsnControls(frame); }
    capture = await captureFullPage(page, captureOptions(scope, sampleLabels, verifying));
    scope.settle();
  } catch (error) {
    const errors = await unwatch();
    throw errors.length === 0 ? error : new FullPageCaptureRestoreError([error, ...errors]);
  }
  const stopErrors = await unwatch();
  if (stopErrors.length > 0) throw new FullPageCaptureRestoreError(stopErrors);
  return capture;
}

async function publishCapture(scope: Scope, frames: Frame[], capture: Awaited<ReturnType<typeof captureFullPage>>): Promise<BrowserScreenshotEvidence> {
  const { page, identity, diagnostics, events: { childNavigations }, assertCurrent, unavailable, pageChanged, secretPresent, lostSettledChildContext } = scope;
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
}

export async function sessionScreenshot(input: CaptureInput, sampleLabels?: readonly string[]): Promise<BrowserScreenshotEvidence> {
  const scope = captureScope(input);
  const { page, binding, options, recordEvidence, assertCurrent, events, version, unavailable, secretPresent } = scope;
  const { config } = options;
  if (page.isClosed()) return unavailable("page-closed");
  let stage: Stage = "sign-in-check";
  try {
    const proof = await binding.verifyAuthenticated({ page, config, recordEvidence, assertCurrent });
    assertCurrent();
    if (!proof.authenticated) return unavailable("authentication-unverified", `sign-in-check-${proof.check}`);
    stage = "secret-check";
    const frames = page.frames();
    for (const frame of frames) {
      if (await secretPresent(frame)) return unavailable("secret-controls-present");
    }
    if (events.pageVersion !== version) return unavailable("page-changed");
    stage = "page-capture";
    const capture = await watchedCapture(scope, frames, sampleLabels, () => { stage = "final-sign-in-check"; });
    assertCurrent();
    stage = "secret-check";
    return await publishCapture(scope, frames, capture);
  } catch (error) {
    return captureFailure(scope, stage, error);
  }
}

function captureFailure(scope: Scope, stage: Stage, error: unknown): BrowserScreenshotEvidence {
  const { assertCurrent, unavailable, pageChanged, options, workerId, sessionId } = scope;
  if (error instanceof FullPageCaptureRestoreError) throw error;
  assertCurrent();
  if (error instanceof FullPageCaptureFailedError) return unavailable(error.reason, error.detail);
  if (error instanceof FullPageCaptureRefusedError) return unavailable(error.reason);
  if (pageChanged()) return unavailable("page-changed");
  const causes = serializeErrorCauses(error);
  const detail = captureFailureDetail(stage, error, causes[0]?.name ?? "error");
  for (const [index, cause] of causes.entries()) {
    options.onDebug?.(workerId, { phase: "failed", correlationId: sessionId,
      reason: "capture-cause", code: cause.code, message: cause.name, stack: cause.stack, ...(index === 0 ? { area: detail } : {}) });
  }
  return unavailable("verification-failed", detail);
}
