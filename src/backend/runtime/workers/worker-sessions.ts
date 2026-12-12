import { BrowserSessionClosureUnprovedError } from "../../../workflow-kit/session.js";
import { WorkerControlRefusal } from "../../../models/run/worker-control.js";
import { z } from "zod";
import type { WorkerBrowserResource, WorkerBrowserSessionFactory } from "../../../workflow-kit/session.js";
import type { BrowserDriver } from "../../../workflow-kit/task.js";
import { DuoCeremonyReleaseFailedError } from "../gates/duo-ceremony-gate.js";
import type { DuoCeremonyGateFactory, DuoCeremonyGateHandle } from "../gates/duo-ceremony-gate.js";
import { BrowserSessionIdSchema, BrowserSystemIdSchema, FingerprintSchema, WorkflowIdSchema } from "../../../rules/identity/ids.js";
import type { BrowserSystemId, Fingerprint, WorkflowId } from "../../../rules/identity/ids.js";
import { BrowserPresentationModeSchema } from "../../../models/run/envelope.js";
import type { BrowserPresentationMode } from "../../../models/run/envelope.js";
import { LoginResultSchema, SessionNeedSchema } from "../../../models/sessions/session.js";
import type { LoginResult, SessionNeed } from "../../../models/sessions/session.js";
import type { TaskStoreRegistry } from "../../../workflow-kit/task-registry.js";
import type { WorkerSessionEvent, WorkerSessionManagerOptions, PendingAcquisition, SystemSession } from "./session-registry.js";
import { browserStoreFor, effectiveResourceBrowserMode, heldResource, closureUnproved, WorkerSessionClosureUnprovedError, SessionRegistry } from "./session-registry.js";
import type { SessionRequest, LoginEnvelope } from "./session-acquisition.js";
import { sessionAcquisitionTimeoutText, SessionAcquisitionTimeoutError, observeAbandonedAcquisition, waitForAcquisition, SessionAcquisition } from "./session-acquisition.js";
import { BrowserScreenshotUnavailableError, waitForOperation, transactionLeaseOwnership, waitForTransactionOperation, useDriver, retainedOrNew, withBoundRunConfigFingerprint } from "./session-driver-lease.js";
import type { TransactionDriverLeaseOwnership, ScreenshotOwner, DriverUse, RunConfigFingerprintBinding } from "./session-driver-lease.js";
import { assertControlTarget, controlBrowser } from "./session-control.js";

export type {
  BrowserSessionCloseProof,
  BrowserSessionCloseReason,
  WorkerBrowserResource,
  WorkerBrowserSessionFactory,
} from "../../../workflow-kit/session.js";

export { withBoundRunConfigFingerprint, type RunConfigFingerprintBinding };
export { WorkerSessionClosureUnprovedError, type WorkerSessionEvent, type WorkerSessionManagerOptions };
export { SessionAcquisitionTimeoutError, sessionAcquisitionTimeoutText };
export { BrowserScreenshotUnavailableError, type TransactionDriverLeaseOwnership };

export class WorkerSessionManager {
  readonly #registry: SessionRegistry;
  readonly #acquisition: SessionAcquisition;

  constructor(options: WorkerSessionManagerOptions) {
    this.#registry = new SessionRegistry(options, this);
    this.#acquisition = new SessionAcquisition(this.#registry, launchSession.bind(undefined, this.#registry), system => this.#registry.closeSystem(system, "fresh-boundary"));
  }

  async parkForExecution(workflowId: WorkflowId, stores: TaskStoreRegistry): Promise<void> {
    if (workflowId !== this.#registry.executionWorkflowId || stores !== this.#registry.stores) await this.closeAll("parked");
  }

  configureExecution(workflowId: WorkflowId, stores: TaskStoreRegistry): void {
    if (workflowId === this.#registry.executionWorkflowId && stores === this.#registry.stores) return;
    if (this.#registry.controlInFlight || this.#registry.runConfigFingerprint !== undefined || this.#registry.closingReason !== undefined
      || [...this.#registry.systems.values()].some(session => session.state.state !== "closed" || session.acquisition !== undefined || session.turn !== undefined)) {
      throw new WorkerSessionClosureUnprovedError(this.#registry.workerId);
    }
    this.#registry.executionWorkflowId = WorkflowIdSchema.parse(workflowId);
    this.#registry.stores = stores;
  }

  configureRunResources(resources: Readonly<{ sessionFactory: WorkerBrowserSessionFactory; sessionAcquireMs: number; duoCeremony: DuoCeremonyGateFactory; defaultBrowserMode: BrowserPresentationMode }>): void {
    if (this.#registry.controlInFlight || this.#registry.runConfigFingerprint !== undefined || this.#registry.acquiring()) throw new Error("run-resources-cannot-change-during-execution");
    this.#registry.factory = resources.sessionFactory;
    this.#registry.acquireDeadlineMs = z.number().int().positive().parse(resources.sessionAcquireMs);
    this.#registry.duoCeremony = resources.duoCeremony;
    this.#registry.defaultBrowserMode = BrowserPresentationModeSchema.parse(resources.defaultBrowserMode);
  }

  async prepareProfile(needInput: SessionNeed, instance: string | undefined, signal: AbortSignal): Promise<void> {
    const need = SessionNeedSchema.parse(needInput), configFingerprint = this.#registry.runConfigFingerprint, browserMode = this.#registry.runBrowserMode;
    if (configFingerprint === undefined || browserMode === undefined || this.#registry.closingReason !== undefined || this.#registry.controlInFlight) throw new Error("browser-profile-preparation-unavailable");
    await this.#registry.withSystemTurn(need.system, signal, async () => {
      const session = this.#registry.session(need.system);
      if (session.failure !== undefined) throw session.failure;
      if (closureUnproved(session.state)) throw new WorkerSessionClosureUnprovedError(this.#registry.workerId);
      const existing = heldResource(session);
      if (existing !== undefined) {
        if (existing.instance === instance && existing.configFingerprint === configFingerprint
          && effectiveResourceBrowserMode(existing, this.#registry.defaultBrowserMode) === browserMode) return;
        await this.#registry.closeSystem(need.system, "fresh-boundary");
      }
      const acquired = this.#registry.onActivity?.("acquiring");
      try { await this.#registry.factory.probeProfile({ workerId: this.#registry.workerId, system: need.system, ...(instance === undefined ? {} : { instance }), browserMode, signal }); }
      catch (error) {
        if (error instanceof BrowserSessionClosureUnprovedError) this.#registry.loseCustody(need.system, { type: "launch-uncertain" }, error);
        throw error;
      } finally { acquired?.(); }
    });
  }

  activeSystems(): readonly BrowserSystemId[] {
    return Object.freeze([...this.#registry.systems].filter(([, session]) => heldResource(session) !== undefined).map(([system]) => system));
  }

  assertControlTarget(sessionId: string): WorkerBrowserResource {
    return assertControlTarget(this.#registry, sessionId);
  }

  controlBrowser(type: "refresh-browser" | "reopen-browser", sessionId: string, signal: AbortSignal): Promise<WorkerBrowserResource> {
    return controlBrowser(this.#registry, this.#acquisition, { type, sessionId, signal });
  }

  bindRunConfigFingerprint(
    fingerprint: Fingerprint,
    browserMode?: BrowserPresentationMode,
    screenshotContext?: Readonly<{
      runId: string;
      descriptorFingerprint: string;
    }>,
  ): void | (() => Promise<void>) {
    const parsed = FingerprintSchema.parse(fingerprint);
    if (this.#registry.controlInFlight) throw new WorkerControlRefusal("worker-browser-control-in-progress");
    if (this.#registry.runConfigFingerprint !== undefined) {
      throw new Error(
        `worker ${this.#registry.workerId} already has a bound run config fingerprint; one worker owns one active run`,
      );
    }
    if (this.#registry.singleAcquisitionPerSystemPerClaim) this.#registry.claimAcquisitions = new Map();
    this.#registry.runConfigFingerprint = parsed;
    this.#registry.runBrowserMode = BrowserPresentationModeSchema.parse(browserMode ?? this.#registry.defaultBrowserMode);
    this.#registry.runScreenshotContext = screenshotContext === undefined
      ? undefined
      : Object.freeze({
        runId: screenshotContext.runId,
        descriptorFingerprint: screenshotContext.descriptorFingerprint,
      });
    if (this.#registry.factory.sharedBrowserHost) return () => this.closeAll("parked");
  }

  releaseRunConfigFingerprint(): void {
    if (this.#registry.runConfigFingerprint === undefined) {
      throw new Error(`worker ${this.#registry.workerId} has no bound run config fingerprint to release`);
    }
    this.#registry.claimAcquisitions = undefined;
    this.#registry.runConfigFingerprint = undefined;
    this.#registry.runBrowserMode = undefined;
    this.#registry.runScreenshotContext = undefined;
  }

  async withDriver<Result>(
    needInput: SessionNeed, instance: string | undefined, signal: AbortSignal,
    ...[operation, screenshotOwner]: [
      operation: (driver: BrowserDriver, captureScreenshot: (boundary?: "step" | "before-submit" | "after-submit") => Promise<void>) => Promise<Result>,
      screenshotOwner?: ScreenshotOwner,
    ]
  ): Promise<Result> {
    const need = SessionNeedSchema.parse(needInput);
    return this.#withDriverLease({ need, instance, signal }, (driver, captureScreenshot) => waitForOperation(
      Promise.resolve().then(() => operation(driver, captureScreenshot)),
      signal,
      need.system,
    ), screenshotOwner);
  }

  async withTransactionDriver<Result>(
    needInput: SessionNeed, instance: string | undefined, signal: AbortSignal,
    ...[operation, screenshotOwner]: [
      operation: (driver: BrowserDriver, ownership: TransactionDriverLeaseOwnership, captureScreenshot: (boundary?: "step" | "before-submit" | "after-submit") => Promise<void>) => Promise<Result>,
      screenshotOwner?: ScreenshotOwner,
    ]
  ): Promise<Result> {
    const need = SessionNeedSchema.parse(needInput);
    if (need.access !== "transaction") {
      throw new Error(`${need.system} retained driver lease requires transaction access`);
    }
    const ownership = transactionLeaseOwnership(signal, need.system);
    try {
      return await this.#withDriverLease({ need, instance, signal: ownership.signal }, (driver, captureScreenshot) =>
        waitForTransactionOperation(Promise.resolve().then(() => operation(driver, ownership, captureScreenshot)), ownership.signal),
        screenshotOwner);
    } finally {
      ownership.release();
    }
  }

  async #withDriverLease<Result>({ need, instance, signal }: Pick<SessionRequest, "need" | "instance" | "signal">,
    use: DriverUse<Result>, screenshotOwner?: ScreenshotOwner,
  ): Promise<Result> {
    if (this.#registry.closingReason !== undefined) {
      throw new Error(
        `${need.system} driver lease cannot start while worker sessions are closing for ${this.#registry.closingReason}`,
      );
    }
    const configFingerprint = this.#registry.runConfigFingerprint;
    const browserMode = this.#registry.runBrowserMode;
    if (configFingerprint === undefined) {
      throw new Error(
        `${need.system} driver lease requires the claimed run's bound config fingerprint; none is bound`,
      );
    }
    if (browserMode === undefined) {
      throw new Error(`${need.system} driver lease requires the claimed run's bound browser presentation; none is bound`);
    }
    const session = this.#registry.session(need.system);
    const idleAtRequest = session.state.state === "authenticated" && session.state.lease === "idle"
      ? heldResource(session) : undefined;
    const acquisitions = this.#registry.claimAcquisitions;
    return this.#registry.withSystemTurn(need.system, signal, async () => {
      const request = { need, instance, configFingerprint, browserMode, signal };
      const registry = this.#registry;
      const prior = acquisitions?.get(need.system);
      if (prior !== undefined) {
        if (session.failure !== undefined) throw session.failure;
        if (closureUnproved(session.state)) throw new WorkerSessionClosureUnprovedError(this.#registry.workerId);
        if ("error" in prior) throw prior.error;
        if (need.session === "fresh" || heldResource(session) !== prior.resource || prior.resource.instance !== instance) {
          throw new Error(`${need.system} was already acquired by this claim`);
        }
      }
      if (need.session === "fresh" && session.acquisition === undefined) {
        await this.#registry.closeSystem(need.system, "fresh-boundary");
      }
      let resource: WorkerBrowserResource;
      try {
        resource = await retainedOrNew(registry, this.#acquisition, request, { idleAtRequest, prior: prior !== undefined });
      } catch (error) {
        acquisitions?.set(need.system, { error });
        throw error;
      }
      acquisitions?.set(need.system, { resource });
      return useDriver({ registry, request, session, acquisitions, resource, screenshotOwner }, use);
    });
  }

  async closeAll(reason: "parked" | "worker-stop"): Promise<void> {
    if (this.#registry.closingReason !== undefined) {
      throw new Error(`worker ${this.#registry.workerId} browser sessions are already closing for ${this.#registry.closingReason}`);
    }
    this.#registry.closingReason = reason;
    let parkingFailure: { error: unknown } | undefined;
    const failures: unknown[] = [];
    try {
      const sessions = [...this.#registry.systems];
      const systems = new Set<BrowserSystemId>([
        ...sessions.filter(([, session]) => heldResource(session) !== undefined).map(([system]) => system),
        ...sessions.filter(([, session]) => session.acquisition !== undefined).map(([system]) => system),
        ...sessions.filter(([, session]) => session.failure !== undefined).map(([system]) => system),
        ...sessions.filter(([, session]) => session.turn !== undefined).map(([system]) => system),
      ]);
      if (reason === "parked" && systems.size > 0) {
        try { this.#registry.onParking?.(); } catch (error) { parkingFailure = { error }; }
      }
      for (const system of systems) this.#registry.session(system).stopLogin?.(reason);
      for (const system of systems) {
        const session = this.#registry.session(system);
        const starting = session.acquisition;
        try {
          await this.#registry.withSystemTurn(
            system,
            new AbortController().signal,
            async () => {
              if (starting !== undefined) await awaitPending(this.#registry, system, starting, failures);
              try { await this.#registry.closeSystem(system, reason); }
              finally { if (session.acquisition === starting) session.acquisition = undefined; }
              if (session.failure !== undefined) failures.push(session.failure);
            },
          );
        } catch (error) {
          failures.push(error);
        }
      }
    } finally {
      this.#registry.closingReason = undefined;
    }
    if (failures.length > 0) {
      if (parkingFailure !== undefined) failures.push(parkingFailure.error);
      throw new WorkerSessionClosureUnprovedError(this.#registry.workerId, failures);
    }
    if (parkingFailure !== undefined) throw parkingFailure.error;
  }
}

async function awaitPending(registry: SessionRegistry, system: BrowserSystemId, starting: PendingAcquisition, failures: unknown[]) {
  const closing = new AbortController();
  const timeout = new Error(`${system} pending acquisition closure exceeded its ${registry.acquireDeadlineMs}ms bound; closure is unproved`);
  const handle = registry.scheduler.schedule(registry.clock.monotonicMs() + registry.acquireDeadlineMs, () => {
    try { registry.loseCustody(system, { type: "acquisition-close-timeout" }, timeout); }
    finally { closing.abort(timeout); }
  });
  try { await waitForAcquisition(starting.result, closing.signal, system); }
  catch (error) {
    if (error === timeout) throw error;
    if ((error instanceof BrowserSessionClosureUnprovedError || error instanceof DuoCeremonyReleaseFailedError)
      && registry.session(system).failure === undefined) failures.push(error);
  } finally {
    handle.cancel();
  }
}

async function launchSession(registry: SessionRegistry, request: SessionRequest, gate: DuoCeremonyGateHandle, envelope: LoginEnvelope) {
  const { need, instance, signal, configFingerprint, browserMode } = request;
  const store = browserStoreFor(registry.stores, need.system);
  const exclusive = store.session.exclusive === true;
  if (exclusive !== (need.exclusive === true)) {
    throw new Error(`${need.system} session exclusivity disagrees with its registered provider`);
  }
  const acquired = registry.onActivity?.("acquiring");
  let resource: WorkerBrowserResource;
  try {
    resource = await registry.factory.open({
      workerId: registry.workerId,
      workflowId: registry.executionWorkflowId,
      system: need.system,
      ...(instance === undefined ? {} : { instance }),
      configFingerprint,
      browserMode,
      acceptDownloads: need.acceptDownloads === true,
      exclusive,
      signal,
      duoCeremony: gate,
      claimStaleRequestRecovery: envelope.claimStaleRequestRecovery,
      ...(envelope.replacesSessionId === undefined ? {} : { replacesSessionId: envelope.replacesSessionId }),
      acquisitionRemainingMs: () => Math.max(0, envelope.deadlineMonotonicMs() - registry.clock.monotonicMs()),
      extendAcquisition: envelope.extend,
    });
  } catch (error) {
    registry.apply(need.system, { type: "launch-failed" });
    throw error;
  } finally { acquired?.(); }
  const session = registry.session(need.system);
  session.browser = { resource, openedAt: registry.clock.now().toISOString(), factory: registry.factory, acquireMs: registry.acquireDeadlineMs, duo: registry.duoCeremony, defaultMode: registry.defaultBrowserMode };
  registry.apply(need.system, { type: "launched" });
  return authenticate(registry, request, { session, resource, store, exclusive, envelope });
}

interface LoginContext {
  session: SystemSession;
  resource: WorkerBrowserResource;
  store: ReturnType<typeof browserStoreFor>;
  exclusive: boolean;
  envelope: LoginEnvelope;
}

function validateLaunch(registry: SessionRegistry, { need, instance, configFingerprint, browserMode }: SessionRequest,
  { resource, exclusive }: LoginContext) {
  BrowserSessionIdSchema.parse(resource.sessionId);
  BrowserSystemIdSchema.parse(resource.system);
  if (resource.system !== need.system || resource.driver.system !== need.system) {
    throw new Error(
      `${need.system} session factory returned resource ${resource.system} with driver ${resource.driver.system}`,
    );
  }
  const resourceBrowserMode = effectiveResourceBrowserMode(resource, registry.defaultBrowserMode);
  if (resource.instance !== instance
    || resource.configFingerprint !== configFingerprint
    || resourceBrowserMode !== browserMode
    || resource.acceptDownloads !== (need.acceptDownloads === true)
    || resource.exclusive !== exclusive) {
    throw new Error(`${need.system} session factory returned a resource with mismatched launch options`);
  }
}

async function authenticate(registry: SessionRegistry, request: SessionRequest, context: LoginContext) {
  const { session, resource, store, exclusive, envelope } = context;
  const { need, instance, signal } = request;
  let login: LoginResult;
  let stopClose: Promise<void> | undefined;
  try {
    validateLaunch(registry, request, context);
    const authenticated = registry.onActivity?.("authenticating");
    session.stopLogin = reason => {
      if (stopClose === undefined) {
        registry.apply(need.system, { type: "close", reason });
        stopClose = registry.closeResource(need.system, resource, reason, exclusive);
      }
      stopClose.catch(observeAbandonedAcquisition);
    };
    try {
      await envelope.acquireLogin(resource.authentication);
      registry.observe(need.system, resource);
      login = LoginResultSchema.parse(await store.session.login(resource.authentication, {
        ...(instance === undefined ? {} : { instance }),
        signal,
      }));
    } finally {
      session.stopLogin = undefined;
      authenticated?.();
    }
    if (stopClose !== undefined) throw new Error(`${need.system} login was stopped before it settled`);
  } catch (loginError) {
    if (stopClose === undefined) registry.apply(need.system, { type: "login-failed" });
    try {
      await (stopClose ?? registry.closeResource(need.system, resource, "login-failed", exclusive));
    } catch (closeError) {
      throw new AggregateError(
        [loginError, closeError],
        `${need.system} login and cleanup both failed`,
        { cause: closeError },
      );
    }
    throw loginError;
  }
  registry.apply(need.system, { type: "signed-in" });
  registry.observe(need.system, resource);
  registry.emit({ type: "browser-session:start", system: resource.system, sessionId: resource.sessionId, login });
  return resource;
}
