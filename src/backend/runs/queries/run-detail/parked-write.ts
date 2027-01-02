import { cancelledLogsIntent } from "./availability.js";
import { publicWriteTarget } from "../../commands/write-command-target.js";
import { currentBuildId } from "../../../runtime/build-id.js";
import { isFailedReadBack } from "../../../../rules/write-safety/write-authority-reason.js";
import { evaluateWriteResolutionBinding, requireParkedWriteCheckTarget } from "../../../runtime/writes/write-resolution-binding.js";
import { manualUpload, acceptsRecheckTransactionId, savedAnswerFenceRefusal } from "../../../../rules/write-safety/parked-resolution.js";
import { retainedUcpathFindings } from "./ucpath-findings.js";
import { LogIdentityRefusedError } from "../../commands/refusals.js";
import { ParkedWriteCheckTargetSchema, type ParkedWriteCheckTarget } from "../../../../rules/commands/commands.js";
import { WorkerControlRefusal } from "../../../../models/run/worker-control.js";
import { readStoredRunTimeline } from "../stored-run-read.js";
import { hasProtectedTransactionInput, publicTransactionKeyDigest } from "../../../../models/write-safety/protected-input.js";
import { ParkedWriteDetailWireSchema } from "../../../../models/dashboard/run-detail.js";
import type { WriteBindingProof, WriteIntentRecord } from "../../../../rules/write-safety/write-safety.js";
import type { RuntimeFlowNode } from "../../../../models/workflow/graph.js";
import type { RunRecord } from "../../../../models/run/record.js";
import { idempotencyKeyDigestReference } from "../../../../rules/redaction/redaction.js";
import type { RunDetailQueryDeps } from "../run-detail-types.js";
import { descriptorRuntimeNodes } from "../../../../workflow-kit/workflow.js";
import type { ActionDescriptorWire } from "../../../../models/dashboard/actions.js";
import { parkedWriteRecordId } from "../../decisions/decision-catalog.js";
import { hasStoppedCascadeAncestor } from "../../lifecycle/run-claim-admission.js";

import type { CommandAuditRecord } from "../../../../rules/commands/commands.js";
import { otherUnresolvedSave } from "./failure-retry.js";
import { parkedWriteDecision } from "./parked-write-decision.js";
import { cancelledSaveQuestion } from "./cancelled-save-question.js";

function parkedSource(deps: RunDetailQueryDeps, authority: RunRecord) {
  const { lifecycle } = authority;
  const runId = authority.envelope.runId;
  const cancelled = cancelledLogsIntent(deps, authority);
  if (cancelled !== undefined) return { deps, authority, lifecycle: { parkedAt: cancelled.updatedAt }, runId, intent: cancelled };
  if (lifecycle.state !== "parked-write") {
    throw new Error(`run ${runId} advertises a parked-write section while it is ${lifecycle.state}`);
  }
  const intent = deps.authority.getWriteIntent(lifecycle.writeIntentId);
  if (intent === undefined) {

    throw new Error(
      `run ${runId} is parked on write intent ${lifecycle.writeIntentId}, which authority does not hold`,
    );
  }
  if (intent.status !== "parked") {
    throw new Error(
      `run ${runId} is parked on write intent ${lifecycle.writeIntentId}, which is ${intent.status}; `
      + "the run park and the intent disagree about what happened to this write",
    );
  }
  if (intent.runId !== runId) {
    throw new Error(
      `run ${runId} is parked on write intent ${lifecycle.writeIntentId}, but that intent belongs to `
      + `run ${intent.runId}`,
    );
  }
  if (intent.workflowId !== authority.envelope.workflow || intent.itemId !== authority.envelope.itemId
    || intent.runAttempt !== authority.envelope.attempt
    || intent.bindingProof.runId !== runId || intent.bindingProof.attempt !== intent.runAttempt) {
    throw new Error(`TRUST_EVIDENCE_IDENTITY_MISMATCH: parked write for ${runId}`);
  }
  if (intent.generation !== lifecycle.intentGeneration) {
    throw new Error(
      `run ${runId} is parked on generation ${String(lifecycle.intentGeneration)} of write intent `
      + `${lifecycle.writeIntentId}, which is at generation ${String(intent.generation)}`,
    );
  }
  return { deps, authority, lifecycle, runId, intent };
}

function parkedAttempt(deps: RunDetailQueryDeps, authority: RunRecord) {
  const source = parkedSource(deps, authority);
  const { intent } = source;
  const repositories = deps.canonical?.database?.authority;
  const attempt = repositories?.writeAttempts.get(intent.currentAttemptId);
  const readBack = isFailedReadBack(attempt?.outcome.state === "parked" ? attempt.outcome.authorityReason.code : intent.authorityReason.code);
  return { ...source, repositories, readBack };
}

type ParkedSource = ReturnType<typeof parkedAttempt>;

function parkedEvent({ deps, authority, intent, runId, lifecycle }: ParkedSource) {
  const nativeEvents = readStoredRunTimeline(deps, authority).flatMap(record => {
    const { payload } = record;
    return payload.kind === "write-parked" && payload.writeIntentId === intent.writeIntentId
      && payload.generation === intent.generation ? [{ record, payload }] : [];
  });
  const matchesOccurrence = ({ payload }: typeof nativeEvents[number]) => payload.runId === runId
    && payload.attempt === intent.runAttempt && payload.traceId === authority.envelope.traceId
    && payload.workflow === authority.envelope.workflow
    && intent.bindingProof.afterPrepareSpanPath === `${payload.traceId}/${payload.nodeId}/prepare`;
  const latestPark = nativeEvents.at(-1);
  if (nativeEvents.length > 1 && (latestPark?.record.occurredAt !== lifecycle.parkedAt
    || !nativeEvents.every(event => event.record.source.kind === "native" && matchesOccurrence(event)))) {
    throw new LogIdentityRefusedError("RUN_LOG_WRITE_NATIVE_IDENTITY_DUPLICATE");
  }
  if (latestPark !== undefined && !matchesOccurrence(latestPark)) throw new LogIdentityRefusedError("RUN_LOG_WRITE_NATIVE_IDENTITY_MISMATCH");
  const nativeEvent = latestPark?.record;
  const native = latestPark?.payload;
  return { nativeEvent, native };
}

type TransactionNode = Extract<RuntimeFlowNode, { kind: "transaction" }>;
type ParkedIntent = Extract<WriteIntentRecord, { status: "parked" }>;

const preparedBy = (authority: RunRecord, intent: ParkedIntent, node: TransactionNode) =>
  intent.bindingProof.afterPrepareSpanPath === `${authority.envelope.traceId}/${node.id}/prepare`;

function savedStaysParked(authority: RunRecord, intent: ParkedIntent,
  transactions: readonly TransactionNode[]) {
  return !transactions.some(node => preparedBy(authority, intent, node)
    && savedAnswerFenceRefusal({ writeSafety: node.commit.uses.writeSafety, intent, probePolicy: node.probePolicy,
      sourceBound: authority.envelope.sourceBound !== undefined }) === undefined);
}

export function readParkedWrite(deps: RunDetailQueryDeps, authority: RunRecord) {
  const source = parkedAttempt(deps, authority);
  const { intent } = source;
  const event = parkedEvent(source);
  const descriptor = deps.canonical?.descriptors.resolve(authority.envelope.workflow);
  const workflowAvailable = (deps.canonical === undefined ? deps.descriptors.resolve(authority.envelope.workflow) : descriptor) !== undefined;
  const transactions = descriptor === undefined ? [] : descriptorRuntimeNodes(descriptor).filter((node): node is TransactionNode =>
    node.kind === "transaction" && node.commit.uses.id === intent.taskId);
  const contracts = transactions.map(node => node.commit.uses.writeSafety);
  const acceptsTransactionId = descriptor !== undefined
    && descriptor.version === authority.envelope.descriptorVersion
    && descriptor.contractFingerprint === authority.envelope.contractFingerprint
    && contracts.some(contract => acceptsRecheckTransactionId(contract.completion) || manualUpload(contract.completion) !== undefined);
  const absence = contracts.map(contract => contract.idempotency.recoveryAbsence).find(policy => policy.kind === "unprovable");
  const absenceStaysParked = transactions.some(node => preparedBy(authority, intent, node) && node.onAbsence === "stay-parked");
  const cannotSettle = authority.envelope.buildId !== currentBuildId() || descriptor?.version !== authority.envelope.descriptorVersion
    || descriptor?.contractFingerprint !== authority.envelope.contractFingerprint || savedStaysParked(authority, intent, transactions);
  const batchStopped = authority.lifecycle.state === "terminal" || source.repositories !== undefined && hasStoppedCascadeAncestor(source.repositories, authority);
  const earlierSave = source.repositories === undefined ? undefined : otherUnresolvedSave(deps.canonical, authority);
  return { ...source, ...event, batchStopped, earlierSave, descriptor, workflowAvailable, acceptsTransactionId, absence, absenceStaysParked, savedStaysParked: cannotSettle };
}

export type ParkedWrite = ReturnType<typeof readParkedWrite>;

type Check = { state: "available"; target: ParkedWriteCheckTarget } | { state: "unavailable"; code: "PARKED_CHECK_UNAVAILABLE" };

function validateCheck(repositories: NonNullable<ParkedWrite["repositories"]>, target: ParkedWriteCheckTarget,
  descriptor: NonNullable<ParkedWrite["descriptor"]>, unavailable: Check): Check {
  try {
    requireParkedWriteCheckTarget(repositories, target, descriptor);
    return { state: "available", target: publicWriteTarget(target) };
  } catch (error) {
    if (!(error instanceof WorkerControlRefusal)) throw error;
    return unavailable;
  }
}

export function parkedCheck({ deps, authority, intent, repositories, native, descriptor, runId }: ParkedWrite) {
  let check: Check = { state: "unavailable", code: "PARKED_CHECK_UNAVAILABLE" };
  if (descriptor !== undefined && repositories !== undefined && deps.authorityIdentity !== undefined && native !== undefined
    && intent.bindingProof.kind === "subject-match" && ["ucpath/create-termination", "ucpath/delete-pending-terminations", "kuali/save-separation-finalization"].includes(intent.taskId)) {
    const worker = repositories.workerSlots.list(authority.envelope.workflow).filter(slot => slot.retiredAt === null)
      .map(slot => ({ slot, view: deps.workerMembers?.().find(view => view.member.workerId === slot.workerId) }))
      .find(({ slot, view }) => view?.state === "running" && (view.activity === undefined || view.activity.state === "idle")
        && !repositories.runs.listByWorker(slot.workerId).some(run => ["claimed", "validating", "running"].includes(run.lifecycle.state)));
    if (worker?.view !== undefined
      && evaluateWriteResolutionBinding({ arm: "recovery-probe", descriptor, run: authority, intent, repositories }).state !== "incompatible") {
      const { slot, view } = worker;
      const target = ParkedWriteCheckTargetSchema.parse({ ...deps.authorityIdentity, workerId: slot.workerId, lifetimeId: view.lifetimeId, expectedVersion: view.version,
      workflowId: authority.envelope.workflow, itemId: authority.envelope.itemId, runId, runVersion: authority.version,
        runAttempt: authority.envelope.attempt, traceId: authority.envelope.traceId, nodeId: native.nodeId,
        writeIntentId: intent.writeIntentId, intentVersion: intent.version, intentGeneration: intent.generation,
        writeAttemptId: intent.currentAttemptId, bindingProofDigest: intent.bindingProofDigest, occurrenceKeyDigest: intent.idempotencyKeyDigest });
      check = validateCheck(repositories, target, descriptor, check);
    }
  }
  return check;
}

export function parkedPermissions({ absence, absenceStaysParked, readBack, descriptor, repositories, authority, intent, savedStaysParked, batchStopped }: ParkedWrite) {
  const canFileAgain = authority.lifecycle.state === "terminal" && authority.envelope.buildId !== currentBuildId() ? false : !readBack || (descriptor !== undefined && repositories !== undefined
    && evaluateWriteResolutionBinding({ arm: "operator-confirmed-absent", descriptor, run: authority, intent, repositories }).state !== "incompatible");
  return { canFileAgain: absence === undefined && !absenceStaysParked && canFileAgain, readBack, savedStaysParked, batchStopped };
}

function severalCancelledSaves({ authority, repositories, runId }: ParkedWrite) {
  if (authority.lifecycle.state !== "terminal" || authority.lifecycle.outcome !== "cancelled" || repositories === undefined) return false;
  return repositories.writeIntents.listByRun(runId).filter(intent => intent.status === "parked" || intent.status === "attempting").length > 1;
}

function refusedCancelledSaves(context: ParkedWrite) {
  const { authority, intent, native, nativeEvent, runId, lifecycle } = context;
  return ParkedWriteDetailWireSchema.parse({
    workflowUnavailable: true, acceptsTransactionId: false, check: { state: "unavailable", code: "PARKED_CHECK_UNAVAILABLE" },
    ...(native === undefined || nativeEvent === undefined ? {} : { native: {
      eventId: nativeEvent.eventId, order: nativeEvent.cursor, runId: native.runId,
      attempt: native.attempt, traceId: native.traceId, nodeId: native.nodeId,
    } }),
    runId, writeIntentId: intent.writeIntentId, generation: intent.generation, runAttempt: intent.runAttempt,
    system: intent.system, taskId: intent.taskId,
    idempotencyKeyDigest: publicTransactionKeyDigest(intent.idempotencyKeyDigest, hasProtectedTransactionInput(authority)),
    fencedAt: intent.fencedAt, parkedAt: lifecycle.parkedAt, parkedCode: intent.parkedCode,
    parkedMessage: "More than one save is unclear.",
    subject: { state: "unavailable" },
    proofContract: { state: "unavailable", reason: "More than one save is unclear." },
    actions: [],
  });
}

export function parkedDetail(context: ParkedWrite, check: ReturnType<typeof parkedCheck>,
  latest: CommandAuditRecord | undefined, actions: ActionDescriptorWire[]) {
  if (severalCancelledSaves(context)) return refusedCancelledSaves(context);
  const { deps, authority, intent, native, nativeEvent, runId, lifecycle, acceptsTransactionId, workflowAvailable } = context;
  const lastCheck = latest?.parkedWriteCheck?.result;
  return ParkedWriteDetailWireSchema.parse({ acceptsTransactionId, check, ...(workflowAvailable ? {} : { workflowUnavailable: true }),
    ...(lastCheck === undefined ? {} : { lastCheck: { ...lastCheck, target: publicWriteTarget(lastCheck.target) } }),
    ...(intent.taskId === "ucpath/create-termination" ? { ucpathFindings: retainedUcpathFindings(deps, authority, intent, latest) } : {}),
    ...(native === undefined || nativeEvent === undefined ? {} : { native: {
      eventId: nativeEvent.eventId, order: nativeEvent.cursor, runId: native.runId,
      attempt: native.attempt, traceId: native.traceId, nodeId: native.nodeId,
    } }),
    runId,
    writeIntentId: intent.writeIntentId,
    generation: intent.generation,
    runAttempt: intent.runAttempt,
    system: intent.system,
    taskId: intent.taskId,
    idempotencyKeyDigest: publicTransactionKeyDigest(intent.idempotencyKeyDigest, hasProtectedTransactionInput(authority)),
    fencedAt: intent.fencedAt,

    parkedAt: lifecycle.parkedAt,
    parkedCode: intent.parkedCode,
    parkedMessage: `Write intent ${intent.writeIntentId} is parked (${intent.parkedCode}) for `
      + `${idempotencyKeyDigestReference(intent.idempotencyKeyDigest, hasProtectedTransactionInput(authority))}.`
      + (context.absence !== undefined ? ` ${context.absence.reason}` : workflowAvailable ? " Verify the target system, then use one typed resolution." : ""),
    subject: workflowAvailable ? parkedWriteSubject(intent.bindingProof) : { state: "unavailable" },
    proofContract: parkedWriteProofContract(deps, authority, intent),
    actions,
    decision: parkedQuestion(context, actions),
  });
}

function parkedQuestion(context: ParkedWrite, actions: ActionDescriptorWire[]) {
  const { deps, authority, intent, readBack, acceptsTransactionId, workflowAvailable } = context;
  const visible = workflowAvailable && !hasProtectedTransactionInput(authority);
  return cancelledSaveQuestion(deps, authority, intent, parkedWriteDecision({
    taskId: intent.taskId, system: intent.system, parkedCode: intent.parkedCode, acceptsTransactionId, readBack, message: intent.message,
    cancelled: authority.lifecycle.state === "terminal", batchStopped: context.batchStopped, earlierSave: context.earlierSave,
    ...(visible && intent.taskId === "servicenow/submit-inquiry" ? { input: authority.input.parsed.value } : {}),
    ...(visible && intent.occurrence === undefined ? { recordId: parkedWriteRecordId(intent.taskId, intent.idempotencyKey) } : {}) }, actions));
}

function parkedWriteSubject(proof: WriteBindingProof): unknown {
  return proof.kind === "unscoped"
    ? {
      state: "unscoped",
      proofId: proof.proofId,
      observedAt: proof.observedAt,
      reviewedReasonId: proof.reviewedReasonId,
    }
    : {
      state: "subject-match",
      proofId: proof.proofId,
      observedAt: proof.observedAt,
      evidence: proof.expected,
    };
}

function parkedWriteProofContract(
  deps: RunDetailQueryDeps,
  authority: RunRecord,
  intent: Extract<WriteIntentRecord, { status: "parked" }>,
): unknown {
  const unavailable = (reason: string): unknown => ({ state: "unavailable", reason });
  const workflow = authority.envelope.workflow;
  const descriptor = deps.descriptors.resolve(workflow);
  if (descriptor === undefined) {
    return unavailable(
      "This build has no registered descriptor for this workflow. Its write resolution is unavailable.",
    );
  }
  const contract = (descriptor.writeContracts ?? [])
    .find((candidate) => candidate.commitTaskId === intent.taskId);
  if (contract === undefined) {
    return unavailable(
      `${workflow} declares no transaction node committing ${intent.taskId} in this build, so there is no `
      + "commit contract to take a proof for. Recording it PRESENT is unavailable until that node is back "
      + "— ref write-safety §4.1's `transaction-node` check would refuse the resolution for the same reason.",
    );
  }
  if (contract.proof.state === "undescribable") {
    return unavailable(
      `${contract.commitTaskId}'s completion proof cannot be rendered as a form by this build: `
      + `${contract.proof.reason}. Nothing here will guess at a shape the kernel would then refuse — `
      + "extend the proof describer.",
    );
  }
  return {
    state: "served",
    commitTaskId: contract.commitTaskId,
    completionKind: contract.completionKind,
    schemaHash: contract.proofSchemaHash,
    fields: contract.proof.fields,
  };
}
