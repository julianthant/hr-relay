import { executeRecoveryFindings, executeRecoveryProbe, RecoveryActivityError } from "./recovery-activity.js";
import { UcpathReadTransactionFindings } from "../../../models/systems/ucpath/read-transaction-findings.js";
import { UcpathTerminationTargetSchema } from "../../../models/ui/ucpath-smart-hr-termination.js";
import { RunRecordSchema, type RunRecord } from "../../../models/run/record.js";
import { WorkerSessionClosureUnprovedError } from "../workers/worker-sessions.js";
import { BrowserSessionClosureUnprovedError } from "../../../workflow-kit/session.js";
import { DuoCeremonyReleaseFailedError } from "../gates/duo-ceremony-gate.js";
import { ParkedWriteCheckResultSchema, type ParkedWriteCheckTarget, type ParkedWriteCheckResult } from "../../../rules/commands/commands.js";
import { WorkerControlRefusal } from "../../../models/run/worker-control.js";
import type { ParkedWriteCheckAcknowledgement } from "../../../rules/commands/commands.js";
import { sha256Hex } from "../../../rules/validation/sha256.js";
import { manualUpload, confirmsSavedWrite, isRunningParkedCheck, savedAnswerFenceRefusal } from "../../../rules/write-safety/parked-resolution.js";
import type { AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import { canonicalJsonStringify, JsonValueSchema } from "../../../rules/validation/canonical-json.js";
import type { IdFactory } from "../../../rules/identity/identifiers.js";
import { NodeIdSchema, PositiveIntSchema } from "../../../rules/identity/ids.js";
import { deriveSchemaHash } from "../../../models/validation/schema-bound-value.js";
import { WriteIntentRecordSchema } from "../../../rules/write-safety/write-safety.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { taskImplFingerprint } from "../../../workflow-kit/fingerprints.js";
import { rejectCommandRequest } from "../../runs/commands/command-refusal.js";
import { MARK_READ_BACK_FAILED, savedRecordSystem } from "../../runs/decisions/decision-catalog.js";
import { lifecycleCommandId, type RunContinuationPort } from "../../runs/lifecycle/run-record-service.js";
import type { WriteResolutionContext, WriteResolutionExecutor } from "../../runs/commands/write-resolution-command.js";
import type { WorkflowDescriptorResolver } from "../../runs/commands/run-command-context.js";
import type { TransactionSessionHost, WriteSequencerHooks } from "./write-sequencer.js";
import type { ProbeReadDeps } from "./idempotency-probe.js";
import type { RunConfigFingerprintBinding } from "../workers/worker-sessions.js";

import {
  requireParkedWriteCheckTarget,
  evaluateWriteResolutionBinding,
  type TransactionRuntimeNode,
  type WriteBindingCheck,
  type WriteBindingRepositories,
  type WriteResolutionArm,
  type WriteResolutionBinding,
} from "./write-resolution-binding.js";

export { requireParkedWriteCheckTarget };

type ParkedCheckInput = Readonly<{
  repositories: AuthorityRepositories; descriptor: AnyWorkflowDescriptor | undefined; target: ParkedWriteCheckTarget;
  commandId: string; requestedBy: string; signal: AbortSignal;
  probe: Omit<ProbeReadDeps, "sessions" | "retainCallback">;
  sessions: Pick<TransactionSessionHost, "withDriver" | "closeAll"> & RunConfigFingerprintBinding;
  configureRun: (run: RunRecord) => Readonly<{ taskDeadlineMs: number }>;
}>;

function supportsProbe(taskId: string, probeId: string) {
  return (taskId === "ucpath/create-termination" && probeId === "ucpath/match-existing-termination")
    || (taskId === "ucpath/delete-pending-terminations" && probeId === "ucpath/match-pending-terminations")
    || (taskId === "kuali/save-separation-finalization" && probeId === "kuali/match-separation-finalization");
}

function planCheck(input: ParkedCheckInput) {
  const { run, intent, node, commitInput } = requireParkedWriteCheckTarget(input.repositories, input.target, input.descriptor);
  const probeId = node.commit.uses.writeSafety.idempotency.probe.taskId;
  const supported = supportsProbe(intent.taskId, probeId);
  const findingsTarget = intent.taskId === "ucpath/create-termination" ? UcpathTerminationTargetSchema.parse(commitInput) : undefined;
  const readTaskId = findingsTarget === undefined ? probeId : UcpathReadTransactionFindings.id;
  const readInput = findingsTarget === undefined ? commitInput : { emplId: findingsTarget.emplId, expectedName: findingsTarget.expectedName };
  const task = input.probe.stores.stores.flatMap(store => Object.values(store.tasks)).find(value => value.contract.id === readTaskId);
  const instance = run.envelope.resolvedInstance[intent.system];
  const eligible = supported && intent.bindingProof.kind === "subject-match" && instance !== undefined
    && task?.contract.effect === "read" && task.impl.sessions.length === 1 && task.impl.sessions[0]?.access === "read"
    && task.impl.sessions[0].system === intent.system && task.contract.input.safeParse(readInput).success;
  return { run, intent, node, commitInput, probeId, task: eligible ? task : undefined };
}

export async function checkParkedWrite(input: ParkedCheckInput): Promise<ParkedWriteCheckAcknowledgement> {
  input.signal.throwIfAborted();
  if (input.requestedBy !== "local-operator") throw new WorkerControlRefusal("PARKED_CHECK_UNAVAILABLE");
  const { run, intent, node, commitInput, probeId, task } = planCheck(input);
  let evidence: ParkedWriteCheckAcknowledgement["evidence"];
  let findingsIdentity: ParkedWriteCheckAcknowledgement["findingsIdentity"];
  let observedTaskId = probeId;
  let state: ParkedWriteCheckResult["state"] = "unavailable";
  let code: ParkedWriteCheckResult["code"] = "PARKED_CHECK_UNAVAILABLE";
  if (task !== undefined) {
    try {
      if (input.descriptor === undefined) throw new WorkerControlRefusal("PARKED_CHECK_UNAVAILABLE");
      const activity = {
        operation: "parked-write-check" as const, repositories: input.repositories,
        run, intent, node, descriptor: input.descriptor, commitInput, signal: input.signal,
        probe: { ...input.probe, sessions: input.sessions }, sessions: input.sessions,
        configureRun: () => input.configureRun(run)
      };
      if (intent.taskId === "ucpath/create-termination") {
        const implFingerprint = taskImplFingerprint(UcpathReadTransactionFindings);
        const findings = await executeRecoveryFindings(activity);
        evidence = { schemaHash: deriveSchemaHash(UcpathReadTransactionFindings.output, "output"), value: JsonValueSchema.parse(findings.output) };
        findingsIdentity = {
          activityId: findings.activityId, descriptorVersion: run.envelope.descriptorVersion,
          contractFingerprint: run.envelope.contractFingerprint, claimGeneration: PositiveIntSchema.parse(run.claimGeneration),
          implFingerprint
        };
        observedTaskId = UcpathReadTransactionFindings.id;
        state = "unknown"; code = "PARKED_CHECK_UNKNOWN";
      } else {
        const verdict = await executeRecoveryProbe(activity);
        input.signal.throwIfAborted();
        evidence = { schemaHash: deriveSchemaHash(task.contract.output, "output"), value: JsonValueSchema.parse(verdict) };
        state = verdict.state === "present" ? "ambiguous" : verdict.state;
        code = probeCode(verdict.state);
      }
    } catch (error) {
      if (error instanceof RecoveryActivityError || error instanceof WorkerSessionClosureUnprovedError
        || error instanceof BrowserSessionClosureUnprovedError || error instanceof DuoCeremonyReleaseFailedError) throw error;
      input.signal.throwIfAborted();
      state = "unknown"; code = "PARKED_CHECK_UNKNOWN";
    }
  }
  return acknowledgeCheck(input, { evidence, findingsIdentity, observedTaskId, state, code });
}

function probeCode(state: string): ParkedWriteCheckResult["code"] {
  return state === "present" ? "PARKED_CHECK_OCCURRENCE_UNPROVED"
    : state === "absent" ? "PARKED_CHECK_ABSENT" : state === "ambiguous" ? "PARKED_CHECK_AMBIGUOUS" : "PARKED_CHECK_UNKNOWN";
}

function acknowledgeCheck(input: ParkedCheckInput, observation: {
  evidence: ParkedWriteCheckAcknowledgement["evidence"];
  findingsIdentity: ParkedWriteCheckAcknowledgement["findingsIdentity"];
  observedTaskId: string;
  state: ParkedWriteCheckResult["state"];
  code: ParkedWriteCheckResult["code"];
}) {
  const { evidence, findingsIdentity, observedTaskId, state, code } = observation;
  input.signal.throwIfAborted();
  requireParkedWriteCheckTarget(input.repositories, input.target, input.descriptor);
  const result = ParkedWriteCheckResultSchema.parse({
    commandId: input.commandId, requestedBy: input.requestedBy, target: input.target,
    observedAt: input.probe.clock.now().toISOString(), held: true, provenance: evidence === undefined ? "not-observed" : "system-probe", state, code,
    ...(evidence === undefined ? {} : { probeTaskId: observedTaskId }),
    evidenceDigest: sha256Hex(canonicalJsonStringify({
      target: input.target, state, code, evidence: evidence ?? null,
      ...(findingsIdentity === undefined ? {} : { findingsIdentity })
    }))
  });
  return {
    result, ...(evidence === undefined ? {} : { evidence }),
    ...(findingsIdentity === undefined ? {} : { findingsIdentity })
  };
}

export interface WriteResolutionDependencies {
  readonly continuation: RunContinuationPort;
  readonly descriptors: WorkflowDescriptorResolver;
  readonly ids: IdFactory;
  readonly hooks?: WriteSequencerHooks;
}

const CHANGED_WORKFLOW_CHECKS: readonly WriteBindingCheck[] = ["descriptor-version", "transaction-node", "canonical-input"];

function markFailedStep(taskId: string): string {
  return `The write remains parked. Check ${savedRecordSystem(taskId)}, then choose ${MARK_READ_BACK_FAILED.label}.`;
}

function refuseMovedTarget({ command, intent }: WriteResolutionContext, binding: Extract<WriteResolutionBinding, { state: "incompatible" }>): never {
  const nextStep = markFailedStep(intent.taskId);
  if (binding.checks.some(check => check.rederiveFailure?.unprovedGate !== undefined)) {
    return rejectCommandRequest(command, "invalid-state",
      `Relay cannot prove what the review step of this run decided, so it cannot use this answer. ${nextStep}`);
  }
  if (binding.storedContractFingerprint !== binding.currentContractFingerprint && CHANGED_WORKFLOW_CHECKS.includes(binding.moved)) {
    return rejectCommandRequest(command, "invalid-state",
      `This workflow changed in a Relay update after the save, so Relay cannot use this answer. ${nextStep}`);
  }
  throw new Error(binding.message);
}

function requireResolutionTarget(
  deps: WriteResolutionDependencies,
  repositories: WriteBindingRepositories,
  context: WriteResolutionContext,
  arm: WriteResolutionArm,
): Readonly<{ descriptor: AnyWorkflowDescriptor; node: TransactionRuntimeNode; sameBuild: boolean }> {
  const descriptor = deps.descriptors.resolve(context.run.envelope.workflow);
  if (descriptor === undefined) {
    throw new Error(`workflow ${context.run.envelope.workflow} is not registered; the parked write cannot resolve`);
  }
  const binding = evaluateWriteResolutionBinding({
    arm,
    descriptor,
    run: context.run,
    intent: context.intent,
    repositories,
  });
  const { command } = context;
  if (context.run.lifecycle.state === "terminal" && binding.state !== "identical") {
    rejectCommandRequest(command, "policy-refused", "This save belongs to an earlier Relay build.");
  }
  if (binding.state === "incompatible") return refuseMovedTarget(context, binding);
  const { node } = binding;
  if (command.type === "recheck-write") refuseUnfitRecheck(context, command, node);
  return Object.freeze({ descriptor, node, sameBuild: binding.state === "identical" });
}

function refuseUnfitRecheck(context: WriteResolutionContext, command: Extract<WriteResolutionContext["command"], { type: "recheck-write" }>,
  node: TransactionRuntimeNode): void {
  const completion = node.commit.uses.writeSafety.completion;
  if (manualUpload(completion) !== undefined && confirmsSavedWrite(command)
    && (command.source !== "dashboard" || context.run.lifecycle.state !== "parked-write" || !command.reason?.startsWith("Checked by staff · "))) {
    rejectCommandRequest(command, "invalid-value", "Confirm the ticket and PDF from the waiting run.");
  }
  const acceptsId = completion.kind !== "receipt" && completion.verify.taskId === "ucpath/verify-termination";
  if (command.payload.transactionId !== undefined && !acceptsId) {
    rejectCommandRequest(command, "invalid-value", "This write does not support checking one transaction ID");
  }
  if (command.payload.operatorConfirmedSaved === true && command.payload.transactionId === undefined && acceptsId) {
    rejectCommandRequest(command, "invalid-value", "Enter the transaction number to confirm this save");
  }
}

function requireResolvableIntent(context: WriteResolutionContext): void {
  if (context.intent.status !== "parked") {
    throw new Error(
      `write intent ${context.intent.writeIntentId} is ${context.intent.status}; `
      + "it has no operator resolution",
    );
  }
}

function requestResolution(deps: WriteResolutionDependencies, repositories: AuthorityRepositories, context: WriteResolutionContext, nodeId: string) {
  const intent = context.intent;
  if (intent.status !== "parked") throw new Error("parked-write-resolution-required");
  const transactionId = context.command.type === "recheck-write" ? context.command.payload.transactionId : undefined;
  const recheck = {
    nodeId, commandId: context.command.commandId, auditId: context.auditId,
    expectedRunVersion: context.run.version, requestedAt: context.now,
    ...(transactionId === undefined ? {} : { transactionId })
  };
  const requested = WriteIntentRecordSchema.parse({ ...intent, recheck, version: intent.version + 1, updatedAt: context.now });
  if (context.run.lifecycle.state === "terminal") {
    if (context.run.lifecycle.outcome !== "cancelled" || context.command.type === "fail-read-back") throw new Error("cancelled-save-required");
    const outcome = { run: context.run, intent: requested };
    return { outcome, applyAfterAudit: () => outcome };
  }
  const { cancelRequested: _stop, cancelSummary: _summary, ...resumingWrite } = context.run;
  const { pause } = resumingWrite;
  const run = RunRecordSchema.parse({
    ...resumingWrite, envelope: { ...resumingWrite.envelope, startAt: nodeId },
    ...(pause?.state === "requested" ? { pause: { ...pause, state: "paused", pausedAt: context.now } } : {}),
    lifecycle: { state: "queued" }, version: context.run.version + 1, updatedAt: context.now
  });
  return {
    outcome: { run, intent: requested }, applyAfterAudit: () => {
      const actualIntent = repositories.writeIntents.requestRecheck({
        writeIntentId: intent.writeIntentId,
        generation: intent.generation, expectedVersion: intent.version, recheck
      });
      const actual = deps.continuation.transition({
        commandId: lifecycleCommandId("write-recheck", context.command.commandId),
        runId: run.envelope.runId, expectedVersion: context.run.version, lifecycle: { state: "queued" }, startAt: nodeId,
        writeResolution: {
          kind: "recheck", commandId: context.command.commandId, writeIntentId: intent.writeIntentId,
          generation: intent.generation, writeAttemptId: intent.currentAttemptId, bindingProofDigest: intent.bindingProofDigest
        }
      });
      if (actual.state !== "applied") throw new Error("parked-write-resolution-continuation-failed");
      deps.hooks?.afterSequencedStep?.("run-transition");
      return { run: actual.run, intent: actualIntent };
    }
  };
}

function waitingSaveNode(repositories: AuthorityRepositories, { command, intent, run, now }: WriteResolutionContext): string {
  const { runId, traceId, workflow, itemId, attempt, dryRun } = run.envelope;
  const refuse = () => rejectCommandRequest(command, "invalid-state", "This save is not waiting for an answer.");
  if (intent.status !== "parked") return refuse();
  const node = NodeIdSchema.safeParse(intent.bindingProof.afterPrepareSpanPath.slice(traceId.length + 1, -"/prepare".length));
  if (repositories.writeAttempts.get(intent.currentAttemptId)?.outcome.state !== "parked" || dryRun || !node.success
    || intent.workflowId !== workflow || intent.itemId !== itemId || intent.runAttempt !== attempt
    || intent.bindingProof.afterPrepareSpanPath !== `${traceId}/${node.data}/prepare`) return refuse();
  if (command.source.startsWith("assistant")) rejectCommandRequest(command, "policy-refused", "Only you can mark a run as failed.");
  if (repositories.commands.listUnsettledParkedChecks(runId).some(check => isRunningParkedCheck(check, intent.currentAttemptId, now))) {
    rejectCommandRequest(command, "invalid-state", "A check is still running. Try again when it ends.");
  }
  return node.data;
}

export function createWriteResolutionExecutor(deps: WriteResolutionDependencies): WriteResolutionExecutor {
  return Object.freeze({
    recheck(repositories: AuthorityRepositories, context: WriteResolutionContext) {
      if (context.command.type === "fail-read-back") {
        return requestResolution(deps, repositories, context, waitingSaveNode(repositories, context));
      }
      if (context.command.type !== "recheck-write") throw new Error("write-recheck-command-required");
      requireResolvableIntent(context);
      const { node } = requireResolutionTarget(deps, repositories, context, "recheck");
      if (context.run.lifecycle.state === "terminal" && context.intent.status === "parked") {
        const refusal = savedAnswerFenceRefusal({ writeSafety: node.commit.uses.writeSafety, intent: context.intent,
          probePolicy: node.probePolicy, sourceBound: context.run.envelope.sourceBound !== undefined });
        if (confirmsSavedWrite(context.command) && refusal !== undefined) {
          rejectCommandRequest(context.command, "policy-refused", refusal);
        }
      }
      return requestResolution(deps, repositories, context, String(node.id));
    },

    resolveAbsent(repositories: AuthorityRepositories, context: WriteResolutionContext) {
      if (context.command.type !== "resolve-write-absent") {
        throw new Error(`resolveAbsent received a ${context.command.type} command`);
      }
      requireResolvableIntent(context);
      if (context.intent.status !== "parked" || context.command.payload.occurrenceKeyDigest !== context.intent.idempotencyKeyDigest) {
        rejectCommandRequest(context.command, "invalid-state", "Resolution must attest the exact new write occurrence");
      }
      const { node, sameBuild } = requireResolutionTarget(deps, repositories, context, "operator-confirmed-absent");
      if (context.run.lifecycle.state === "terminal" && node.onAbsence === "stay-parked") {
        rejectCommandRequest(context.command, "policy-refused", "Relay cannot confirm absence for this save. Check the system by hand.");
      }
      const policy = node.commit.uses.writeSafety.idempotency.recoveryAbsence;
      if (policy.kind === "unprovable") {
        const { taskId } = context.intent;
        const nextStep = sameBuild
          ? `The write remains parked. If the record is in ${savedRecordSystem(taskId)}, answer Saved. Otherwise choose ${MARK_READ_BACK_FAILED.label}.`
          : markFailedStep(taskId);
        rejectCommandRequest(context.command, "policy-refused", `${policy.reason} ${nextStep}`);
      }
      return requestResolution(deps, repositories, context, String(node.id));
    },
  });
}
