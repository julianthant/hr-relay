import type { RunDetailWire } from "../../models/dashboard/run-detail.js";
import type { DashboardCommandRequest } from "../../rules/commands/commands.js";
import type { RetainedCommandAttempt } from "../app/commands/command-executor.js";
import { attemptUnresolved, commandAttemptView } from "../app/commands/command-outcome.js";
import type { DashboardCommandBinding } from "../app/dashboard-app-model.js";
import { runCommandState, type RunCommandAttempt, type RunCommandOwner } from "./run-command-model.js";
import { commandApplies, matchesDecision, type RunDecisionFacts } from "./run-decision-match.js";

const RUN_DECISION_TYPES: readonly string[] = ["answer-parked-write", "recheck-write", "resolve-write-absent", "fail-read-back", "retry", "resolve-workbook-row", "resolve-workbook-reference-row"];
interface RetainedDecision { readonly attempt: RetainedCommandAttempt; readonly envelope: DashboardCommandRequest }

function decidesRun(envelope: DashboardCommandRequest, { row, corrections }: RunDecisionFacts): boolean {
  if (envelope.family === "start") return corrections?.get(row.runId)?.envelope.commandId === envelope.commandId;
  if (envelope.family === "run") return RUN_DECISION_TYPES.includes(envelope.type) && envelope.target.runId === row.runId;
  if (envelope.family === "worker-browser") return envelope.type === "check-parked-write" && envelope.target.runId === row.runId;
  return envelope.family === "gate" && envelope.target.runId === row.runId;
}

export function newestDecision(binding: DashboardCommandBinding | undefined, facts: RunDecisionFacts): RetainedDecision | undefined {
  if (binding === undefined) return undefined;
  const { scope } = binding;
  return binding.executor.retainedAttempts().flatMap((attempt): RetainedDecision[] => {
    const { request } = attempt;
    if ("targets" in request || request.requestedBy !== scope.actorId || attempt.scope.client !== scope.client
      || attempt.scope.authority !== scope.authority || attempt.scope.dayRequest !== scope.dayRequest) return [];
    return decidesRun(request, facts) ? [{ attempt, envelope: request }] : [];
  }).at(-1);
}

export function retainedDecision(newest: RetainedDecision | undefined, facts: RunDecisionFacts): Omit<RunCommandAttempt, "owner"> | undefined {
  if (newest === undefined) return undefined;
  const { attempt, envelope } = newest, { outcome } = attempt;
  const view = commandAttemptView(attempt);
  const kept = attemptUnresolved(attempt) || outcome !== undefined && (view.view !== "landed" || envelope.family === "start") && matchesDecision(facts, envelope);
  return kept ? { envelope, state: runCommandState(view), replaying: view.view === "pending" && outcome !== undefined,
    feedback: outcome !== undefined && "feedback" in outcome ? outcome.feedback.text : undefined } : undefined;
}

export function confirmRetainedSave(binding: DashboardCommandBinding | undefined, shown: RunCommandAttempt | undefined, detail: RunDetailWire | undefined): RunCommandAttempt | undefined {
  if (binding === undefined || shown?.state !== "uncertain" || detail?.cancelledSaveSettlement?.commandId !== shown.envelope.commandId) return undefined;
  return binding.executor.confirmCancelledSave(detail, binding.scope)
    ? { owner: shown.owner, envelope: shown.envelope, state: "settled" } : undefined;
}

function sampleRefused(newest: RetainedDecision | undefined): boolean {
  const outcome = newest?.attempt.outcome;
  return outcome?.kind === "refused" && outcome.feedback.code === "SAMPLE_RUN_REFUSED";
}

interface CommandCandidates {
  readonly owner: RunCommandOwner;
  readonly command: RunCommandAttempt | undefined;
  readonly retained: RunCommandAttempt | undefined;
  readonly newest: RetainedDecision | undefined;
}

export function shownCommand({ owner, command, retained, newest }: CommandCandidates, facts: RunDecisionFacts): RunCommandAttempt | undefined {
  const newestId = newest?.envelope.commandId;
  const own = command?.owner === owner && commandApplies(facts, command)
    && (command.state !== "refused" || newestId === undefined || newestId === command.envelope.commandId);
  const visible = own ? command : retained;
  return sampleRefused(newest) && visible?.envelope.commandId === newestId ? undefined : visible;
}
