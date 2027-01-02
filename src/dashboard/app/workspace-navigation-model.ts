import { useCallback } from "react";
import { usePersonPreferences } from "../lib/person-preferences.js";
import { DUO_SECURITY_TARGET } from "../surfaces/settings/preflight/preflight-remedy-model.js";
import { DASHBOARD_MAIN_REGION_ID } from "../surfaces/settings/settings-model.js";
import { queueMemberSelection } from "../surfaces/queue/queue-members-model.js";
import type { QueueHandlers } from "../surfaces/queue/queue.js";
import { sameRerun, useRunLaunch } from "../surfaces/run-start/run-launch-model.js";
import { useDashboardNavigation } from "./navigation/navigation-model.js";
import { routeForCrossDateSearchResult, routeWithoutTakeovers, type AppRouteState } from "./navigation/url-state.js";
import type { WorkspaceDay } from "./workspace-day-model.js";
import type { ShowToast, WorkspaceNavigationInput } from "./workspace-input.js";
import { useRunAside } from "./workspace-run-aside-model.js";

export type WorkspaceNavigation = ReturnType<typeof useWorkspaceNavigation>;
export type WorkspaceLaunch = ReturnType<typeof useWorkspaceLaunch>;

const ASIDE_RUN_NOTICE = {
  tone: "info" as const,
  title: "Finish or close the run you started first",
  key: "run-aside-finish-first",
};

export function sectionView({ settings, view }: AppRouteState, next: string): AppRouteState["view"] {
  if (next === "activity" && view) return { ...view, activityPeriods: undefined, activityOrigin: undefined, activityBrowse: undefined, activityFilters: undefined };
  if (settings === next) return view;
  if (next === "records" && view?.dailyRecords) return { ...view, dailyRecords: undefined };
  return next === "spreadsheets" && view?.spreadsheet ? { ...view, spreadsheet: undefined } : view;
}

export function settingsArrival(route: AppRouteState, revealed: boolean) {
  const linkedDuo = route.settings === "account" && route.settingsTarget === DUO_SECURITY_TARGET;
  const pending = linkedDuo && !revealed;
  return { pending, searchTarget: pending ? undefined : route.settingsTarget, backToRun: !pending && route.settingsFrom === "run" };
}

function launchRoute(route: AppRouteState, workflowId: string): AppRouteState {
  return { ...route, view: { ...route.view, launchServed: workflowId, launchWorkflow: undefined, launchSource: undefined, launchStage: "Input", launchCustomize: false } };
}

export function useWorkspaceLaunch({ route, setRoute }: WorkspaceNavigationInput, epoch: object, activeWorkflowId: string, toast: ShowToast) {
  const controller = useRunLaunch(route.start, DASHBOARD_MAIN_REGION_ID, epoch, route.settings !== undefined);
  const { open, openStart: openServed, openRerun: openServedRerun, rerunInOneClick, rerunSource } = controller;
  const aside = useRunAside(open, activeWorkflowId);
  const { active: setAside, resume, panelWorkflowId } = aside;
  const asideWorkflowId = route.view?.launchServed ?? panelWorkflowId;
  const openStartFor = useCallback((workflowId: string) => {
    if (setAside) {
      resume();
      if (rerunSource !== undefined || workflowId !== asideWorkflowId) toast(ASIDE_RUN_NOTICE);
      return;
    }
    if (rerunInOneClick) return;
    setRoute(current => launchRoute(current, workflowId));
    openServed();
  }, [openServed, rerunInOneClick, rerunSource, setRoute, setAside, resume, asideWorkflowId, toast]);
  const openStart = useCallback(() => openStartFor(activeWorkflowId), [openStartFor, activeWorkflowId]);
  const openRerun = useCallback<typeof openServedRerun>((source, text, inOneClick) => {
    if (setAside) {
      resume();
      if (!sameRerun(rerunSource, source)) toast(ASIDE_RUN_NOTICE);
      return;
    }
    openServedRerun(source, text, inOneClick);
  }, [openServedRerun, rerunSource, setAside, resume, toast]);
  return { controller: { ...controller, openRerun }, openStart, openStartFor, aside };
}

export function useWorkspaceNavigation({ route, setRoute, onPopstateRef, nativeHistory }: WorkspaceNavigationInput, { day, served }: WorkspaceDay, activeWorkflowId: string, showingDuoSetup: boolean) {
  const workflow = usePersonPreferences().state === "loading" ? undefined : activeWorkflowId;
  const { leaveSettings, onSettingsExitGuardChange, popstateRevision } = useDashboardNavigation({ route, onPopstateRef, nativeHistory, showingDuoSetup, workflow });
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
  const openSettings = useCallback((section = "", settingsTarget?: string, spreadsheet?: string): void => {
    setRoute(current => ({ ...routeWithoutTakeovers(current), archiveBrowse: current.archiveBrowse, archiveBrowseInvalid: current.archiveBrowseInvalid,
      settingsFrom: current.settingsFrom, settings: section, settingsTarget, view: spreadsheet === undefined ? sectionView(current, section) : { ...current.view, spreadsheet } }));
  }, [setRoute]);
  return { leaveSettings, onSettingsExitGuardChange, popstateRevision, openRunAt, selectRun, openQueueMember, openSettings };
}
