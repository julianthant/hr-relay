import { closeProofComplete } from "../../../workflow-kit/session.js";
import { WorkerBrowserObservationSchema, type WorkerBrowserObservation } from "../../../models/run/worker-control.js";
import { z } from "zod";
import type { BrowserSessionCloseReason, WorkerBrowserResource, WorkerBrowserSessionFactory } from "../../../workflow-kit/session.js";
import type { RunBrowserScreenshotCapture } from "../../../workflow-kit/diagnostics.js";
import type { Clock } from "../../../rules/time/clock.js";
import type { MonotonicDeadlineScheduler } from "../scheduling/deadline-scheduler.js";
import type { DuoCeremonyGateFactory } from "../gates/duo-ceremony-gate.js";
import { IsoInstantSchema, WorkerIdSchema, WorkflowIdSchema } from "../../../rules/identity/ids.js";
import type { BrowserSessionId, BrowserSystemId, Fingerprint, WorkerId, WorkflowId } from "../../../rules/identity/ids.js";
import { BrowserPresentationModeSchema } from "../../../models/run/envelope.js";
import type { BrowserPresentationMode } from "../../../models/run/envelope.js";
import type { LoginResult } from "../../../models/sessions/session.js";
import type { RegisteredTaskStore, TaskStoreRegistry } from "../../../workflow-kit/task-registry.js";
import { transitionWorkerSession, workerSessionHealth, workerSessionStateKey } from "./worker-session-state.js";
import type { WorkerSessionBrowser, WorkerSessionState, WorkerSessionEvent as SessionTransition } from "./worker-session-state.js";

export type WorkerSessionEvent =
  | Readonly<{
    type: "browser-session:start";
    workerId: WorkerId;
    workflowId: WorkflowId;
    system: BrowserSystemId;
    sessionId: BrowserSessionId;
    login: LoginResult;
    at: string;
  }>
  | Readonly<{
    type: "browser-session:reset";
    workerId: WorkerId;
    workflowId: WorkflowId;
    system: BrowserSystemId;
    sessionId: BrowserSessionId;
    at: string;
  }>
  | Readonly<{
    type: "browser-session:close";
    workerId: WorkerId;
    workflowId: WorkflowId;
    system: BrowserSystemId;
    sessionId: BrowserSessionId;
    reason: BrowserSessionCloseReason;
    at: string;
  }>;

type WorkerSessionEventCore =
  | Readonly<{
    type: "browser-session:start";
    system: BrowserSystemId;
    sessionId: BrowserSessionId;
    login: LoginResult;
  }>
  | Readonly<{
    type: "browser-session:reset";
    system: BrowserSystemId;
    sessionId: BrowserSessionId;
  }>
  | Readonly<{
    type: "browser-session:close";
    system: BrowserSystemId;
    sessionId: BrowserSessionId;
    reason: BrowserSessionCloseReason;
  }>;

export interface WorkerSessionManagerOptions {
  readonly workerId: WorkerId;
  readonly workflowId: WorkflowId;
  readonly singleAcquisitionPerSystemPerClaim?: true;
  readonly stores: TaskStoreRegistry;
  readonly factory: WorkerBrowserSessionFactory;
  readonly defaultBrowserMode?: BrowserPresentationMode;
  readonly clock: Clock;

  readonly scheduler: MonotonicDeadlineScheduler;
  readonly acquireDeadlineMs: number;
  readonly duoCeremony: DuoCeremonyGateFactory;
  readonly onEvent?: (event: WorkerSessionEvent) => void;
  readonly onFailure?: (failure: { system: BrowserSystemId; reason: "abandoned-acquisition-failed" | "abandoned-session-close-failed"; sessionId?: string }) => void;
  readonly onParking?: () => void;
  readonly onActivity?: (activity: "acquiring" | "authenticating" | "closing") => () => void;
  readonly onObservation?: (observation: WorkerBrowserObservation) => void;
  readonly browserScreenshotCapture?: RunBrowserScreenshotCapture;
}
export function browserStoreFor(
  stores: TaskStoreRegistry,
  system: BrowserSystemId,
): Extract<RegisteredTaskStore, { readonly kind: "browser" }> {
  const store = stores.stores.find((candidate) =>
    candidate.kind === "browser" && candidate.namespace === system);
  if (store === undefined || store.kind !== "browser") {
    throw new Error(`browser session request names unregistered system ${system}`);
  }
  return store;
}

export function effectiveResourceBrowserMode(
  resource: WorkerBrowserResource,
  defaultBrowserMode: BrowserPresentationMode,
): BrowserPresentationMode {
  return BrowserPresentationModeSchema.parse(
    resource.browserMode === undefined ? defaultBrowserMode : resource.browserMode,
  );
}

export type PendingAcquisition = Readonly<{ owner: AbortSignal; result: Promise<WorkerBrowserResource> }>;

export interface SystemSession {
  state: WorkerSessionState;
  browser?: Readonly<{ resource: WorkerBrowserResource; openedAt: string; factory: WorkerBrowserSessionFactory; acquireMs: number; duo: DuoCeremonyGateFactory; defaultMode: BrowserPresentationMode }>;
  acquisition?: PendingAcquisition;
  stopLogin?: (reason: "parked" | "worker-stop") => void;
  failure?: Error;
  turn?: Promise<void>;
}

export const browserOf = (state: WorkerSessionState): WorkerSessionBrowser => state.state === "failed" ? state.browser : state;

export function heldResource(session: SystemSession): WorkerBrowserResource | undefined {
  const browser = browserOf(session.state);
  const held = browser.state === "authenticated" || browser.state === "closure-unproved"
    || browser.state === "closing" && browser.owner === "session";
  return held ? session.browser?.resource : undefined;
}

export function closureUnproved(state: WorkerSessionState): boolean {
  const browser = browserOf(state);
  return state.state === "failed" || browser.state === "closure-unproved" || browser.state === "closing" && browser.owner === "session";
}

export function abortError(system: BrowserSystemId): Error {
  return new Error(`${system} driver lease was aborted before acquisition`);
}

export class WorkerSessionClosureUnprovedError extends AggregateError {
  constructor(workerId: string, failures: readonly unknown[] = []) {
    super(failures, `worker ${workerId} failed to close every browser session; closure is unproved`);
    this.name = "WorkerSessionClosureUnprovedError";
  }
}
async function waitForTurn(turn: Promise<void>, signal: AbortSignal, system: BrowserSystemId): Promise<void> {
  if (signal.aborted) throw abortError(system);
  let removeAbort = (): void => undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    const listener = (): void => reject(abortError(system));
    signal.addEventListener("abort", listener, { once: true });
    removeAbort = (): void => signal.removeEventListener("abort", listener);
  });
  try {
    await Promise.race([turn, aborted]);
  } finally {
    removeAbort();
  }
}
export class SessionRegistry {
  readonly workerId: WorkerId;
  executionWorkflowId: WorkflowId;
  stores: TaskStoreRegistry;
  factory: WorkerBrowserSessionFactory;
  readonly clock: Clock;
  readonly scheduler: MonotonicDeadlineScheduler;
  acquireDeadlineMs: number;
  duoCeremony: DuoCeremonyGateFactory;
  readonly onEvent: (event: WorkerSessionEvent) => void;
  defaultBrowserMode: BrowserPresentationMode;
  readonly browserScreenshotCapture: RunBrowserScreenshotCapture | undefined;
  readonly onParking: WorkerSessionManagerOptions["onParking"];
  readonly onActivity: WorkerSessionManagerOptions["onActivity"];
  readonly onObservation: WorkerSessionManagerOptions["onObservation"];
  readonly onFailure: WorkerSessionManagerOptions["onFailure"];
  readonly systems = new Map<BrowserSystemId, SystemSession>();
  controlInFlight = false;
  closingReason: "parked" | "worker-stop" | undefined;
  readonly singleAcquisitionPerSystemPerClaim: boolean;
  claimAcquisitions: Map<BrowserSystemId, { resource: WorkerBrowserResource } | { error: unknown }> | undefined;
  runConfigFingerprint: Fingerprint | undefined;
  runBrowserMode: BrowserPresentationMode | undefined;
  runScreenshotContext: Readonly<{
    runId: string;
    descriptorFingerprint: string;
  }> | undefined;

  constructor(options: WorkerSessionManagerOptions, manager: object) {
    this.workerId = WorkerIdSchema.parse(options.workerId);
    this.executionWorkflowId = WorkflowIdSchema.parse(options.workflowId);
    this.singleAcquisitionPerSystemPerClaim = options.singleAcquisitionPerSystemPerClaim === true;
    this.stores = options.stores;
    this.onObservation = options.onObservation?.bind(manager);
    this.onFailure = options.onFailure?.bind(manager);
    this.onParking = options.onParking?.bind(manager);
    this.onActivity = options.onActivity?.bind(manager);
    this.factory = options.factory;
    this.defaultBrowserMode = BrowserPresentationModeSchema.parse(options.defaultBrowserMode ?? "headless");
    this.browserScreenshotCapture = options.browserScreenshotCapture;
    this.clock = options.clock;
    this.scheduler = options.scheduler;
    this.acquireDeadlineMs = z.number().int().positive().parse(options.acquireDeadlineMs);
    this.duoCeremony = options.duoCeremony;
    this.onEvent = options.onEvent?.bind(manager) ?? (() => undefined);
  }

  session(system: BrowserSystemId): SystemSession {
    let session = this.systems.get(system);
    if (session === undefined) {
      session = { state: { state: "closed" } };
      this.systems.set(system, session);
    }
    return session;
  }

  acquiring(): boolean {
    return [...this.systems.values()].some(session => session.acquisition !== undefined);
  }

  transition(system: BrowserSystemId, event: SessionTransition): WorkerSessionState {
    const session = this.session(system);
    const next = transitionWorkerSession(session.state, event);
    if (!("refused" in next)) return next.state;
    if (next.refused === "custody-lost" && session.failure !== undefined) throw session.failure;
    throw new Error(`${system} browser session refused ${event.type} in ${workerSessionStateKey(session.state)}: ${next.refused}`);
  }

  apply(system: BrowserSystemId, event: SessionTransition): void {
    this.session(system).state = this.transition(system, event);
  }

  observeAndApply(system: BrowserSystemId, resource: WorkerBrowserResource, event: SessionTransition): void {
    const next = this.transition(system, event);
    this.observe(system, resource, next);
    this.session(system).state = next;
  }

  loseCustody(system: BrowserSystemId, event: SessionTransition, failure: Error): void {
    this.apply(system, event);
    this.session(system).failure = failure;
  }

  observe(system: BrowserSystemId, resource: WorkerBrowserResource, state: WorkerSessionState = this.session(system).state): void {
    const opened = this.session(system).browser;
    this.onObservation?.(WorkerBrowserObservationSchema.parse({
      ...(opened?.resource === resource ? { openedAt: opened.openedAt } : {}), workerId: this.workerId, sessionId: resource.sessionId, system: resource.system,
      ...(resource.instance === undefined ? {} : { instance: resource.instance }), configFingerprint: resource.configFingerprint,
      profileRevision: resource.profileRevision,
      signInFingerprint: resource.signInFingerprint,
      browserMode: effectiveResourceBrowserMode(resource, this.defaultBrowserMode),
      ...(resource.profileDirectory === undefined ? {} : { profileDirectory: resource.profileDirectory }),
      acceptDownloads: resource.acceptDownloads, exclusive: resource.exclusive, health: workerSessionHealth(state), observedAt: this.clock.now().toISOString()
    }));
  }

  async withSystemTurn<Result>(
    system: BrowserSystemId,
    signal: AbortSignal,
    operation: () => Promise<Result>,
  ): Promise<Result> {
    const session = this.session(system);
    const previous = session.turn ?? Promise.resolve();
    let releaseTurn = (): void => undefined;
    const current = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    const tail = previous.then(async () => {
      await current;
      if (session.turn === tail) session.turn = undefined;
    });
    session.turn = tail;
    try {
      await waitForTurn(previous, signal, system);
      return await operation();
    } finally {
      releaseTurn();
    }
  }

  async closeSystem(system: BrowserSystemId, reason: BrowserSessionCloseReason): Promise<void> {
    const resource = heldResource(this.session(system));
    if (resource === undefined) return;
    const store = browserStoreFor(this.stores, system);
    this.apply(system, { type: "close", reason });
    await this.closeResource(system, resource, reason, store.session.exclusive === true);
  }

  async closeResource(
    system: BrowserSystemId,
    resource: WorkerBrowserResource,
    reason: BrowserSessionCloseReason,
    exclusive: boolean,
  ): Promise<void> {
    const closed = this.onActivity?.("closing");
    let proved = false;
    try {
      const proof = await resource.close({ reason });
      if (proof.sessionId !== resource.sessionId || proof.system !== resource.system) {
        throw new Error(`${resource.system} close proof does not identify the resource that was closed`);
      }
      if (!closeProofComplete(proof, this.session(system).browser?.factory.sharedBrowserHost === true, exclusive)) {
        throw new Error(`${resource.system} close proof is missing page/context closure`);
      }
      if (resource.exclusive !== exclusive) {
        throw new Error(`${resource.system} close proof has inconsistent session exclusivity`);
      }
      if (exclusive && proof.exclusiveLeaseReleased !== true) {
        throw new Error(`${resource.system} close proof is missing exclusive identity-lease release`);
      }
      this.observeAndApply(system, resource, { type: "close-proved" });
      proved = true;
      const session = this.session(system);
      if (session.browser?.resource === resource) session.browser = undefined;
      this.emit({
        type: "browser-session:close",
        system: resource.system,
        sessionId: resource.sessionId,
        reason,
      });
    } catch (error) {
      if (!proved) {
        this.apply(system, { type: "close-failed" });
        try { this.observe(system, resource); }
        catch (observationError) { throw new AggregateError([error, observationError], "worker browser close and failure observation failed", { cause: observationError }); }
      }
      throw error;
    } finally { closed?.(); }
  }

  emit(event: WorkerSessionEventCore): void {
    const common = {
      workerId: this.workerId,
      workflowId: this.executionWorkflowId,
      system: event.system,
      sessionId: event.sessionId,
      at: IsoInstantSchema.parse(this.clock.now().toISOString()),
    };
    if (event.type === "browser-session:close") {
      this.onEvent({ ...common, type: event.type, reason: event.reason });
      return;
    }
    if (event.type === "browser-session:start") {
      this.onEvent({ ...common, type: event.type, login: event.login });
      return;
    }
    this.onEvent({ ...common, type: event.type });
  }
}
