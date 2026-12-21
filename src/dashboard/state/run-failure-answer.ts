import type { DecisionOptionWire } from "../../models/dashboard/run-decision.js";
import type { FailureDetailWire } from "../../models/dashboard/run-detail.js";
import { standaloneRetryAction } from "../app/commands/command-dispatch.js";
import { composeAnswer, confirmAnswer, decisionEnvelope, prepareCorrection, servedOption, type DecisionAnswerContext, type PickedOption } from "./run-answer-send.js";
import { dispatchIfDecisionCurrent } from "./run-command-send.js";

function annotateFailure({ session, binding }: DecisionAnswerContext, failure: FailureDetailWire): void {
  if (failure.resolution === undefined) return;
  dispatchIfDecisionCurrent(session.live, decisionEnvelope(binding, { family: "failure-resolution", type: "annotate-failure",
    target: { runId: session.row.runId, failureId: failure.failureId, expectedVersion: failure.resolution.capture.resolution.version },
    payload: { action: "resolve" } }));
}

function answerRecovery(context: DecisionAnswerContext, failure: FailureDetailWire, send: DecisionOptionWire["send"], answer: PickedOption["answer"]): void {
  const { session: { row }, binding, confirm } = context;
  const { recovery } = failure;
  if (recovery === undefined || recovery.expectedVersion !== row.rowRevision || confirm === undefined || recovery.retry.kind !== "command") return;
  const retry = recovery.retry, correction = recovery.correction;
  if (send.via === "action" && send.actionKey === retry.key) {
    confirmAnswer(context, retry, decisionEnvelope(binding, { family: "run", type: "retry",
      target: { runId: row.runId, expectedVersion: row.rowRevision } }));
  } else if (send.via === "start-plan") {
    prepareCorrection(context, { ...recovery.request, submissions: [{ [correction.inputField]: answer.text?.trim() }] }, failure.failureId, envelope =>
      confirmAnswer(context, { ...retry, label: correction.actionLabel, confirm: recovery.confirm }, envelope));
  }
}

export function answerFailure(context: DecisionAnswerContext, failure: FailureDetailWire, pick: PickedOption): void {
  const { session, facts, binding } = context;
  const { row } = session;
  const option = servedOption(failure.decision, pick);
  if (option === undefined) return;
  const { send } = option;
  if (send.via === "command") {
    if (send.family === "failure-resolution" && send.type === "annotate-failure") annotateFailure(context, failure);
    return;
  }
  const standalone = standaloneRetryAction(facts, { runId: row.runId, expectedVersion: row.rowRevision });
  if (standalone !== undefined && option.id === "retry" && send.via === "action" && send.actionKey === standalone.key) {
    const envelope = composeAnswer(session, binding, standalone, { standaloneRetry: facts });
    if (envelope !== undefined) dispatchIfDecisionCurrent(session.live, envelope);
    return;
  }
  answerRecovery(context, failure, send, pick.answer);
}
