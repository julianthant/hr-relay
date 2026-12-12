import { BrowserSessionClosureUnprovedError } from "../../../workflow-kit/session.js";
import type { WorkerBrowserResource } from "../../../workflow-kit/session.js";
import { DuoTerminalRefusalError } from "../../systems/browser-shared/login-contract.js";
import { DuoCeremonyReleaseFailedError } from "../gates/duo-ceremony-gate.js";
import type { DuoCeremonyGateHandle } from "../gates/duo-ceremony-gate.js";
import type { BrowserSystemId, Fingerprint } from "../../../rules/identity/ids.js";
import type { BrowserPresentationMode } from "../../../models/run/envelope.js";
import type { SessionNeed } from "../../../models/sessions/session.js";
import { createWorkerLoginScope, retireRetainedGate, WorkerLoginReleaseError } from "./worker-login-scope.js";
import { effectiveResourceBrowserMode, browserOf, heldResource, closureUnproved, abortError, type SessionRegistry } from "./session-registry.js";
import type { PendingAcquisition, SystemSession } from "./session-registry.js";

export interface SessionRequest {
  need: SessionNeed;
  instance: string | undefined;
  configFingerprint: Fingerprint;
  browserMode: BrowserPresentationMode;
  signal: AbortSignal;
}

export type LoginEnvelope = AcquisitionEnvelope & Readonly<{ acquireLogin: ReturnType<typeof createWorkerLoginScope>["acquire"] }>;
type Launch = (request: SessionRequest, gate: DuoCeremonyGateHandle, envelope: LoginEnvelope) => Promise<WorkerBrowserResource>;
interface AcquisitionEnvelope {
  readonly deadlineMonotonicMs: () => number;
  readonly extend: () => void;
  readonly cancel: (reason: Error) => void;
  readonly claimStaleRequestRecovery: () => boolean;
  readonly replacesSessionId?: string;
}

export function sessionAcquisitionTimeoutText(boundMs: number): string {
  if (!Number.isFinite(boundMs) || boundMs <= 0) throw new Error("session acquisition bound must be positive and finite");
  return `Browser-session acquisition (open + login) exceeded its ${boundMs}ms timeouts.sessionAcquireMs bound. `
    + "Check timeouts.duoApprovalSeconds against the acquisition bound; never lengthen taskMs to hide a dead session.";
}
export class SessionAcquisitionTimeoutError extends Error {
  readonly code = "browser-session-acquisition-timeout";
  readonly phase = "acquisition";
  constructor(readonly system: BrowserSystemId, readonly boundMs: number) {
    super(sessionAcquisitionTimeoutText(boundMs));
    this.name = "SessionAcquisitionTimeoutError";
  }
}

export function observeAbandonedAcquisition(error: unknown): void {
  void error;
}

export async function waitForAcquisition<Result>(
  acquisition: Promise<Result>,
  signal: AbortSignal,
  system: BrowserSystemId,
): Promise<Result> {
  acquisition.catch(observeAbandonedAcquisition);
  if (signal.aborted) {
    throw signal.reason instanceof Error ? signal.reason : abortError(system);
  }
  let removeAbort = (): void => undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    const listener = (): void => {
      reject(signal.reason instanceof Error ? signal.reason : abortError(system));
    };
    signal.addEventListener("abort", listener, { once: true });
    removeAbort = (): void => signal.removeEventListener("abort", listener);
  });
  try {
    return await Promise.race([acquisition, aborted]);
  } finally {
    removeAbort();
  }
}

export class SessionAcquisition {
  constructor(readonly registry: SessionRegistry, readonly launch: Launch, readonly replace: (system: BrowserSystemId) => Promise<void>) { }

  async acquire(request: SessionRequest, replacesSessionId?: string): Promise<WorkerBrowserResource> {
    const { need, signal } = request;
    const session = this.registry.session(need.system);
    const acquisition = new AbortController();
    const forwardAbort = () => acquisition.abort(signal.reason instanceof Error ? signal.reason : abortError(need.system));
    if (signal.aborted) forwardAbort();
    signal.addEventListener("abort", forwardAbort, { once: true });
    let deadlineMonotonicMs = this.registry.clock.monotonicMs() + this.registry.acquireDeadlineMs;
    const arm = () => this.registry.scheduler.schedule(deadlineMonotonicMs,
      () => acquisition.abort(new SessionAcquisitionTimeoutError(need.system, this.registry.acquireDeadlineMs)));
    let handle = arm();
    let staleRequestRecovered = false;
    try {
      const pending = session.acquisition;
      if (pending !== undefined && session.failure === undefined && !closureUnproved(session.state)) {
        if (!pending.owner.aborted) throw new Error(`${need.system} browser acquisition still has an active owner`);
        await this.#closeAbandonedAcquisition(need.system, pending, acquisition.signal);
      }
      acquisition.signal.throwIfAborted();
      const started = this.#getOrStart({ ...request, signal: acquisition.signal }, {
        deadlineMonotonicMs: () => deadlineMonotonicMs,
        extend: () => {
          handle.cancel();
          deadlineMonotonicMs = this.registry.clock.monotonicMs() + this.registry.acquireDeadlineMs;
          handle = arm();
        },
        cancel: (reason) => acquisition.abort(reason),
        claimStaleRequestRecovery: () => {
          if (staleRequestRecovered) return false;
          staleRequestRecovered = true;
          return true;
        },
        ...(replacesSessionId === undefined ? {} : { replacesSessionId }),
      });
      const resource = await waitForAcquisition(started, acquisition.signal, need.system);
      acquisition.signal.throwIfAborted();
      return resource;
    } finally {
      handle.cancel();
      signal.removeEventListener("abort", forwardAbort);
      const pending = session.acquisition;
      if (pending?.owner === acquisition.signal) {
        if (acquisition.signal.aborted) this.#abandonAcquisition(need.system, pending);
        else session.acquisition = undefined;
      }
    }
  }

  #abandonAcquisition(system: BrowserSystemId, pending: PendingAcquisition): void {
    const session = this.registry.session(system);
    void pending.result.catch(observeAbandonedAcquisition).then(async () => {
      await session.turn;
      if (session.acquisition !== pending) return;
      const signal = new AbortController().signal;
      await this.registry.withSystemTurn(system, signal, () => this.#closeAbandonedAcquisition(system, pending, signal));
    });
  }

  async #closeAbandonedAcquisition(system: BrowserSystemId, pending: PendingAcquisition, signal: AbortSignal): Promise<void> {
    const session = this.registry.session(system);
    if (session.acquisition !== pending) return;

    const resource = await waitForAcquisition(pending.result, signal, system).catch(error => {
      if (signal.aborted) throw error;
      return session.state.state === "authenticated" ? heldResource(session) : undefined;
    });
    try {
      if (resource === undefined || heldResource(session) !== resource) return;
      await this.registry.closeSystem(system, "poisoned").catch(error => {
        observeAbandonedAcquisition(error);
        this.registry.onFailure?.({ system, reason: "abandoned-session-close-failed", sessionId: resource.sessionId });
      });
    } finally {
      session.acquisition = undefined;
    }
  }

  async #getOrStart(request: SessionRequest, envelope: AcquisitionEnvelope): Promise<WorkerBrowserResource> {
    const { need, instance, configFingerprint, browserMode, signal } = request;
    const session = this.registry.session(need.system);
    if (session.failure !== undefined) throw session.failure;
    if (closureUnproved(session.state)) {
      throw new Error(`${need.system} browser session has an unresolved failed-close proof`);
    }
    const existing = heldResource(session);
    if (existing !== undefined) {
      if (existing.instance !== instance
        || existing.configFingerprint !== configFingerprint
        || effectiveResourceBrowserMode(existing, this.registry.defaultBrowserMode) !== browserMode) {
        await this.replace(need.system);
      } else {
        if (need.acceptDownloads === true && !existing.acceptDownloads) {
          throw new Error(`${need.system} reused session was not opened with download acceptance`);
        }
        if (existing.exclusive !== (need.exclusive === true)) {
          throw new Error(`${need.system} reused session exclusivity disagrees with the task need`);
        }
        return existing;
      }
    }
    signal.throwIfAborted();
    this.registry.apply(need.system, { type: "launch" });
    const started = this.#openAndLogin(request, envelope);
    session.acquisition = { owner: signal, result: started };
    try {
      return await started;
    } catch (error) {
      this.#launchFailed(request, session, error);
      throw error;
    }
  }

  #launchFailed({ need, signal }: SessionRequest, session: SystemSession, error: unknown): void {
    const browser = browserOf(session.state);
    if (browser.state === "starting" && browser.phase === "launching") this.registry.apply(need.system, { type: "launch-failed" });
    if (error instanceof DuoCeremonyReleaseFailedError) this.registry.loseCustody(need.system, { type: "ceremony-release-failed" }, error);
    else if (error instanceof WorkerLoginReleaseError) session.failure = error;
    else if (error instanceof BrowserSessionClosureUnprovedError && heldResource(session) === undefined) {
      this.registry.loseCustody(need.system, { type: "launch-uncertain" }, error);
    }
    if (signal.aborted) {
      this.registry.onFailure?.({ system: need.system, reason: "abandoned-acquisition-failed" });
    }
  }

  async #openAndLogin(request: SessionRequest, envelope: AcquisitionEnvelope): Promise<WorkerBrowserResource> {
    const { need, signal } = request;
    const login = createWorkerLoginScope(signal), loginEnvelope = { ...envelope, acquireLogin: login.acquire };
    const gateInput = {
      workerId: this.registry.workerId, system: need.system, signal,
      envelopeDeadlineMonotonicMs: envelope.deadlineMonotonicMs, cancelCeremony: envelope.cancel
    };
    const firstGate = this.registry.duoCeremony.openGate(gateInput);
    const initial = await this.launch(request, firstGate, loginEnvelope)
      .then(value => ({ state: "returned", value } as const), (error: unknown) => ({ state: "threw", error } as const));
    if (initial.state === "returned") return await login.settle(firstGate, initial);

    const { error } = initial;
    let gate: DuoCeremonyGateHandle | undefined = firstGate;
    let settled: Readonly<{ state: "returned"; value: WorkerBrowserResource }> | Readonly<{ state: "threw"; error: unknown }>;
    try {
      if (this.registry.controlInFlight || !(error instanceof DuoTerminalRefusalError) || !firstGate.retainedForRecovery()) throw error;
      this.registry.apply(need.system, { type: "launch" });
      const { profileDirectory } = await discardRefusedProfile(this.registry, request, error);
      firstGate.dispose(error);
      gate = undefined;
      await login.yield(error);
      const retryGate = this.registry.duoCeremony.openGate(gateInput);
      gate = retryGate;
      const retried = await this.launch(request, retryGate, loginEnvelope)
        .then(value => ({ state: "returned", value } as const), (retryError: unknown) => ({ state: "threw", error: retryError } as const));
      if (retried.state === "threw") {
        const failure = retried.error instanceof DuoTerminalRefusalError ? new Error(
          `${need.system}: Duo refused the WebAuthn assertion AGAIN on a freshly created profile at `
          + `${profileDirectory}; the directory is not deleted a third time. The credential's counter needs a human `
          + "(ref execution-and-sessions §10.5; §4.2 names the cause)", { cause: retried.error }) : retried.error;
        gate = retireRetainedGate(retryGate, failure);
        throw failure;
      }
      settled = retried;
    } catch (error) {
      settled = { state: "threw", error };
    }
    return await login.settle(gate, settled);
  }
}

function discardRefusedProfile(registry: SessionRegistry, { need, instance, configFingerprint, browserMode }: SessionRequest, error: DuoTerminalRefusalError) {
  const discardProfile = registry.factory.discardProfile;
  if (discardProfile === undefined) {
    throw new Error(
      `${need.system}: Duo refused the WebAuthn assertion and this session factory cannot discard the burned `
      + "browser profile (no discardProfile), so the fresh-profile-once recovery (ref execution-and-sessions §10.5) "
      + "is unavailable; the ceremony lease is released and this login fails",
      { cause: error },
    );
  }
  return discardProfile.call(registry.factory, {
    workerId: registry.workerId, system: need.system,
    ...(instance === undefined ? {} : { instance }), configFingerprint, browserMode
  });
}
