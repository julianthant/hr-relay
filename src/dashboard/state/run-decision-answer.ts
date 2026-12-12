import type { RunDecisionWire } from "../../models/dashboard/run-decision.js";
import type { IdentityGateDetailWire, ParkedWriteDetailWire } from "../../models/dashboard/run-detail.js";
import { DashboardCommandRequestSchema } from "../../rules/commands/commands.js";
import type { CommandAction } from "../app/commands/command-dispatch.js";
import { answeredRow, lookupTyped } from "../surfaces/run-detail/logs/log-decision-model.js";
import { workbookReferenceChoiceId, type WorkbookReferenceChoice, type WorkbookWrite } from "../surfaces/run-detail/logs/workbook-write-model.js";
import { actionOption, chosenAction, composeAnswer, confirmAnswer, prepareCorrection, servedOption, type DecisionAnswerContext, type PickedOption } from "./run-answer-send.js";
import { dispatchIfDecisionCurrent, dispatchRunCommand } from "./run-command-send.js";
import { answerFailure } from "./run-failure-answer.js";
import { gateOpen } from "./run-log-decisions.js";

function answerReference({ session, binding }: DecisionAnswerContext, reference: WorkbookReferenceChoice, pick: PickedOption): void {
  const choice = reference.resolution;
  if (choice.state !== "available" || choice.action.kind !== "command") return;
  const option = actionOption(choice.decision, pick, choice.action.key);
  const named = option === undefined ? undefined : answeredRow(option, pick.answer);
  const candidate = choice.candidates.find(candidate => candidate.sheetId === named?.sheetId && candidate.rowId === named?.rowId
    && (candidate.referenceDigest === undefined || named?.id === `${candidate.referenceDigest}/${candidate.sheetId}/${candidate.rowId}`));
  if (candidate === undefined) return;
  const { sheetId, rowId, referenceDigest, workbookVersion } = candidate;
  const envelope = composeAnswer(session, binding, choice.action, { workbookReferenceChoice: reference,
    workbookReferenceAnswer: { sheetId, rowId, ...(referenceDigest === undefined || workbookVersion === undefined ? {} : { referenceDigest, workbookVersion }) } });
  if (envelope !== undefined) dispatchIfDecisionCurrent(session.live, envelope);
}

function answerWorkbookRow(context: DecisionAnswerContext, operation: WorkbookWrite, pick: PickedOption): void {
  const choice = operation.resolution;
  if (choice.state !== "available" || choice.action.kind !== "command") return;
  const option = actionOption(choice.decision, pick, choice.action.key);
  const named = option === undefined ? undefined : answeredRow(option, pick.answer);
  const candidate = choice.candidates.find(candidate => candidate.sheetId === named?.sheetId && candidate.rowId === named?.rowId);
  if (candidate === undefined) return;
  const envelope = composeAnswer(context.session, context.binding, choice.action, { workbookWrite: operation,
    workbookAnswer: { sheetId: candidate.sheetId, rowId: candidate.rowId } });
  if (envelope !== undefined) confirmAnswer(context, choice.action, envelope);
}

function answerParkedWrite(context: DecisionAnswerContext, write: ParkedWriteDetailWire, pick: PickedOption): void {
  const option = actionOption(write.decision, pick);
  const descriptor = chosenAction(option, write.actions);
  if (descriptor?.confirm === undefined) return;
  const takesTransaction = descriptor.command === "recheck-write" && write.acceptsTransactionId && option?.input?.kind === "text";
  const envelope = composeAnswer(context.session, context.binding, descriptor, { parkedWrite: write,
    ...(takesTransaction ? { transactionId: pick.answer.text?.trim() } : {}) });
  if (envelope !== undefined) confirmAnswer(context, descriptor, envelope);
}

function answerGateArm(context: DecisionAnswerContext, decision: RunDecisionWire, pick: PickedOption): void {
  const { session, binding } = context;
  const option = servedOption(decision, pick);
  if (option?.send.via !== "gate-arm") return;
  const { gateNodeId, expectedVersion, arm } = option.send;
  const rowId = answeredRow(option, pick.answer)?.id;
  const envelope = DashboardCommandRequestSchema.parse({ family: "gate", type: "answer-gate-arm", commandId: crypto.randomUUID(),
    requestedAt: binding.authority.now(), requestedBy: binding.scope.actorId, source: "run-detail",
    target: { runId: session.row.runId, gateId: gateNodeId, expectedVersion }, payload: { arm, ...(rowId === undefined ? {} : { rowId }) } });
  if (option.confirm === undefined) { dispatchRunCommand(session, envelope); return; }
  confirmAnswer(context, { kind: "command", key: option.id, label: option.label, intent: option.confirm.tone === "destructive" ? "destructive" : "primary", placement: ["review"],
    command: "resolve-gate", expectedVersion, resolution: "approved", confirm: option.confirm }, envelope, expectedVersion);
}

function answerIdentityGate(context: DecisionAnswerContext, gate: IdentityGateDetailWire, pick: PickedOption): void {
  const { session, binding, detail, facts } = context;
  if (!gateOpen(detail) || detail.gate.state !== "open") return;
  const option = actionOption(gate.decision, pick);
  const descriptor = chosenAction(option, gate.actions);
  if (option === undefined || descriptor === undefined) return;
  const typed = option.input?.kind === "candidate" && pick.answer.typed !== undefined ? lookupTyped(option.input.table, pick.answer.typed) : undefined;
  if (typed !== undefined) { lookUpTyped(context, gate, descriptor, typed); return; }
  const optionRef = answeredRow(option, pick.answer)?.id;
  const envelope = composeAnswer(session, binding, descriptor, { expectedVersion: gate.expectedVersion, gate: facts.gate, gateId: detail.gate.nodeId,
    ...(optionRef === undefined ? {} : { gateAnswer: { decision: "approved", optionRef } }) });
  if (envelope === undefined) return;
  if (descriptor.confirm === undefined) dispatchRunCommand(session, envelope);
  else confirmAnswer(context, descriptor, envelope, gate.expectedVersion);
}

function lookUpTyped(context: DecisionAnswerContext, gate: IdentityGateDetailWire, descriptor: CommandAction, typed: string): void {
  const { correction } = gate;
  if (correction === undefined || correction.expectedVersion !== context.session.row.rowRevision || context.confirm === undefined) return;
  prepareCorrection(context, { ...correction.request, submissions: [{ [correction.inputField]: typed }] }, gate.gateRef, envelope =>
    confirmAnswer(context, { ...descriptor, label: correction.confirm.confirmLabel, confirm: correction.confirm }, envelope));
}

export function answerDecision(context: DecisionAnswerContext, id: string, pick: PickedOption): void {
  const { facts: { workbook, failure, parked, gate }, detail } = context;
  const reference = workbook?.referenceChoices?.find(choice => workbookReferenceChoiceId(choice) === id);
  if (reference !== undefined) { answerReference(context, reference, pick); return; }
  const operation = workbook?.operations.find(operation => operation.native.eventId === id);
  if (operation !== undefined) { answerWorkbookRow(context, operation, pick); return; }
  if (failure?.failureId === id) answerFailure(context, failure, pick);
  else if (parked?.writeIntentId === id) answerParkedWrite(context, parked, pick);
  else if (detail.gate.state === "open" && detail.gate.gateId === id && detail.gate.decision !== undefined) answerGateArm(context, detail.gate.decision, pick);
  else if (gate?.value.gateRef === id) answerIdentityGate(context, gate.value, pick);
}
