import { useCallback, useRef, useState } from "react";
import type { ActionDescriptorWire } from "../../models/dashboard/actions.js";
import { RerunValuesRequestSchema } from "../../models/dashboard/rerun-values.js";
import { WorkflowBatchCommandRequestSchema } from "../../rules/commands/commands.js";
import type { RunWiringConfirm } from "../state/run-wiring-adapter.js";
import type { QueueBatch } from "../surfaces/queue/queue-batches-model.js";
import { partition } from "../surfaces/queue/queue-items-model.js";
import { cardTitle, soloMember } from "../surfaces/queue/queue-members-fold-model.js";
import { queueRenameDraft, type QueueSurfaceWire } from "../surfaces/queue/queue-model.js";
import type { PendingRename } from "../surfaces/run-detail/identity/run-identity.js";
import type { ActionTarget, PendingCommand } from "../surfaces/shared/actions/actions.js";
import type { CommandAction } from "./commands/command-dispatch.js";
import type { CommandExecutionScope } from "./commands/command-executor.js";
import { attemptUnresolved } from "./commands/command-outcome.js";
import { currentCommandConfirmation } from "./dashboard-app-model.js";
import type { WorkspaceScope } from "./workspace-command-scope-model.js";
import type { WorkspaceDay } from "./workspace-day-model.js";
import type { ShowToast } from "./workspace-input.js";
import { toastSentence } from "../ds/primitives/toast-model.js";
import type { WorkspaceLaunch, WorkspaceNavigation } from "./workspace-navigation-model.js";
import type { WorkspaceRows } from "./workspace-rows-model.js";
import { STILL_UNCONFIRMED, commandRefusedToast, unresolvedRunCommand, type WorkspaceCommands } from "./workspace-shell-command-model.js";
import type { WorkspaceWorkflow } from "./workspace-workflow-model.js";

function shownName(served: WorkspaceDay["served"], surface: QueueSurfaceWire): string {
  if (surface.surfaceKind !== "operation") return cardTitle(surface, undefined);
  const { membersOf } = partition(served?.queueSurfaces ?? []);
  return cardTitle(surface, soloMember(surface, membersOf.get(surface.runId) ?? [], membersOf));
}

export function rerunSourceName(served: WorkspaceDay["served"], source: WorkspaceLaunch["controller"]["rerunSource"]): string | undefined {
  if (source === undefined) return undefined;
  const row = rowOf(served, source.runId);
  if (row === undefined || Number(row.rowRevision) !== source.expectedVersion) return undefined;
  if (source.traceId !== undefined && source.traceId !== String(row.traceId)) return undefined;
  const name = shownName(served, row);
  return name === QUEUED_EVENT_TITLE ? undefined : name;
}

type RunActionInput = Readonly<{ commandScope: WorkspaceScope; commands: WorkspaceCommands; dayView: WorkspaceDay; rows: WorkspaceRows; workflow: WorkspaceWorkflow;
  navigation: WorkspaceNavigation; launch: WorkspaceLaunch; toast: ShowToast }>;
type CommandSource = "queue" | "run-detail";
type ScopedCommand = PendingCommand & { readonly scope: CommandExecutionScope; readonly onConfirmed?: () => void };
type ScopedRename = PendingRename & { readonly scope: CommandExecutionScope };
type NavigationAction = Extract<ActionDescriptorWire, { kind: "navigation" }>;

const QUEUED_EVENT_TITLE = "Run queued";
const RUN_NOT_SHOWN = Object.freeze({ tone: "danger", title: "Open the day that run is on to rename it" } as const);

const rowOf = (served: WorkspaceDay["served"], runId: string): QueueSurfaceWire | undefined => served?.queueSurfaces.find(row => String(row.runId) === runId);

export function useCommandConfirmation({ commandScope: { scope, currentScope }, commands: { dispatch } }: Pick<RunActionInput, "commandScope" | "commands">) {
  const [command, setCommand] = useState<ScopedCommand | null>(null);
  const [rename, setRename] = useState<ScopedRename | null>(null);
  if (command !== null && command.scope !== scope) setCommand(null);
  if (rename !== null && rename.scope !== scope) setRename(null);
  const pending = useRef({ command, rename });
  pending.current = { command, rename };
  const confirmDecision = useCallback<RunWiringConfirm>((decision, onConfirmed) => {
    if (currentScope.current === scope && scope.readOnlyReason === undefined) setCommand({ ...decision, scope, onConfirmed });
  }, [currentScope, scope]);
  const confirmCommand = (confirmed: PendingCommand): void => {
    const current = pending.current.command;
    if (currentScope.current?.readOnlyReason !== undefined || !currentCommandConfirmation(currentScope.current, current, confirmed)) return;
    pending.current.command = null;
    setCommand(null);
    if (current?.onConfirmed !== undefined) { current.onConfirmed(); return; }
    const { action, target, source, commandId, requestedAt } = confirmed;
    void dispatch(action, target, { source, commandId, requestedAt });
  };
  const confirmRename = (confirmed: PendingRename, renameAnswer: string): void => {
    if (currentScope.current?.readOnlyReason !== undefined || !currentCommandConfirmation(currentScope.current, pending.current.rename, confirmed)) return;
    pending.current.rename = null;
    setRename(null);
    const { action, target, source, commandId, requestedAt } = confirmed;
    void dispatch(action, target, { renameAnswer, source, commandId, requestedAt });
  };
  return { command, rename, setCommand, setRename, confirmDecision, confirmCommand, confirmRename };
}

function useNavigationAction(
  served: WorkspaceDay["served"], selectRun: WorkspaceNavigation["selectRun"],
  { controller: { openRerun, rerunInOneClick }, aside: { active: setAside } }: WorkspaceLaunch, toast: ShowToast) {
  return useCallback(({ navigate }: NavigationAction, target: ActionTarget): void => {
    if (navigate.kind !== "rerun") {
      if (navigate.runId !== undefined) selectRun(navigate.runId);
      return;
    }
    if (rerunInOneClick && !setAside) {
      toast({ tone: "info", title: "Still queuing the last rerun" });
      return;
    }
    const row = rowOf(served, target.runId);
    openRerun({ ...RerunValuesRequestSchema.parse({ runId: target.runId, expectedVersion: navigate.expectedVersion }),
      ...(row === undefined ? {} : { traceId: String(row.traceId) }) }, undefined, row?.status === "done");
  }, [served, selectRun, openRerun, rerunInOneClick, setAside, toast]);
}

function useConfirmRequest({ commandScope, dayView: { served, clock }, rows, workflow, toast }: RunActionInput, { setCommand, setRename }: ReturnType<typeof useCommandConfirmation>) {
  const { executor, scope, currentScope } = commandScope, { labelOf } = workflow, { activeWorkflowId } = rows;
  return useCallback((action: CommandAction, target: ActionTarget, source: CommandSource): void => {
    if (currentScope.current !== scope) return;
    const surface = rowOf(served, target.runId);
    if (action.command === "rename" && surface === undefined) {
      toast(RUN_NOT_SHOWN);
      return;
    }
    if (unresolvedRunCommand(executor.retainedAttempts(), scope.actorId, target.runId, action.command) !== undefined) {
      toast(STILL_UNCONFIRMED);
      return;
    }
    const requestedAt = clock.now();
    const request = { scope, action, target, source, commandId: crypto.randomUUID(), requestedAt,
      triggerElement: document.activeElement instanceof HTMLElement ? document.activeElement : null };
    if (action.command === "rename" && surface !== undefined) {
      setRename({ ...request, surface, nowIso: requestedAt });
      return;
    }
    setCommand({ ...request, subject: surface === undefined ? `run ${target.runId}` : shownName(served, surface), traceId: surface?.traceId ?? target.runId,
      workflowLabel: labelOf(String(surface?.workflowId ?? activeWorkflowId)) });
  }, [executor, scope, currentScope, served, clock, labelOf, activeWorkflowId, toast, setCommand, setRename]);
}

function useBatchGrouping({ executor, scope: { actorId } }: WorkspaceScope, execute: WorkspaceCommands["execute"], clock: WorkspaceDay["clock"], toast: ShowToast) {
  return useCallback(async (batch: QueueBatch, groupInQueue: boolean): Promise<void> => {
    const retained = executor.retainedAttempts().find(attempt => attempt.scope.actorId === actorId && attemptUnresolved(attempt)
      && !("targets" in attempt.request) && attempt.request.family === "workflow-batch" && attempt.request.target.batchId === batch.id);
    if (retained !== undefined) {
      toast(STILL_UNCONFIRMED);
      return;
    }
    const request = WorkflowBatchCommandRequestSchema.parse({ commandId: crypto.randomUUID(), requestedAt: clock.now(),
      requestedBy: actorId, source: "dashboard", family: "workflow-batch", type: "set-batch-grouping",
      target: { batchId: batch.id, expectedVersion: batch.version }, payload: { groupInQueue } });
    await execute(request, "Queue grouping");
  }, [actorId, clock, execute, executor, toast]);
}

function useTitleRename(served: WorkspaceDay["served"], dispatch: WorkspaceCommands["dispatch"], toast: ShowToast) {
  return useCallback((runId: string, name: string): void => {
    const surface = rowOf(served, runId);
    if (surface === undefined) {
      toast(RUN_NOT_SHOWN);
      return;
    }
    const renameAnswer = queueRenameDraft(surface, name);
    if (renameAnswer === undefined) return;
    const action = surface.actions.find((entry): entry is CommandAction => entry.kind === "command" && entry.command === "rename");
    if (action === undefined) {
      toast(commandRefusedToast("COMMAND_REFUSED"));
      return;
    }
    void dispatch(action, { runId: surface.runId, expectedVersion: action.expectedVersion }, { renameAnswer, source: "queue" });
  }, [served, dispatch, toast]);
}

export function useRunActions(input: RunActionInput, confirmation: ReturnType<typeof useCommandConfirmation>) {
  const { commandScope, commands: { dispatch, execute }, dayView: { served, clock }, rows: { selectedRow }, toast } = input;
  const { readOnlyReason } = commandScope.scope;
  const navigate = useNavigationAction(served, input.navigation.selectRun, input.launch, toast);
  const requestConfirmation = useConfirmRequest(input, confirmation);
  const setBatchGrouping = useBatchGrouping(commandScope, execute, clock, toast);
  const renameTitle = useTitleRename(served, dispatch, toast);
  const run = useCallback((action: ActionDescriptorWire, target: ActionTarget, source: CommandSource): Promise<void | boolean> | void => {
    if (action.kind === "navigation") return navigate(action, target);
    if (readOnlyReason !== undefined) {
      toast({ tone: "warning", title: toastSentence(readOnlyReason, "This dashboard is read-only") });
      return;
    }
    if (action.command === "rename" || action.confirm !== undefined) return requestConfirmation(action, target, source);
    return dispatch(action, target, { source });
  }, [navigate, requestConfirmation, dispatch, readOnlyReason, toast]);
  const runQueueAction = useCallback((action: ActionDescriptorWire, target: ActionTarget) => run(action, target, "queue"), [run]);
  const freshRunId = selectedRow?.runId;
  const runLogAction = useCallback((action: ActionDescriptorWire, target: ActionTarget) => {
    if (action.kind === "command" && (freshRunId === undefined || String(freshRunId) !== target.runId)) return;
    return run(action, target, "run-detail");
  }, [run, freshRunId]);
  return { runQueueAction, logAction: selectedRow === undefined ? undefined : runLogAction, setBatchGrouping, renameTitle: readOnlyReason === undefined ? renameTitle : undefined };
}
