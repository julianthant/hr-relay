import { useContext, useState } from "react";
import { useAssistantOpen } from "../surfaces/shell/assistant-launcher-model.js";
import { useTakeoverCloseFocus } from "./navigation/takeover-focus-model.js";
import { activeTakeover, type AppRouteState } from "./navigation/url-state.js";
import { useViewState } from "./navigation/view-route-model.js";
import { FirstScreenRevealedContext } from "./startup/first-screen.js";
import { useWorkspaceBase } from "./workspace-base-model.js";
import type { WorkspaceCatalog } from "./workspace-catalog-model.js";
import { priorityUnread } from "./workspace-inbox-model.js";
import type { WorkspaceInput } from "./workspace-input.js";
import { useWorkspaceOpening } from "./workspace-opening-model.js";
import { commandRecoveryEntries } from "./workspace-recovery-model.js";
import { pageName, useDialogPreload, usePreflightAttention, useWindowSignals } from "./workspace-signals-model.js";

export type Workspace = ReturnType<typeof useWorkspace>;

function destinationProblem({ start, view }: AppRouteState, { startWorkflows }: WorkspaceCatalog): string | undefined {
  if (!start) return undefined;
  if (view?.launchWorkflow) return "This launch workflow is not registered.";
  return view?.launchServed && !startWorkflows.some(flow => flow.workflowId === view.launchServed) ? "This launch workflow is not served." : undefined;
}

export function useWorkspace(input: WorkspaceInput) {
  const revealed = useContext(FirstScreenRevealedContext);
  useDialogPreload(revealed);
  const base = useWorkspaceBase(input);
  const { route, setRoute, catalog, dayView, rows, workflow, commandScope, commands, toast } = base;
  const entries = commandRecoveryEntries(commandScope.executor.retainedAttempts(), { scope: commandScope.scope, labels: commands.labels, rows: dayView.served?.queueSurfaces });
  const recovery = catalog.harness?.unknownCommand === undefined ? entries : [...entries, catalog.harness.unknownCommand];
  const opening = useWorkspaceOpening(base, input.queueView, recovery);
  const takeover = activeTakeover(route);
  const closeTakeoverTo = useTakeoverCloseFocus(takeover, setRoute);
  const [sessionsOpen, setSessionsOpen] = useViewState("sessions", false);
  const [logoutOpen, setLogoutOpen] = useState(false);
  const assistantIsOpen = useAssistantOpen();
  usePreflightAttention(commandScope.client, toast);
  useWindowSignals(pageName(takeover, route, catalog.workflows.find(flow => flow.id === rows.activeWorkflowId)?.label), priorityUnread(opening.inbox));
  return { ...base, ...opening, revealed, recovery, takeover, closeTakeoverTo, sessionsOpen, setSessionsOpen, logoutOpen, setLogoutOpen, assistantIsOpen,
    pageCovered: takeover !== "none" && takeover !== "intake", activeLabel: workflow.labelOf(rows.activeWorkflowId), queueView: input.queueView,
    destinationProblem: destinationProblem(route, catalog), ready: !catalog.servesRuns || !dayView.loading };
}
