import { UcpathTransactionReceiptSchema } from "../../../../models/ui/ucpath-ss-smart-hr.js";
import { publicWriteCommand } from "../../commands/write-command-target.js";
import { SectionUnavailableError } from "../../commands/refusals.js";
import type { IdentityGateAnswerResolution } from "../../commands/operator-command-ingress.js";
import type { CommandRequest, IdentityGateAnswerRequest, ParkedWriteCheckTarget, SavedWriteAnswerRequest } from "../../../../rules/commands/commands.js";
import { parseCommand } from "../../../../rules/commands/parse-command.js";
import { IdentityApprovalResultSchema, type IdentityApprovalResult } from "../../../../rules/separations/identity-approval.js";
import { readStoredParkedWriteChecks } from "../stored-run-read.js";
import { RunDetailSectionResponseSchema, type RunDetailSectionResponse } from "../../../../models/dashboard/run-detail.js";
import type { RunRecord } from "../../../../models/run/record.js";
import type { RunDetailQueryDeps } from "../run-detail-types.js";
import { requireTrustRun } from "../../trust/run-reader.js";
import { availableSections, cancelledLogsIntent, cancelledQuestion, runWorkflowAvailable } from "./availability.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { ActionDescriptorWireSchema } from "../../../../models/dashboard/actions.js";
import { IDENTITY_REVIEW_TEXT } from "../../decisions/decision-catalog.js";
import { identityDetail, identityReviewReason } from "./identity-gate-detail.js";
import { identityGateRef, identityOptionRef, readIdentityGate, type IdentityGateFacts } from "./identity-gate-evidence.js";
import { readParkedWrite, parkedCheck, parkedPermissions, parkedDetail, type ParkedWrite } from "./parked-write.js";
import { parkedWriteActionsWithCheck } from "./parked-write-actions.js";

export { hireReviewDecision } from "./hire-review.js";
export { resolveGateArmAnswer } from "./reference-review.js";
export { buildRunGate } from "./run-gate.js";
export { identityGateDecision } from "./identity-gate-detail.js";
export { parkedWriteDecision } from "./parked-write-decision.js";

function identityGate(deps: RunDetailQueryDeps, authority: RunRecord) {
  return readIdentityGate(deps, authority, (id, runId) => deps.canonical!.database.authority.timelineEvents.get(id, runId));
}

function buildIdentityGatePayload(deps: RunDetailQueryDeps, authority: RunRecord): unknown {
  const read = identityGate(deps, authority);
  if (read.state === "missing") return read;
  const { facts } = read;
  const actions = ActionDescriptorWireSchema.array().parse(identityGateActions(facts));
  return identityDetail(facts, actions);
}

function identityGateActions(facts: IdentityGateFacts): unknown[] {
  const { packet, rejected } = facts;
  const agreed = packet.comparisons.every(({ agrees }) => agrees);
  const { confirm } = IDENTITY_REVIEW_TEXT;
  return [
    {
      key: "resolve-gate-approved",
      label: "Approve this person",
      intent: "primary",
      icon: "resolve",
      placement: ["banner", "footer"],
      kind: "command",
      command: "resolve-gate",
      expectedVersion: facts.version,
      resolution: "approved",
      confirm: {
        title: "Approve this identity",
        body: agreed ? confirm.agreed : `${identityReviewReason(packet)} ${confirm.disagreed}`,
        confirmLabel: "Approve",
        tone: agreed ? "neutral" : "destructive",
      },
    },
    ...(rejected === undefined ? [] : [{
      key: "resolve-gate-rejected",
      label: rejected.label,
      detail: rejected.hint,
      intent: "destructive",
      icon: "cancel",
      placement: ["footer"],
      kind: "command",
      command: "resolve-gate",
      expectedVersion: facts.version,
      resolution: "rejected",
    }]),
  ];
}

const STALE_IDENTITY_ANSWER = "This identity review changed. Reload it before answering.";

export function resolveIdentityGateAnswer(
  deps: RunDetailQueryDeps,
  answer: IdentityGateAnswerRequest,
  journaled: CommandRequest | undefined,
): IdentityGateAnswerResolution {
  const refused = (code: "invalid-state" | "command-divergent", message: string) => ({ state: "refused" as const, code, message });
  if (journaled !== undefined) {
    return journaled.family === "gate" && journaled.type === "resolve-gate" && journaledAnswerMatches(journaled, answer)
      ? { state: "accepted", request: journaled }
      : refused("command-divergent", "command-divergent: this command was already used for a different answer");
  }
  const authority = requireTrustRun(deps.runReader, answer.target.runId);
  if (authority.lifecycle.state !== "parked-gate" || String(authority.lifecycle.gateId) !== String(answer.target.gateId)
    || authority.version !== answer.target.expectedVersion) return refused("invalid-state", STALE_IDENTITY_ANSWER);
  return resolveCurrentIdentity(answer, identityGate(deps, authority));
}

function resolveCurrentIdentity(answer: IdentityGateAnswerRequest, read: ReturnType<typeof identityGate>): IdentityGateAnswerResolution {
  const refused = (code: "invalid-state", message: string) => ({ state: "refused" as const, code, message });
  if (read.state === "missing" || read.facts.gateRef !== answer.payload.gateRef) return refused("invalid-state", STALE_IDENTITY_ANSWER);
  const { facts } = read;
  const { payload } = answer;
  let value: IdentityApprovalResult;
  if (payload.decision === "rejected") {
    if (facts.rejected?.rejectReason === undefined) return refused("invalid-state", "This identity review has no reject answer.");
    value = IdentityApprovalResultSchema.parse({ decision: "rejected", reason: facts.rejected.rejectReason, evidenceDigest: facts.evidenceDigest });
  } else {
    const option = facts.options.find(({ ref }) => ref === payload.optionRef);
    if (option === undefined) return refused("invalid-state", STALE_IDENTITY_ANSWER);
    value = IdentityApprovalResultSchema.parse({ decision: "approved", eid: option.eid, chosenFrom: option.chosenFrom, evidenceDigest: facts.evidenceDigest });
  }
  const { commandId, requestedAt, requestedBy, source, target } = answer;
  return { state: "accepted", request: parseCommand({ commandId, requestedAt, requestedBy, source, family: "gate", type: "resolve-gate",
    target, payload: { result: { schemaHash: facts.resultSchemaHash, value } } }) };
}

function journaledAnswerMatches(journaled: Extract<CommandRequest, { family: "gate" }>, answer: IdentityGateAnswerRequest): boolean {
  const { target } = journaled;
  if (canonicalJsonStringify(target) !== canonicalJsonStringify(answer.target)) return false;
  const parsed = IdentityApprovalResultSchema.safeParse(journaled.payload.result.value);
  if (!parsed.success || parsed.data.decision !== answer.payload.decision) return false;
  const gateRef = identityGateRef(target.runId, target.gateId, target.expectedVersion, parsed.data.evidenceDigest);
  if (gateRef !== answer.payload.gateRef) return false;
  const { payload } = answer;
  if (parsed.data.decision === "rejected" || payload.decision === "rejected") return true;
  return identityOptionRef(parsed.data.evidenceDigest, parsed.data.eid) === payload.optionRef;
}

function matchesParkedTarget(target: ParkedWriteCheckTarget, { authority, intent, runId }: ParkedWrite) {
  return target.runId === runId && target.writeIntentId === intent.writeIntentId
    && target.intentGeneration === intent.generation && target.writeAttemptId === intent.currentAttemptId
    && target.bindingProofDigest === intent.bindingProofDigest && target.occurrenceKeyDigest === intent.idempotencyKeyDigest
    && target.runVersion === authority.version && target.intentVersion === intent.version;
}

function latestCheck(context: ParkedWrite) {
  const { deps, authority, repositories, native } = context;
  const latest = readStoredParkedWriteChecks(deps, authority, repositories?.commandAudits).findLast(({ request }) => request.type === "check-parked-write"
    && request.requestedBy === "local-operator" && request.source === "run-detail"
    && request.target.installationId === deps.authorityIdentity?.installationId && request.target.profileId === deps.authorityIdentity?.profileId
    && request.target.workflowId === authority.envelope.workflow && request.target.itemId === authority.envelope.itemId
    && request.target.runAttempt === authority.envelope.attempt && request.target.traceId === authority.envelope.traceId
    && request.target.nodeId === native?.nodeId
    && matchesParkedTarget(request.target, context));
  return latest;
}

function buildParkedWritePayload(deps: RunDetailQueryDeps, authority: RunRecord) {
  const context = readParkedWrite(deps, authority);
  const check = parkedCheck(context);
  const latest = latestCheck(context);
  const permissions = parkedPermissions(context);
  const actions = context.workflowAvailable
    ? ActionDescriptorWireSchema.array().parse(parkedWriteActionsWithCheck(authority, context.intent, check, permissions))
    : [];
  return parkedDetail(context, check, latest, actions);
}

function matchesSavedWriteChoice(panel: ReturnType<typeof buildParkedWritePayload>, answer: SavedWriteAnswerRequest): boolean {
  const { payload, target: { runId: _runId, expectedVersion, ...target } } = answer;
  const option = panel.decision?.options.find(candidate => candidate.id === payload.choice);
  if (option?.send.via !== "action") return false;
  const key = option.send.actionKey;
  const action = panel.actions.find(candidate => candidate.key === key);
  return action?.kind === "command" && action.command === "recheck-write" && action.confirmsSaved === true && action.writeTarget !== undefined
    && action.expectedVersion === expectedVersion
    && canonicalJsonStringify(action.writeTarget) === canonicalJsonStringify({ ...target, occurrenceKeyDigest: payload.occurrenceKeyDigest })
    && answerIdsFit(panel, payload);
}

function answerIdsFit(panel: ReturnType<typeof buildParkedWritePayload>, payload: SavedWriteAnswerRequest["payload"]): boolean {
  if ((panel.taskId === "servicenow/submit-inquiry") !== (payload.ticketNumber !== undefined)) return false;
  return payload.transactionId === undefined || panel.acceptsTransactionId
    && (panel.taskId !== "ucpath/create-termination" || UcpathTransactionReceiptSchema.safeParse(payload.transactionId).success);
}

function staffCheckReason(deps: RunDetailQueryDeps, answer: SavedWriteAnswerRequest, journaled: CommandRequest | undefined) {
  const { ticketNumber, transactionId } = answer.payload;
  if (answer.reason?.startsWith("Checked by staff · ")) return undefined;
  if (ticketNumber === undefined) return {};
  if (journaled !== undefined || transactionId !== undefined) return undefined;
  return { reason: `Checked by staff · ${ticketNumber} · ${deps.operatorName?.()?.trim() || answer.requestedBy}` };
}

export function resolveSavedWriteAnswer(deps: RunDetailQueryDeps, answer: SavedWriteAnswerRequest,
  journaled: CommandRequest | undefined): IdentityGateAnswerResolution {
  const stale = { state: "refused", code: "invalid-state", message: "The Saved choice changed. Reload before answering." } as const;
  const { choice: _choice, ticketNumber: _ticketNumber, ...payload } = answer.payload;
  const reason = staffCheckReason(deps, answer, journaled);
  if (reason === undefined) return stale;
  const request = parseCommand({ ...answer, ...reason, type: "recheck-write", payload: { ...payload, operatorConfirmedSaved: true } });
  if (journaled !== undefined) {
    const served = publicWriteCommand(journaled);
    return canonicalJsonStringify({ ...served, requestedAt: request.requestedAt }) === canonicalJsonStringify(request)
      ? { state: "accepted", request: served }
      : { state: "refused", code: "command-divergent", message: "This command was already used for a different answer." };
  }
  const authority = requireTrustRun(deps.runReader, answer.target.runId);
  if ((authority.lifecycle.state !== "parked-write" && cancelledQuestion(deps, authority) === undefined) || authority.version !== answer.target.expectedVersion) return stale;
  return matchesSavedWriteChoice(buildParkedWritePayload(deps, authority), answer) ? { state: "accepted", request } : stale;
}

export type GateParkSection = "parked-write" | "identity-gate";
export function buildGateParkSection(
  deps: RunDetailQueryDeps,
  runId: string,
  section: GateParkSection,
): RunDetailSectionResponse {
  const authority = requireTrustRun(deps.runReader, runId);
  const served = availableSections(runWorkflowAvailable(deps, authority), authority, deps.trust, { cancelled: cancelledLogsIntent(deps, authority) !== undefined });
  if (!served.includes(section)) {
    throw new SectionUnavailableError(
      `section ${section} is not available for run ${runId}; served sections are ${served.join(", ")}`,
    );
  }
  const payload = section === "parked-write"
    ? buildParkedWritePayload(deps, authority)
    : buildIdentityGatePayload(deps, authority);
  return RunDetailSectionResponseSchema.parse({ section, payload });
}
