import { isOwnerLost } from "../../runs/lifecycle/run-record-service.js";
import type { BrowserScreenshotEvidence, WorkerBrowserResource } from "../../../workflow-kit/session.js";
import { TaskError } from "../../../workflow-kit/errors.js";
import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import type { TaskId, BrowserSystemId, Fingerprint } from "../../../rules/identity/ids.js";
import type { TaskLogger, BrowserDriver } from "../../../workflow-kit/task.js";
import type { RunBrowserScreenshotCapture } from "../../../workflow-kit/diagnostics.js";
import { BrowserLoginError } from "../../systems/browser-shared/login-contract.js";
import { withBrowserActionSession, withoutBrowserActionNotes } from "../../systems/browser-shared/action-notes.js";
import type { BrowserPresentationMode } from "../../../models/run/envelope.js";
import type { SystemSession } from "./session-registry.js";
import { heldResource, abortError, type SessionRegistry } from "./session-registry.js";
import type { SessionRequest, SessionAcquisition } from "./session-acquisition.js";

function requiredCaptureFailed(error: unknown): boolean {
  const seen = new Set<Error>();
  while (error instanceof Error && !(error instanceof AggregateError) && !seen.has(error)) {
    if (error instanceof TaskError) return error.code === "BROWSER_SCREENSHOT_CAPTURE_FAILED";
    seen.add(error);
    error = error.cause;
  }
  return false;
}

export class BrowserScreenshotUnavailableError extends Error {
  constructor(readonly reason: Extract<BrowserScreenshotEvidence, { state: "unavailable" }>["reason"]) { super(reason); this.name = "BrowserScreenshotUnavailableError"; }
}

export async function waitForOperation<Result>(
  operation: Promise<Result>,
  signal: AbortSignal,
  system: BrowserSystemId,
): Promise<Result> {
  if (signal.aborted) throw abortError(system);
  let removeAbort = (): void => undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    const listener = (): void => reject(new Error(`${system} driver lease was aborted during use`));
    signal.addEventListener("abort", listener, { once: true });
    removeAbort = (): void => signal.removeEventListener("abort", listener);
  });
  try {
    return await Promise.race([operation, aborted]);
  } finally {
    removeAbort();
  }
}

export interface TransactionDriverLeaseOwnership {
  readonly signal: AbortSignal;
  retainAfterFence(): void;
}

export function transactionLeaseOwnership(parent: AbortSignal, system: BrowserSystemId): TransactionDriverLeaseOwnership & { release(): void } {
  const lease = new AbortController();
  const follow = (): void => { lease.abort(parent.reason instanceof Error ? parent.reason : new Error(`${system} transaction driver lease was aborted during use`)); };
  if (parent.aborted) follow(); else parent.addEventListener("abort", follow, { once: true });
  let retained = false;
  const release = (): void => { parent.removeEventListener("abort", follow); };
  return {
    signal: lease.signal,
    retainAfterFence: () => {
      if (retained) throw new Error("transaction driver lease was retained after its fence more than once");
      lease.signal.throwIfAborted();
      retained = true;
      release();
    },
    release,
  };
}

export async function waitForTransactionOperation<Result>(operation: Promise<Result>, signal: AbortSignal): Promise<Result> {
  signal.throwIfAborted();
  let removeAbort = (): void => undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    const listener = (): void => { reject(signal.reason instanceof Error ? signal.reason : new Error("transaction driver lease was aborted during use")); };
    signal.addEventListener("abort", listener, { once: true });
    removeAbort = (): void => signal.removeEventListener("abort", listener);
  });
  try {
    return await Promise.race([operation, aborted]);
  } finally {
    removeAbort();
  }
}

export type ScreenshotOwner = Readonly<{ taskId: TaskId; nodeId: string; attempt: number; log: Pick<TaskLogger, "warn">; sampleLabels?: readonly string[] }>;
export type DriverUse<Result> = (driver: BrowserDriver, captureScreenshot: (boundary?: "step" | "before-submit" | "after-submit") => Promise<void>) => Promise<Result>;
interface LeaseContext {
  registry: SessionRegistry;
  request: SessionRequest;
  session: SystemSession;
  acquisitions: SessionRegistry["claimAcquisitions"];
  screenshotOwner: ScreenshotOwner | undefined;
  resource: WorkerBrowserResource;
}

function taskCapture(context: LeaseContext, active: () => boolean) {
  const { resource, request: { signal, configFingerprint }, screenshotOwner, registry } = context;
  const captureScreenshot = async (boundary: "step" | "before-submit" | "after-submit" = "step"): Promise<void> => {
    if (screenshotOwner === undefined) throw new Error("task screenshot capability is outside its owned lease");
    const assertLeaseActive = (): void => {
      if (!active() || signal.aborted) throw new TaskError(screenshotOwner.taskId, "BROWSER_SCREENSHOT_CAPTURE_FAILED", ERROR_CATALOG.BROWSER_SCREENSHOT_CAPTURE_FAILED.text);
    };
    assertLeaseActive();
    let reason: string | undefined;
    let detail: string | undefined;
    let failure: unknown;
    try {
      const unavailable = await captureLeaseScreenshot(registry, resource, { kind: "task-point", nodeId: screenshotOwner.nodeId, attempt: screenshotOwner.attempt, boundary }, { configFingerprint, assertLeaseActive, sampleLabels: screenshotOwner.sampleLabels });
      if (unavailable !== undefined) { reason = unavailable.reason; detail = unavailable.detail; failure = new BrowserScreenshotUnavailableError(unavailable.reason); }
    } catch (cause) {
      assertLeaseActive();
      failure = cause;
      reason = cause instanceof Error && ["Error", "TypeError", "RangeError", "ReferenceError", "SyntaxError", "URIError", "EvalError", "AggregateError", "TimeoutError"].includes(cause.name) ? cause.name : "Error";
    }
    if (reason !== undefined) {
      screenshotOwner.log.warn("Screenshot capture unavailable.", { code: "BROWSER_SCREENSHOT_CAPTURE_FAILED", boundary, reason, captureFailure: detail ?? reason });
      throw new TaskError(screenshotOwner.taskId, "BROWSER_SCREENSHOT_CAPTURE_FAILED", ERROR_CATALOG.BROWSER_SCREENSHOT_CAPTURE_FAILED.text, { cause: failure });
    }
  };
  return captureScreenshot;
}

export async function useDriver<Result>(context: LeaseContext, use: DriverUse<Result>): Promise<Result> {
  const { registry, resource, request: { need, signal, configFingerprint }, acquisitions, screenshotOwner } = context;
  let leaseActive = true;
  const captureScreenshot = taskCapture(context, () => leaseActive);
  let diagnosticsActive = false;
  let operationCompleted = false;
  let mayReset = false;
  try {
    signal.throwIfAborted();
    registry.apply(need.system, { type: "lease" });
    registry.observe(need.system, resource);
    resource.beginDiagnostics?.();
    diagnosticsActive = true;
    mayReset = acquisitions !== undefined;
    let result: Result;
    try { result = await withBrowserActionSession(resource.sessionId, () => use(resource.driver, captureScreenshot)); }
    finally { leaseActive = false; }
    resource.endDiagnostics?.();
    diagnosticsActive = false;
    operationCompleted = true;
    if (screenshotOwner === undefined) await withBrowserActionSession(resource.sessionId, () => captureLeaseScreenshot(registry, resource, { kind: "lease-end", outcome: "succeeded" }, { configFingerprint }));
    mayReset = false;
    await resetLease(registry, resource, signal);
    return result;
  } catch (leaseError) {
    return failLease(context, leaseError, { diagnosticsActive, operationCompleted, mayReset });
  }
}

async function failLease(context: LeaseContext, leaseError: unknown, status: {
  diagnosticsActive: boolean; operationCompleted: boolean; mayReset: boolean;
}): Promise<never> {
  const { registry, resource, request: { need, signal, configFingerprint }, session, acquisitions, screenshotOwner } = context;
  const { diagnosticsActive, operationCompleted, mayReset } = status;
  const ownerLost = isOwnerLost(leaseError);
  const failures: unknown[] = [leaseError];
  const failedSteps = ["operation"];
  if (diagnosticsActive) {
    resource.endDiagnostics?.();
    if (!ownerLost) {
      try {
        await withBrowserActionSession(resource.sessionId, () => captureLeaseScreenshot(registry, resource, { kind: "lease-end", outcome: "failed" }, { configFingerprint, sampleLabels: screenshotOwner?.sampleLabels }));
      } catch (captureError) {
        failures.push(captureError);
        failedSteps.push("selected browser screenshot");
      }
    }
  }
  let retainedResource: WorkerBrowserResource | undefined;
  if (canReset(context.request, mayReset, operationCompleted, leaseError)) {
    try {
      await resetLease(registry, resource, signal);
      retainedResource = resource;
    } catch (resetError) {
      failures.push(resetError);
      failedSteps.push("session reset");
    }
  }
  if (retainedResource === undefined && heldResource(session) === resource) {
    try {
      await registry.closeSystem(need.system, "poisoned");
    } catch (closeError) {
      failures.push(closeError);
      failedSteps.push("poison-close");
    }
  }
  const failure = leaseFailure(need.system, leaseError, failures, failedSteps);
  if (retainedResource === undefined) acquisitions?.set(need.system, { error: failure });
  throw ownerLost ? leaseError : failure;
}

async function resetLease(registry: SessionRegistry, resource: WorkerBrowserResource, signal: AbortSignal): Promise<void> {
  await resource.reset({ signal });
  registry.observeAndApply(resource.system, resource, { type: "reset" });
  registry.emit({ type: "browser-session:reset", system: resource.system, sessionId: resource.sessionId });
}

async function captureLeaseScreenshot(registry: SessionRegistry, resource: WorkerBrowserResource,
  trigger: Parameters<RunBrowserScreenshotCapture["capture"]>[0]["trigger"],
  { configFingerprint, assertLeaseActive, sampleLabels }: { configFingerprint: Fingerprint; assertLeaseActive?: () => void; sampleLabels?: readonly string[] | undefined },
): Promise<Pick<Extract<BrowserScreenshotEvidence, { state: "unavailable" }>, "reason" | "detail"> | undefined> {
  const context = registry.runScreenshotContext;
  if (context === undefined) {
    if (trigger.kind === "task-point") throw new Error("Required capture has no run binding");
    return;
  }
  if (registry.browserScreenshotCapture === undefined) {
    throw new Error(`run ${context.runId} selected browser screenshots but this worker has no screenshot persistence capability`);
  }
  if (resource.screenshot === undefined) {
    throw new Error(`run ${context.runId} selected browser screenshots but ${resource.system} has no screenshot capability`);
  }
  const screenshot = await resource.screenshot(sampleLabels);
  assertLeaseActive?.();
  await registry.browserScreenshotCapture.capture({
    runId: context.runId,
    descriptorFingerprint: context.descriptorFingerprint,
    configFingerprint,
    system: resource.system,
    trigger,
    screenshot,
    ...(sampleLabels === undefined ? {} : { sampleLabels }),
  });
  if (screenshot.state === "unavailable") return screenshot.detail === undefined ? { reason: screenshot.reason } : { reason: screenshot.reason, detail: screenshot.detail };
}

function canReset({ need, signal }: SessionRequest, mayReset: boolean, completed: boolean, error: unknown) {
  return mayReset && !signal.aborted && (need.access === "read" || completed || requiredCaptureFailed(error));
}

function retainedSessionUnavailable(system: BrowserSystemId, error: unknown): boolean {
  if (error instanceof BrowserLoginError) {
    return error.system === system && error.step === "verify-landing"
      && (error.check === "application-route" || error.check === "positive-evidence" || error.check === "sign-in-form-absent");
  }
  return error instanceof Error && /^TargetClosedError\d*$/u.test(error.constructor.name);
}

export function retainedOrNew(registry: SessionRegistry, acquisition: SessionAcquisition, request: SessionRequest,
  { idleAtRequest, prior }: { idleAtRequest: WorkerBrowserResource | undefined; prior: boolean }) {
  const { need, signal } = request;
  return withoutBrowserActionNotes(async () => {
    const acquire = () => acquisition.acquire(request);
    const candidate = await acquire();
    if (candidate !== idleAtRequest) return candidate;
    try {
      await candidate.reset({ signal });
      return candidate;
    } catch (error) {
      const failures = [error];
      try { await registry.closeSystem(need.system, "poisoned"); }
      catch (closeError) { failures.push(closeError); }
      if (failures.length > 1) {
        throw new AggregateError(failures, `${need.system} retained session check and poison-close both failed`, { cause: error });
      }
      if (prior || signal.aborted || !retainedSessionUnavailable(need.system, error)) throw error;
      return acquire();
    }
  });
}

export interface RunConfigFingerprintBinding {
  bindRunConfigFingerprint(
    fingerprint: Fingerprint,
    browserMode?: BrowserPresentationMode,
    screenshotContext?: Readonly<{
      runId: string;
      descriptorFingerprint: string;
    }>,
  ): void | (() => Promise<void>);
  releaseRunConfigFingerprint(): void;
}

export async function withBoundRunConfigFingerprint<Result>(
  sessions: RunConfigFingerprintBinding,
  fingerprint: Fingerprint,
  operation: () => Promise<Result>,
  { browserMode, screenshotContext }: { browserMode?: BrowserPresentationMode,
    screenshotContext?: Readonly<{
      runId: string;
      descriptorFingerprint: string;
    }> } = {}
): Promise<Result> {
  const releaseTabs = sessions.bindRunConfigFingerprint(fingerprint, browserMode, screenshotContext);
  try {
    return await operation();
  } finally {
    try { await releaseTabs?.(); } finally { sessions.releaseRunConfigFingerprint(); }
  }
}

function leaseFailure(system: BrowserSystemId, leaseError: unknown, failures: unknown[], failedSteps: string[]) {
  let failure = leaseError;
  if (failures.length > 1) {
    const summary = failedSteps.length === 2
      ? failedSteps.join(" and ") + " both failed"
      : failedSteps.slice(0, -1).join(", ") + ", and " + failedSteps.at(-1) + " all failed";
    failure = new AggregateError(failures, `${system} ${summary}`, { cause: leaseError });
  }
  return failure;
}
