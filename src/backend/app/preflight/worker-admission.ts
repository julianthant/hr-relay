import type { WorkerBrowserSessionFactory } from "../../../workflow-kit/session.js";
import type { RunMutationOutcome } from "../../runs/lifecycle/run-record-service.js";
import type { RunRecord } from "../../../models/run/record.js";
import { PreflightAdmissionRefusal, PreflightObservationChangedError, type PreflightAdmissionScope } from "../../../rules/preflight/preflight-admission.js";
import { preflightRunnerTimeout } from "../../../models/preflight/preflight.js";
import type { WorkerPreflightRefusal } from "../../../models/preflight/preflight-contract.js";
import type { RuntimePreflight } from "./runtime-admission.js";
import { randomUUID } from "node:crypto";
import type { DebugEventEmitter } from "../../logs/debug-events.js";
import { serializeErrorCauses } from "../../../models/failures/error-origins.js";

export function workerPreflightRefusal(error: unknown, runId?: RunRecord["envelope"]["runId"]): WorkerPreflightRefusal | undefined {
  const timeout = preflightRunnerTimeout(error);
  if (timeout !== undefined) {
    return { state: "preflight-refused", code: "PREFLIGHT_TIMEOUT", summary: timeout.check, ...(runId === undefined ? {} : { runId }) };
  }
  if (!(error instanceof PreflightAdmissionRefusal)) return undefined;
  const { reason, observationSummary: summary } = error;
  const blocked = reason === "blocked" || reason === "unavailable" || reason === "scope-mismatch";
  const code = blocked ? "PREFLIGHT_BLOCKED"
    : error instanceof PreflightObservationChangedError || reason === "stale" ? "PREFLIGHT_OBSERVATION_CHANGED" : undefined;
  if (code === undefined) return undefined;
  return { state: "preflight-refused", code, ...(blocked ? { reason } : {}),
    ...(runId === undefined ? {} : { runId }), ...(summary === undefined || summary === "" ? {} : { summary }) };
}

type FaultScope = Parameters<DebugEventEmitter["emit"]>[1];
export function blockedClaimCause(debugEvents: DebugEventEmitter, scope: FaultScope) {
  return (error: unknown, refusal: WorkerPreflightRefusal): void => {
    if (refusal.code !== "PREFLIGHT_BLOCKED" || refusal.reason !== "unavailable") return;
    const causes = serializeErrorCauses(error).slice(1).map(cause => cause.code);
    const code = causes.find(cause => cause !== "INTERNAL_FAILURE") ?? causes[0] ?? "INTERNAL_FAILURE";
    debugEvents.emit({ category: "worker", phase: "failed", correlationId: randomUUID(), area: "worker-runtime", code, reason: "operation-refused" }, scope);
  };
}

class PreparationRequired extends Error {
  constructor(readonly scope: PreflightAdmissionScope, readonly run: RunRecord) { super("Selected run needs preflight preparation."); }
}
const CLAIM_ATTEMPTS = 4;
type ClaimInput = Readonly<{
  preflight: RuntimePreflight; signal: AbortSignal;
  prepareRun(run: RunRecord, signal: AbortSignal): Promise<void>;
  claim(admit: (run: RunRecord) => void): RunMutationOutcome;
  beforeConfirmedWrite?(): Promise<void>;
  candidateCurrent(run: RunRecord): boolean;
  onObservationChanged?(attempt: number): void;
  onPreparationRefused?(error: unknown, refusal: WorkerPreflightRefusal): void;
}>;
type Prepared = Readonly<{ runId: string; version: number }>;

function assertPrepared(input: ClaimInput, run: RunRecord, prepared: Prepared | undefined) {
  if (run.pause !== undefined) throw new PreflightAdmissionRefusal("stale", "Paused work cannot prepare or acquire a claim.");
  const scope = input.preflight.workerScope(run.envelope, run.input.parsed.value);
  try { input.preflight.admission.assertReady(scope); }
  catch (error) {
    if (error instanceof PreflightAdmissionRefusal && (error.reason === "unavailable" || error.reason === "stale")) throw new PreparationRequired(scope, run);
    throw error;
  }
  if (prepared?.runId !== run.envelope.runId || prepared.version !== run.version) throw new PreparationRequired(scope, run);
}

async function prepareCandidate(input: ClaimInput, error: PreparationRequired, prepared: Prepared | undefined, attempt: number):
  Promise<{ refusal?: WorkerPreflightRefusal; retry?: "lost-race" | "refused"; prepared?: Prepared }> {
  try {
    await input.preflight.admission.prepare(error.scope, input.signal);
    input.preflight.admission.assertReady(error.scope);
    if (prepared?.runId !== error.run.envelope.runId || prepared.version !== error.run.version) {
      await input.prepareRun(error.run, input.signal);
      prepared = { runId: error.run.envelope.runId, version: error.run.version };
    }
    return { prepared };
  } catch (preparationError) {
    const refusal = workerPreflightRefusal(preparationError, error.run.envelope.runId);
    if (!input.candidateCurrent(error.run)) {
      input.onObservationChanged?.(attempt + 1);
      return { retry: "lost-race" };
    }
    if (refusal === undefined) throw preparationError;
    input.onPreparationRefused?.(preparationError, refusal);
    if (refusal.code === "PREFLIGHT_BLOCKED" || refusal.code === "PREFLIGHT_TIMEOUT" || attempt === CLAIM_ATTEMPTS - 1) return { refusal };
    input.onObservationChanged?.(attempt + 1);
  }
  return { retry: "refused" };
}

function claimRefusal(error: unknown, selected: RunRecord | undefined) {
  const refusal = workerPreflightRefusal(error, selected?.envelope.runId);
  if (refusal !== undefined) return refusal;
  throw error;
}

export async function claimWithPreflight(input: ClaimInput): Promise<RunMutationOutcome | WorkerPreflightRefusal> {
  let prepared: Prepared | undefined;
  let lastPreparation: "lost-race" | "refused" | undefined;
  for (let attempt = 0; attempt <= CLAIM_ATTEMPTS; attempt += 1) {
    if (input.signal.aborted) throw input.signal.reason;
    if (input.beforeConfirmedWrite !== undefined) {
      await input.beforeConfirmedWrite();
      if (input.signal.aborted) throw input.signal.reason;
    }
    let selected: RunRecord | undefined;
    try {
      return input.claim(run => {
        selected = run;
        assertPrepared(input, run, prepared);
      });
    } catch (error) {
      if (!(error instanceof PreparationRequired)) {
        return claimRefusal(error, selected);
      }
      if (attempt === CLAIM_ATTEMPTS) return lastPreparation === "lost-race" ? { state: "refused", refusal: { reason: "none-eligible" } } : { state: "preflight-refused", code: "PREFLIGHT_OBSERVATION_CHANGED", runId: error.run.envelope.runId };
      const result = await prepareCandidate(input, error, prepared, attempt);
      if (result.refusal !== undefined) return result.refusal;
      if (result.retry !== undefined) lastPreparation = result.retry;
      else prepared = result.prepared;
    }
  }
  return { state: "preflight-refused", code: "PREFLIGHT_OBSERVATION_CHANGED" };
}

export function preflightSessionFactory(factory: WorkerBrowserSessionFactory, preflight: RuntimePreflight, scope: PreflightAdmissionScope): WorkerBrowserSessionFactory {
  return Object.freeze({
    async open(request: Parameters<WorkerBrowserSessionFactory["open"]>[0]) {
      if (request.configFingerprint !== scope.configFingerprint
        || !scope.requestedCapabilities.includes(`system.${request.system}.${request.instance ?? "prod"}` as PreflightAdmissionScope["requestedCapabilities"][number])) {
        throw new PreflightAdmissionRefusal("scope-mismatch", "Browser request differs from its admitted preflight scope.");
      }
      await preflight.prepareSession(scope, request.system, request.signal);
      return factory.open(request);
    },
    async probeProfile(request: Parameters<WorkerBrowserSessionFactory["probeProfile"]>[0]) {
      if (!scope.requestedCapabilities.includes(`system.${request.system}.${request.instance ?? "prod"}` as PreflightAdmissionScope["requestedCapabilities"][number])) throw new PreflightAdmissionRefusal("scope-mismatch", "Browser probe differs from its admitted preflight scope.");
      await preflight.prepareSession(scope, request.system, request.signal);
      return factory.probeProfile(request);
    },
    ...(factory.discardProfile === undefined ? {} : { discardProfile: factory.discardProfile.bind(factory) }),
    ...(factory.sharedBrowserHost === undefined ? {} : { sharedBrowserHost: factory.sharedBrowserHost }),
  });
}
