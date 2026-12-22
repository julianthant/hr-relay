import { deliverSettlementDiagnostic, flushSettlementDiagnostics } from "./settlement-diagnostics.js";
import { authenticateDelegationRetryPause, delegationAccountingExecution } from "../../storage/sqlite/delegation-retry-authority.js";
import { RunContinuationRefusedError } from "../../storage/sqlite/run-continuation.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { pendingInterruptOf } from "../../../rules/runs/run-interrupt.js";
import { SAVED_BUILD_CHANGED_MESSAGE } from "../../../rules/write-safety/parked-resolution.js";
import { FailureRecordSchema } from "../../../models/trust/failure.js";
import type { DiagnosticBundle } from "../../../models/trust/diagnostic.js";
import { serializeErrorCauses } from "../../../models/failures/error-origins.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import { deriveWriteAuthorityReason, isFailedReadBack } from "../../../rules/write-safety/write-authority-reason.js";
import { requestedParkedWriteRecheck } from "./run-execution-write.js";
import { buildEntryValidationFailureRecord, deriveFailureFingerprint } from "./run-failure.js";
import { buildTerminalAuthorization } from "../../runs/lifecycle/terminal-authorization.js";
import { lifecycleCommandId, requireLifecycleApplied } from "../../runs/lifecycle/run-record-service.js";
import type { ClaimedRunInput, RunExecutionContext, RunExecutorDependencies, TaskRuntimeNode } from "./run-execution-contract.js";
import { RunExecutionOutcomeSchema, RunTerminalAdmissionLostError, type RunExecutionOutcome } from "./run-execution-outcome.js";
import { prepareRunPlan } from "./run-execution-plan.js";
import { walkRunPlan } from "./run-execution-walk.js";
import { executionBase, confirmedOwnerLoss, type ExecutionBase } from "./run-claim-control.js";
import { executionState } from "./run-execution-state.js";
import { handleInterruption } from "./run-interruption.js";

function boundInputIdentity(value: unknown): string {
  return canonicalJsonStringify(JSON.parse(JSON.stringify(value)));
}

function labelOf(node: TaskRuntimeNode): string {
  return node.label ?? node.uses.title;
}

type Failure = Parameters<RunExecutionContext["terminalizeAsFailure"]>[0];
function settleFailure(base: ExecutionBase, bound: Failure, bundle: { prepared?: DiagnosticBundle; capture: RunExecutorDependencies["diagnostics"] }) {
  const { deps, initial, claim, descriptor, runId, instant, getRun, requireOriginalClaim, checkCancellation, finishTaskStep } = base;
  const { prepared, capture } = bundle;
  const settle = (repositories?: AuthorityRepositories): "held" | "settled" => {
    const current = getRun();
    requireOriginalClaim(current);
    checkCancellation(current);
    if (repositories !== undefined && pendingInterruptOf(current) === "pause-requested"
      && authenticateDelegationRetryPause(repositories, descriptor, current, initial.version)) {
      finishTaskStep("cancelled");
      requireLifecycleApplied(deps.lifecycle.acknowledgePause({
        commandId: lifecycleCommandId("executor-pause", { runId, generation: claim.claimGeneration, commandId: current.pause?.commandId }),
        runId, claim,
      }));
      return "held";
    }
    finishTaskStep("failed", "before-run-end");
    const authorization = buildTerminalAuthorization({
      run: current,
      authorizedAt: instant(),
      consequence: { kind: "failed", failure: bound },
    });
    const outcome = deps.lifecycle.terminalize({ kind: "failure",
      commandId: lifecycleCommandId("failure", { runId, failureId: bound.failureId }),
      terminal: { failure: bound, authorization },
    }, descriptor);
    if (outcome.state === "refused" && outcome.refusal.reason === "lost")
      throw new RunTerminalAdmissionLostError(outcome, authorization.expectedVersion);
    requireLifecycleApplied(outcome);
    if (prepared !== undefined && capture !== undefined) capture.persist(prepared);
    return "settled";
  };
  if (prepared !== undefined && deps.authority.withAuthorityTransaction === undefined) {
    throw new Error(`run ${runId} has a diagnostic capture port but no authority transaction to settle its bundle with the failure`);
  }
  const settled = deps.authority.withAuthorityTransaction === undefined ? settle() : deps.authority.withAuthorityTransaction(settle);
  return settled;
}

async function prepareDiagnostic(base: ExecutionBase, failure: Failure) {
  const { deps, descriptor, envelope } = base;
  const capture = deps.diagnostics;
  let prepared: DiagnosticBundle | undefined;
  let captureFailure: { cause: unknown } | undefined;
  if (capture !== undefined) {
    try {
      prepared = await capture.captureForFailure({
        failure,
        configFingerprint: envelope.configFingerprint,
        descriptorFingerprint: descriptor.contractFingerprint,
      });
    } catch (cause) {
      if (confirmedOwnerLoss(cause)) throw cause;
      captureFailure = { cause };
    }
  }
  return { prepared, capture, captureFailure };
}

async function terminalize(base: ExecutionBase, failure: Failure) {
  const { deps, envelope, runId } = base;
  const { prepared, capture, captureFailure } = await prepareDiagnostic(base, failure);
  let disposed = false;
  let claimLost = false;
  try {
    const bound = prepared === undefined ? failure
      : FailureRecordSchema.parse({ ...failure, diagnosticBundleId: prepared.bundleId });
    const settled = settleFailure(base, bound, { prepared, capture });
    await flushSettlementDiagnostics(deps.flushDiagnostics, deps.log);
    if (settled === "held") {
      disposed = true;
      if (prepared !== undefined && capture !== undefined) capture.discard(prepared);
      return RunExecutionOutcomeSchema.parse({ state: "abandoned", runId, reason: "paused" });
    }
    disposed = true;
    deliverSettlementDiagnostic(() => deps.debugEvents?.emit({ category: "worker", phase: "failed", area: "run-execution", reason: "run-failed",
      code: bound.code, correlationId: bound.failureId }, { kind: "run", runId }, envelope.workflow), deps.log);
    return RunExecutionOutcomeSchema.parse({ state: "failed", runId, failureId: bound.failureId });
  } catch (error) {
    claimLost = confirmedOwnerLoss(error);
    if (disposed || prepared === undefined || capture === undefined) throw error;
    try { capture.discard(prepared); } catch (cleanup) {
      if (claimLost) throw error;
      throw new AggregateError([error, cleanup], "diagnostic-failure-settlement-disposal-failed", { cause: cleanup });
    }
    throw error;
  } finally {
    if (captureFailure !== undefined && !claimLost) {
      const { cause } = captureFailure;
      deliverSettlementDiagnostic(() => deps.log.warn("Failure diagnostic capture failed.", {
        failureId: failure.failureId,
        code: serializeErrorCauses(cause)[0]?.code ?? "INTERNAL_FAILURE",
      }), deps.log);
    }
  }
}

function prerequisiteHold(base: ExecutionBase) {
  const { deps, runId, initial, nodes, envelope, getRun, requireOriginalClaim, checkCancellation, workerTransition, instant, finishTaskStep } = base;
  const node = nodes.find(candidate => candidate.id === envelope.startAt);
  if (node?.kind !== "transaction") return;
  const request = deps.authority.withAuthorityTransaction?.(repositories => requestedParkedWriteRecheck(repositories, initial, node));
  if (request === undefined) return;
  const { intent, command } = request;
  return (failure?: Failure, cancelled = false) => {
    if (command.type !== "recheck-write" && !cancelled) return;
    const outcome = deps.authority.withAuthorityTransaction?.(repositories => {
      const run = getRun();
      requireOriginalClaim(run);
      if (!cancelled) checkCancellation(run);
      const stored = repositories.writeIntents.get(intent.writeIntentId);
      if (stored?.status === "committed" || stored?.status === "retryable") return;
      const current = requestedParkedWriteRecheck(repositories, run, node);
      if (current === undefined || canonicalJsonStringify(current) !== canonicalJsonStringify(request)) throw new Error("recheck-hold-owner-changed");
      const now = instant();
      const savedBuildChanged = command.type === "recheck-write" && command.payload.operatorConfirmedSaved === true && failure?.code === "WRITE_BUILD_CHANGED";
      const message = cancelled ? "The run stopped before checking the save. Answer again to check it."
        : savedBuildChanged ? SAVED_BUILD_CHANGED_MESSAGE : "The original evidence could not be verified. Check it before requesting another receipt lookup.";
      const { writeIntentId, generation } = intent;
      if (cancelled) finishTaskStep("cancelled");
      repositories.writeIntents.parkRecheck({ writeIntentId, generation, expectedVersion: intent.version, commandId: request.command.commandId,
        code: "unknown", message, now, authorityReason: deriveWriteAuthorityReason("recovery-probe-unknown", "authority-row", "recheck-prerequisite-unproved") });
      requireLifecycleApplied(workerTransition(run, { state: "parked-write", writeIntentId, intentGeneration: generation,
        parkedAt: now, code: "unknown", message }));
      return RunExecutionOutcomeSchema.parse({ state: "parked-write", runId, writeIntentId, intentGeneration: generation, code: "unknown" });
    });
    if (outcome !== undefined) return flushSettlementDiagnostics(deps.flushDiagnostics, deps.log).then(() => outcome);
  };
}

function readBackFailure(context: RunExecutionContext) {
  const { deps, initial, envelope, runId, nodes, instant, transitionTo, runningLifecycle, terminalizeAsFailure } = context;
  const startNode = nodes.find(node => node.id === envelope.startAt);
  const requested = startNode?.kind === "transaction"
    ? deps.authority.withAuthorityTransaction?.(repositories => requestedParkedWriteRecheck(repositories, initial, startNode))
    : undefined;
  if (requested?.command.type === "fail-read-back") {
    const { outcome } = requested.attempt;
    if (outcome.state !== "parked" || !isFailedReadBack(outcome.authorityReason.code)) {
      throw new RunContinuationRefusedError("read-back-failure-reason-unproved");
    }
    if (startNode?.kind !== "transaction") throw new RunContinuationRefusedError("read-back-failure-node-unproved");
    return (async () => {
      await transitionTo(runningLifecycle(startNode.id));
      const code = "RUN_READ_BACK_FAILED";
      const summary = ERROR_CATALOG[code].text;
      return terminalizeAsFailure(FailureRecordSchema.parse({
        diagnosticSafetyVersion: 1, failureId: lifecycleCommandId("read-back-failure", requested.command.commandId),
        fingerprint: deriveFailureFingerprint({ workflowId: envelope.workflow, nodeId: startNode.id, taskId: startNode.commit.uses.id, code }), runId,
        nodeId: startNode.id, taskId: startNode.commit.uses.id,
        traceId: envelope.traceId, attempt: envelope.attempt, workflowId: envelope.workflow,
        code, summary, transient: false, writeState: "unknown", action: { operation: "commit" },
        causeChain: [{ code, summary, role: "primary", transient: false }],
        remediation: [{ kind: "operator-action", message: summary }],
        writeAuthorityReason: outcome.authorityReason, occurredAt: instant(),
      }));
    })();
  }
}

async function interpret(context: RunExecutionContext, base: ExecutionBase) {
  const { deps, claim, descriptor, instant, getRun, pauseAtBoundary, transitionTo, runningLifecycle, terminalizeAsFailure } = context;
  const { claimedAt, checkPause } = base;
  await transitionTo({ state: "validating", workerId: claim.workerId, claimedAt, heartbeatAt: instant() });

  pauseAtBoundary();
  const failed = readBackFailure(context);
  if (failed !== undefined) return failed;
  const accounting = deps.authority.withAuthorityTransaction?.(repositories => {
    const current = getRun();
    checkPause(current);
    return delegationAccountingExecution(repositories, descriptor, current);
  });
  const problems: string[] = [];
  const state = executionState(context, accounting, problems);
  const preparedPlan = prepareRunPlan(context, state, problems);
  if (problems.length > 0) {
    const failure = buildEntryValidationFailureRecord({
      run: getRun(),
      failureId: deps.ids.uuid(),
      problems,
      occurredAt: instant(),
    });
    return await terminalizeAsFailure(failure);
  }

  await transitionTo(runningLifecycle());

  for (const record of preparedPlan.patchedInserts) {
    deps.authority.authority.runCheckpoints.insert(record);
  }
  return walkRunPlan(context, state, preparedPlan);
}

export async function executeClaimedRun(
  deps: RunExecutorDependencies,
  input: ClaimedRunInput,
): Promise<RunExecutionOutcome> {
  const base = executionBase(deps, input);
  const { getRun, instant } = base;
  const hold = prerequisiteHold(base);
  const terminalizeAsFailure: RunExecutionContext["terminalizeAsFailure"] = failure => hold?.(failure) ?? terminalize(base, failure);
  const context: RunExecutionContext = { ...base, terminalizeAsFailure, boundInputIdentity, labelOf };
  try {
    return await interpret(context, base);
  } catch (error) {
    const interrupted = await handleInterruption(base, error, () => hold?.(undefined, true));
    if (interrupted.state === "handled") return interrupted.outcome;
    const failure = interrupted.failure;
    if (!(failure instanceof RunContinuationRefusedError)) {
      const restored = hold?.();
      if (restored !== undefined) return restored;
      throw failure;
    }
    try {
      return await terminalizeAsFailure(buildEntryValidationFailureRecord({
        run: getRun(), failureId: deps.ids.uuid(), code: failure.code, problems: [failure.message], occurredAt: instant(),
      }));
    } catch (terminalFailure) {
      const terminal = await handleInterruption(base, terminalFailure, () => hold?.(undefined, true));
      if (terminal.state === "handled") return terminal.outcome;
      throw terminal.failure;
    }
  }
}
