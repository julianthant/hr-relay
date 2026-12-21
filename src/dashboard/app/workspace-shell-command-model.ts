import { useCallback, useRef, useState, type RefObject } from "react";
import type { QueueSurfaceWire } from "../../models/dashboard/projection.js";
import { sameAuthority } from "./commands/command-attempt.js";
import { cancelledStandaloneRetryAction } from "./commands/retry-source.js";
import type { DashboardCommandRequest } from "../../rules/commands/commands.js";
import { safeParseCommand } from "../../rules/commands/parse-command.js";
import { createErrorCatalogFailure, formatErrorCatalogFailure } from "../../models/failures/error-catalog.js";
import { formatTime } from "../lib/date-format.js";
import { commandResultFeedEntry, type CommandResultFeedEntry } from "../surfaces/shared/actions/actions-model.js";
import type { ActionTarget } from "../surfaces/shared/actions/actions.js";
import { composeCommandRequest, verifyShellCommandEffect, type CommandAction } from "./commands/command-dispatch.js";
import type { CommandExecutionOptions, CommandOutcome, RetainedCommandAttempt } from "./commands/command-executor.js";
import { attemptUnresolved, commandAttemptView } from "./commands/command-outcome.js";
import { settleCommandResult } from "./commands/command-result.js";
import type { AppRouteState } from "./navigation/url-state.js";
import type { RouteSetter } from "./navigation/view-route-model.js";
import type { WorkspaceScope } from "./workspace-command-scope-model.js";
import type { WorkspaceDay } from "./workspace-day-model.js";
import type { ShowToast } from "./workspace-input.js";
import type { WorkspaceRows } from "./workspace-rows-model.js";
import type { WorkspaceWorkflow } from "./workspace-workflow-model.js";

type UnlandedOutcome = Exclude<CommandOutcome, { kind: "confirmed" }>;
type ShellCommandInput = Readonly<{ commandScope: WorkspaceScope; dayView: WorkspaceDay; rows: WorkspaceRows; workflow: WorkspaceWorkflow;
  routeRef: RefObject<AppRouteState>; setRoute: RouteSetter; toast: ShowToast; initialResults: readonly CommandResultFeedEntry[] }>;
type DispatchAnswers = Readonly<{ renameAnswer?: string; source?: "queue" | "run-detail"; commandId?: string; requestedAt?: string }>;
export type WorkspaceCommands = ReturnType<typeof useWorkspaceCommands>;

export const STILL_UNCONFIRMED = Object.freeze({ tone: "warning", key: "command-unconfirmed", title: "Still unconfirmed", description: "The earlier request has no result yet." } as const);

export function commandRefusedToast(code: "COMMAND_REFUSED" | "COMMAND_DISPATCH_FAILED") {
  return { tone: "danger" as const, title: "Command refused", description: formatErrorCatalogFailure(createErrorCatalogFailure(code, {})).text };
}

export function unresolvedRunCommand(attempts: readonly RetainedCommandAttempt[], actorId: string, runId: string, type: string): RetainedCommandAttempt | undefined {
  return attempts.find(attempt => attemptUnresolved(attempt) && attempt.scope.actorId === actorId && attempt.request.type === type
    && !("targets" in attempt.request) && (attempt.request.family === "run" || attempt.request.family === "gate") && attempt.request.target.runId === runId);
}

function useRefusalFeed({ dayView, rows, workflow, initialResults }: ShellCommandInput) {
  const [commandResults, setCommandResults] = useState<readonly CommandResultFeedEntry[]>(initialResults);
  const { served, day, clock } = dayView, { labelOf } = workflow, { activeWorkflowId } = rows;
  const recordRefusal = useCallback((request: DashboardCommandRequest, actionLabel: string, outcome: UnlandedOutcome): void => {
    if (request.family !== "run" && request.family !== "gate") return;
    const { reply } = outcome, { runId, expectedVersion } = request.target;
    if (commandAttemptView(outcome).view === "unknown" || reply === undefined || !("state" in reply) || !("commandId" in reply)) return;
    const settlement = settleCommandResult(reply);
    if (settlement.kind !== "refused") return;
    const surface = served?.queueSurfaces.find(row => row.runId === runId);
    const entry = commandResultFeedEntry({ settlement: { ...settlement, problem: outcome.feedback.text }, targetRunId: runId, partitionDay: day, expectedVersion,
      commandId: request.commandId, subject: surface?.title ?? `run ${runId}`, workflowLabel: labelOf(surface?.workflowId ?? activeWorkflowId),
      actionLabel, clock: formatTime(clock.now()), actorId: request.requestedBy });
    if (entry !== undefined) setCommandResults(previous => [entry, ...previous].slice(0, 4));
  }, [served, day, clock, labelOf, activeWorkflowId]);
  const consumeResult = useCallback((id: string) => setCommandResults(previous => previous.filter(entry => entry.id !== id)), []);
  return { commandResults, recordRefusal, consumeResult };
}

function closesDeletedRun(request: DashboardCommandRequest, outcome: CommandOutcome, runId: string | undefined): boolean {
  if (runId === undefined || request.family !== "run" || request.type !== "delete" || outcome.reply === undefined || !("affectedTargets" in outcome.reply)) return false;
  return outcome.reply.affectedTargets.some(target => target.family === "run" && target.runId === runId);
}

function useShellExecution(input: ShellCommandInput, recordRefusal: ReturnType<typeof useRefusalFeed>["recordRefusal"]) {
  const { routeRef, setRoute } = input, { client, executor, scope, feedback } = input.commandScope;
  const labels = useRef(new Map<string, string>());
  const [, refresh] = useState(0);
  const execute = useCallback(async (request: DashboardCommandRequest, label: string, standalone?: QueueSurfaceWire): Promise<boolean> => {
    if (!labels.current.has(request.commandId)) labels.current.set(request.commandId, label);
    let confirmed = false;
    const options: CommandExecutionOptions = {
      scope: standalone === undefined ? scope : { ...scope, standaloneRetrySource: standalone },
      readback: (child, reply) => {
        const dayRequest = executor.retainedAttempts().find(attempt => attempt.request.commandId === request.commandId)?.scope.dayRequest;
        if (dayRequest === undefined || !("day" in dayRequest) || typeof dayRequest.day !== "string") return Promise.resolve({ state: "mismatch", evidence: dayRequest });
        return verifyShellCommandEffect(client, standalone === undefined ? dayRequest.day : { day: dayRequest.day, standalone }, child, reply);
      },
      publish: outcome => {
        confirmed = outcome.kind === "confirmed";
        refresh(value => value + 1);
        feedback(outcome);
        if (outcome.kind !== "confirmed") recordRefusal(request, label, outcome);
        else if (closesDeletedRun(request, outcome, routeRef.current.run)) setRoute({ ...routeRef.current, run: undefined, section: undefined });
      },
    };
    const execution = executor.execute(request, options);
    refresh(value => value + 1);
    await execution;
    return confirmed;
  }, [scope, feedback, executor, client, recordRefusal, routeRef, setRoute]);
  return { execute, labels: labels.current };
}

function hasConfirmedStandaloneRetry(executor: WorkspaceScope["executor"], scope: WorkspaceScope["scope"], standalone: QueueSurfaceWire | undefined): boolean {
  return standalone !== undefined && executor.retainedAttempts().some(attempt => attempt.outcome?.kind === "confirmed"
    && sameAuthority(attempt.scope, scope) && attempt.scope.standaloneRetrySource?.runId === standalone.runId
    && attempt.scope.standaloneRetrySource?.rowRevision === standalone.rowRevision);
}

export function useWorkspaceCommands(input: ShellCommandInput) {
  const { toast } = input, { executor, scope } = input.commandScope, { clock, served } = input.dayView;
  const { actorId } = scope;
  const currentDay = useRef({ dayView: input.dayView, queueRows: input.rows.queueRows });
  currentDay.current = { dayView: input.dayView, queueRows: input.rows.queueRows };
  const { commandResults, recordRefusal, consumeResult } = useRefusalFeed(input);
  const { execute, labels } = useShellExecution(input, recordRefusal);
  const dispatch = useCallback((action: CommandAction, target: ActionTarget, answers: DispatchAnswers = {}): Promise<boolean | void> => {
    if (unresolvedRunCommand(executor.retainedAttempts(), actorId, target.runId, action.command) !== undefined) {
      toast(STILL_UNCONFIRMED);
      return Promise.resolve();
    }
    const active = currentDay.current;
    const row = active.queueRows.find(candidate => candidate.runId === target.runId);
    const standalone = action.key === "retry" && row !== undefined && cancelledStandaloneRetryAction(row, target) !== undefined
      && active.dayView.state.queueRowRevision(row.runId) === row.rowRevision ? row : undefined;
    if (hasConfirmedStandaloneRetry(executor, scope, standalone)) {
      toast(commandRefusedToast("COMMAND_REFUSED"));
      return Promise.resolve();
    }
    const composed = composeCommandRequest(action, target, { actorId, source: answers.source ?? "queue",
      commandId: answers.commandId ?? crypto.randomUUID(), requestedAt: answers.requestedAt ?? clock.now(), renameAnswer: answers.renameAnswer,
      cancelledStandaloneRetry: standalone, queueMemberRetry: action.key === "retry-member" ? served?.queueSurfaces.find(row => row.runId === target.runId) : undefined });
    if (composed.state === "refused") {
      toast(commandRefusedToast("COMMAND_REFUSED"));
      return Promise.resolve();
    }
    const request = safeParseCommand(composed.request);
    if (!request.success) {
      toast(commandRefusedToast("COMMAND_DISPATCH_FAILED"));
      return Promise.resolve();
    }
    return execute(request.data, action.label, standalone);
  }, [actorId, clock, served, executor, execute, scope, toast]);
  return { execute, dispatch, labels, commandResults, consumeResult };
}
