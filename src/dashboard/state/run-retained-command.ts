import type { DashboardCommandRequest } from "../../rules/commands/commands.js";
import { sameAuthority } from "../app/commands/command-attempt.js";
import type { RetainedCommandAttempt } from "../app/commands/command-executor.js";
import { attemptUnresolved, commandAttemptView } from "../app/commands/command-outcome.js";
import { rootRetrySourceMatches, standaloneRetrySourceMatches } from "../app/commands/retry-source.js";
import type { DashboardCommandBinding } from "../app/dashboard-app-model.js";
import { runCommandState, type RunCommandAttempt, type RunCommandOwner } from "./run-command-model.js";
import { commandApplies, isStandaloneRetry, matchesDecision, type RunDecisionFacts } from "./run-decision-match.js";

const RUN_DECISION_TYPES: readonly string[] = ["recheck-write", "resolve-write-absent", "fail-read-back", "retry", "resolve-workbook-row", "resolve-workbook-reference-row"];
interface RetainedDecision { readonly attempt: RetainedCommandAttempt; readonly envelope: DashboardCommandRequest }

function decidesRun(envelope: DashboardCommandRequest, { row, corrections }: RunDecisionFacts): boolean {
  if (envelope.family === "start") return corrections?.get(row.runId)?.envelope.commandId === envelope.commandId;
  if (envelope.family === "run") return RUN_DECISION_TYPES.includes(envelope.type) && envelope.target.runId === row.runId;
  if (envelope.family === "worker-browser") return envelope.type === "check-parked-write" && envelope.target.runId === row.runId;
  return envelope.family === "gate" && envelope.target.runId === row.runId;
}

function retainedStandaloneSource(attempt: RetainedCommandAttempt, envelope: DashboardCommandRequest, facts: RunDecisionFacts): boolean {
  const source = attempt.scope.standaloneRetrySource, { detail, row, workflow } = facts;
  return source !== undefined && detail !== undefined && envelope.family === "run" && envelope.type === "retry"
    && standaloneRetrySourceMatches(source, detail, envelope.target, workflow) && rootRetrySourceMatches(row, detail, envelope.target);
}

export function newestDecision(binding: DashboardCommandBinding | undefined, facts: RunDecisionFacts): RetainedDecision | undefined {
  if (binding === undefined) return undefined;
  const { scope } = binding;
  return binding.executor.retainedAttempts().flatMap((attempt): RetainedDecision[] => {
    const { request } = attempt;
    if ("targets" in request || request.requestedBy !== scope.actorId || !sameAuthority(attempt.scope, scope)) return [];
    if (attempt.scope.dayRequest !== scope.dayRequest && !retainedStandaloneSource(attempt, request, facts)) return [];
    return decidesRun(request, facts) ? [{ attempt, envelope: request }] : [];
  }).at(-1);
}

export function retainedDecision(newest: RetainedDecision | undefined, facts: RunDecisionFacts): Omit<RunCommandAttempt, "owner"> | undefined {
  if (newest === undefined) return undefined;
  const { attempt, envelope } = newest, { outcome } = attempt;
  const view = commandAttemptView(attempt);
  const confirmedRetry = outcome?.kind === "confirmed" && retainedStandaloneSource(attempt, envelope, facts);
  const kept = attemptUnresolved(attempt) || confirmedRetry || outcome !== undefined
    && (view.view !== "landed" || envelope.family === "start" || isStandaloneRetry(facts, envelope)) && matchesDecision(facts, envelope);
  const feedback = confirmedRetry ? "Decision confirmed" : outcome !== undefined && "feedback" in outcome ? outcome.feedback.text : undefined;
  return kept ? { envelope, state: runCommandState(view), feedback } : undefined;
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
