import { useCallback, useRef, useState, type RefObject } from "react";
import type { DashboardCommandRequest } from "../../rules/commands/commands.js";
import { safeParseCommand } from "../../rules/commands/parse-command.js";
import { formatTime } from "../lib/date-format.js";
import { createPause, ROW_REVISION_WAIT_MS } from "../state/row-wait.js";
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

export const STILL_UNCONFIRMED = Object.freeze({ tone: "warning", key: "command-unconfirmed", title: "The earlier request has no result yet" } as const);

export function commandRefusedToast(code: "COMMAND_REFUSED" | "COMMAND_DISPATCH_FAILED") {
  return { tone: "danger" as const, title: code === "COMMAND_REFUSED" ? "Relay refused this action" : "Could not send this action" };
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

function useCancelRefresh({ commandScope, dayView }: ShellCommandInput) {
  const { scope, currentScope } = commandScope;
  const { queueRowRevision, subscribeQueueRows, refresh } = dayView.state;
  return useCallback((request: DashboardCommandRequest) => {
    if (request.family !== "run" || request.type !== "cancel") return;
    const { runId, expectedVersion } = request.target;
    const behind = () => {
      const revision = queueRowRevision(runId);
      return currentScope.current === scope && revision !== undefined && revision <= expectedVersion;
    };
    if (!behind()) return;
    const wait = createPause(ROW_REVISION_WAIT_MS);
    wait.start(() => {
      unsubscribe();
      if (behind()) refresh();
    });
    const unsubscribe = subscribeQueueRows(signal => {
      if (signal === "retired") wait.stop();
      else if (!behind()) {
        wait.stop();
        unsubscribe();
      }
    });
  }, [scope, currentScope, queueRowRevision, subscribeQueueRows, refresh]);
}

function useShellExecution(input: ShellCommandInput, recordRefusal: ReturnType<typeof useRefusalFeed>["recordRefusal"]) {
  const { routeRef, setRoute } = input, { client, executor, scope, feedback } = input.commandScope;
  const refreshAfterCancel = useCancelRefresh(input);
  const labels = useRef(new Map<string, string>());
  const { refreshRecovery } = input.commandScope;
  const execute = useCallback(async (request: DashboardCommandRequest, label: string): Promise<boolean> => {
    if (!labels.current.has(request.commandId)) labels.current.set(request.commandId, label);
    let confirmed = false;
    const options: CommandExecutionOptions = {
      scope,
      readback: (child, reply) => {
        const dayRequest = executor.retainedAttempts().find(attempt => attempt.request.commandId === request.commandId)?.scope.dayRequest;
        if (dayRequest === undefined || !("day" in dayRequest) || typeof dayRequest.day !== "string") return Promise.resolve({ state: "mismatch", evidence: dayRequest });
        return verifyShellCommandEffect(client, dayRequest.day, child, reply);
      },
      publish: outcome => {
        confirmed = outcome.kind === "confirmed";
        refreshRecovery();
        feedback(outcome);
        if (outcome.kind !== "confirmed") recordRefusal(request, label, outcome);
        else if (closesDeletedRun(request, outcome, routeRef.current.run)) setRoute({ ...routeRef.current, run: undefined, section: undefined });
      },
    };
    const execution = executor.execute(request, options);
    refreshRecovery();
    await execution;
    if (confirmed) refreshAfterCancel(request);
    return confirmed;
  }, [scope, feedback, executor, client, recordRefusal, routeRef, setRoute, refreshAfterCancel, refreshRecovery]);
  return { execute, labels: labels.current };
}

export function useWorkspaceCommands(input: ShellCommandInput) {
  const { toast } = input, { executor, scope: { actorId } } = input.commandScope, { clock, served } = input.dayView;
  const { commandResults, recordRefusal, consumeResult } = useRefusalFeed(input);
  const { execute, labels } = useShellExecution(input, recordRefusal);
  const dispatch = useCallback((action: CommandAction, target: ActionTarget, answers: DispatchAnswers = {}): Promise<boolean | void> => {
    if (unresolvedRunCommand(executor.retainedAttempts(), actorId, target.runId, action.command) !== undefined) {
      toast(STILL_UNCONFIRMED);
      return Promise.resolve();
    }
    const composed = composeCommandRequest(action, target, { actorId, source: answers.source ?? "queue",
      commandId: answers.commandId ?? crypto.randomUUID(), requestedAt: answers.requestedAt ?? clock.now(), renameAnswer: answers.renameAnswer,
      queueMemberRetry: action.key === "retry-member" ? served?.queueSurfaces.find(row => row.runId === target.runId) : undefined });
    if (composed.state === "refused") {
      toast(commandRefusedToast("COMMAND_REFUSED"));
      return Promise.resolve();
    }
    const request = safeParseCommand(composed.request);
    if (!request.success) {
      toast(commandRefusedToast("COMMAND_DISPATCH_FAILED"));
      return Promise.resolve();
    }
    return execute(request.data, action.label);
  }, [actorId, clock, served, executor, execute, toast]);
  return { execute, dispatch, labels, commandResults, consumeResult };
}
