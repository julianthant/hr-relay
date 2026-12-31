import type { RefObject } from "react";
import type { ActionDescriptorWire } from "../../models/dashboard/actions.js";
import type { DecisionOptionWire, RunDecisionWire } from "../../models/dashboard/run-decision.js";
import type { RunDetailWire } from "../../models/dashboard/run-detail.js";
import { DashboardCommandRequestSchema, type DashboardCommandRequest } from "../../rules/commands/commands.js";
import { composeCommandRequest, type CommandAction, type CommandContext } from "../app/commands/command-dispatch.js";
import type { DashboardCommandBinding } from "../app/dashboard-app-model.js";
import type { PendingCommand } from "../surfaces/shared/actions/actions.js";
import { decisionAnswerValid, type LogDecisionAnswer } from "../surfaces/run-detail/logs/log-decision-model.js";
import { dispatchIfDecisionCurrent, ownsLiveRun, refuseDecision, type RunCommandSession } from "./run-command-send.js";
import { matchesDecision, type RunDecisionFacts } from "./run-decision-match.js";

export type RunWiringConfirm = (pending: PendingCommand, onConfirmed: () => void) => void;

export interface DecisionAnswerContext {
  readonly session: RunCommandSession;
  readonly binding: DashboardCommandBinding;
  readonly facts: RunDecisionFacts;
  readonly detail: RunDetailWire;
  readonly workflowLabel: string;
  readonly confirm: RunWiringConfirm | undefined;
  readonly preparing: RefObject<boolean>;
}

export interface PickedOption { readonly picked: DecisionOptionWire; readonly answer: LogDecisionAnswer }
type ServedOptions = Pick<RunDecisionWire, "options"> | undefined;
export type ComposeExtras = Omit<CommandContext, "actorId" | "source" | "requestedAt">;

export function servedOption(decision: ServedOptions, { picked, answer }: PickedOption): DecisionOptionWire | undefined {
  const option = decision?.options.find(candidate => candidate.id === picked.id);
  return option !== undefined && decisionAnswerValid(option, answer) ? option : undefined;
}

export function actionOption(decision: ServedOptions, pick: PickedOption, actionKey?: string): DecisionOptionWire | undefined {
  const option = servedOption(decision, pick);
  return option?.send.via === "action" && (actionKey === undefined || option.send.actionKey === actionKey) ? option : undefined;
}

export function chosenAction(option: DecisionOptionWire | undefined, actions: readonly ActionDescriptorWire[]): CommandAction | undefined {
  const key = option?.send.via === "action" ? option.send.actionKey : undefined;
  return actions.find((action): action is CommandAction => action.key === key && action.kind === "command");
}

export function composeAnswer(
  session: RunCommandSession,
  binding: DashboardCommandBinding,
  action: CommandAction,
  extras: ComposeExtras & { expectedVersion?: number },
): DashboardCommandRequest | undefined {

  const { row } = session;
  const { expectedVersion = row.rowRevision, ...context } = extras;
  const composed = composeCommandRequest(action, { runId: row.runId, expectedVersion }, {
    ...context, actorId: binding.scope.actorId, source: "run-detail", requestedAt: binding.authority.now() });
  return composed.state === "ready" ? DashboardCommandRequestSchema.parse(composed.request) : undefined;
}

export function decisionEnvelope({ authority, scope }: DashboardCommandBinding, request: object): DashboardCommandRequest {
  return DashboardCommandRequestSchema.parse({ ...request, commandId: crypto.randomUUID(), requestedAt: authority.now(), requestedBy: scope.actorId, source: "run-detail" });
}

function transactionEvidence(write: RunDecisionFacts["parked"], number: string) {
  const detail = write?.ucpathFindings;
  const found = detail?.state === "found" ? detail : undefined;
  const index = found?.findings.rows.findIndex(row => row.transactionId === number) ?? -1;
  return JSON.stringify([write?.lastCheck?.commandId, index < 0 ? undefined : found?.authoritative, found?.findings.rows[index], found?.matches[index]]);
}

export function confirmAnswer(context: DecisionAnswerContext, action: PendingCommand["action"], envelope: DashboardCommandRequest, expectedVersion?: number): void {
  const { session: { row, live }, workflowLabel, confirm } = context;
  confirm?.({ action, target: { runId: row.runId, expectedVersion: expectedVersion ?? row.rowRevision }, subject: row.title, traceId: String(row.traceId),
    workflowLabel, source: "run-detail", commandId: envelope.commandId, requestedAt: envelope.requestedAt,
    triggerElement: document.activeElement instanceof HTMLElement ? document.activeElement : null },
  () => {
    const number = envelope.type === "answer-parked-write" ? envelope.payload.transactionId : undefined;
    if (number && transactionEvidence(context.facts.parked, number) !== transactionEvidence(live.current?.facts.parked, number)) return;
    dispatchIfDecisionCurrent(live, envelope);
  });
}

export function prepareCorrection({ session, binding, preparing }: DecisionAnswerContext, request: unknown, source: string, onPrepared: (envelope: DashboardCommandRequest) => void): void {
  const { launch, row, corrections, live } = session;
  if (launch === undefined || preparing.current) return;
  preparing.current = true;
  void launch.preview(request).then(plan => {
    const current = live.current;
    if (current === undefined || !ownsLiveRun(session)) return;
    const envelope = DashboardCommandRequestSchema.parse({ ...launch.prepareFinal(plan), source: "run-detail" });
    corrections?.set(row.runId, { envelope, sourceVersion: row.rowRevision, source, plan });
    if (current.answerable && matchesDecision(current.facts, envelope)) onPrepared(envelope);
  }).catch(() => {
    if (ownsLiveRun(session)) refuseDecision(binding, crypto.randomUUID());
  }).finally(() => { preparing.current = false; });
}
