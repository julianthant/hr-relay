import { useCallback } from "react";
import { DASHBOARD_MAIN_REGION_ID } from "../surfaces/settings/settings-model.js";
import { queueMemberSelection } from "../surfaces/queue/queue-members-model.js";
import type { QueueHandlers } from "../surfaces/queue/queue.js";
import { useRunLaunch } from "../surfaces/run-start/run-launch-model.js";
import { useDashboardNavigation } from "./navigation/navigation-model.js";
import { routeForCrossDateSearchResult, routeWithoutTakeovers, type AppRouteState } from "./navigation/url-state.js";
import type { WorkspaceDay } from "./workspace-day-model.js";
import type { WorkspaceNavigationInput } from "./workspace-input.js";

export type WorkspaceNavigation = ReturnType<typeof useWorkspaceNavigation>;
export type WorkspaceLaunch = ReturnType<typeof useWorkspaceLaunch>;

function launchRoute(route: AppRouteState, workflowId: string): AppRouteState {
  return { ...route, view: { ...route.view, launchServed: workflowId, launchWorkflow: undefined, launchSource: undefined, launchStage: "Input", launchCustomize: false } };
}

export function useWorkspaceLaunch({ route, setRoute }: WorkspaceNavigationInput, epoch: object, activeWorkflowId: string) {
  const controller = useRunLaunch(route.start, DASHBOARD_MAIN_REGION_ID, epoch, route.settings !== undefined);
  const { openStart: openServed, rerunInOneClick } = controller;
  const openStartFor = useCallback((workflowId: string) => {
    if (rerunInOneClick) return;
    setRoute(current => launchRoute(current, workflowId));
    openServed();
  }, [openServed, rerunInOneClick, setRoute]);
  const openStart = useCallback(() => openStartFor(activeWorkflowId), [openStartFor, activeWorkflowId]);
  return { controller, openStart, openStartFor };
}

export function useWorkspaceNavigation({ route, setRoute, onPopstateRef, nativeHistory }: WorkspaceNavigationInput, { day, served }: WorkspaceDay) {
  const { leaveSettings, onSettingsExitGuardChange, popstateRevision } = useDashboardNavigation({ route, onPopstateRef, nativeHistory });
  const openRunAt = useCallback((runId: string, partitionDay: string, section = "logs") => {
    leaveSettings(() => setRoute(current => {
      const next = routeForCrossDateSearchResult(current, { runId, partitionDay });
      return { ...next, section, view: { ...next.view, queueMember: undefined } };
    }));
  }, [setRoute, leaveSettings]);
  const selectRun = useCallback((runId: string, partitionDay = day) => openRunAt(runId, partitionDay), [openRunAt, day]);
  const openQueueMember = useCallback<NonNullable<QueueHandlers["onOpenMember"]>>(member => {
    const { target } = member;
    const partitionDay = served?.queueSurfaces.some(row => row.runId === target.runId) ? day : target.partitionDay;
    leaveSettings(() => setRoute(current => {
      const next = routeForCrossDateSearchResult(current, { runId: target.runId, partitionDay });
      return { ...next, section: target.section, view: { ...next.view, queueMember: queueMemberSelection(member) } };
    }));
  }, [setRoute, day, served, leaveSettings]);
  const openSettings = useCallback((section = "", settingsTarget?: string): void => {
    setRoute(current => ({ ...routeWithoutTakeovers(current), archiveBrowse: current.archiveBrowse, archiveBrowseInvalid: current.archiveBrowseInvalid,
      settingsFrom: current.settingsFrom, settings: section, settingsTarget }));
  }, [setRoute]);
  return { leaveSettings, onSettingsExitGuardChange, popstateRevision, openRunAt, selectRun, openQueueMember, openSettings };
}
