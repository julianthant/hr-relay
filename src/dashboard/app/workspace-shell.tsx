import type { AssistantScreen } from "../../models/dashboard/assistant.js";
import { useMemo, type MouseEvent, type ReactNode } from "react";
import { dsLayer } from "../ds/theme/tokens.js";
import { SessionRailControls } from "../surfaces/sessions/session-rail-controls.js";
import { DASHBOARD_LOGS_REGION_ID, DASHBOARD_MAIN_REGION_ID } from "../surfaces/settings/settings-model.js";
import { PanelBoundary } from "../surfaces/shared/panel-boundary.js";
import { runDisplayId } from "../surfaces/shared/status/run-display-model.js";
import { HubShell } from "../surfaces/shell/hub-shell.js";
import { WorkspaceRail } from "../surfaces/shell/workspace-rail.js";
import { servesWorkflowRuns, storedRunWorkflowSource } from "./workflow-sources.js";
import type { Workspace } from "./workspace-model.js";

const SKIP_LINK = `${dsLayer.skipFocus} sr-only focus:not-sr-only focus:fixed focus:left-2 focus:top-2 focus:rounded-lg focus:bg-ui-panel focus:px-4 focus:py-2 focus:text-ui-primary focus:outline-2 focus:outline-ui-info`;

function SkipLink({ regionId, children }: { regionId: string; children: ReactNode }) {
  const skip = (event: MouseEvent): void => {
    event.preventDefault();
    const target = document.getElementById(regionId);
    if (!target) throw new Error("DASHBOARD_SKIP_TARGET_UNAVAILABLE");
    target.focus({ preventScroll: true });
  };
  return <a href={`#${regionId}`} onClick={skip} className={SKIP_LINK}>{children}</a>;
}

export function WorkspaceSkipLinks({ workspace: { takeover, route, rows, dayView } }: { workspace: Workspace }) {
  return <>
    <SkipLink regionId={takeover === "settings" ? "dashboard-settings-content" : DASHBOARD_MAIN_REGION_ID}>Skip to content</SkipLink>
    {takeover === "none" && route.run !== undefined && rows.logRow !== undefined && dayView.valid ? <SkipLink regionId={DASHBOARD_LOGS_REGION_ID}>Skip to run logs</SkipLink> : null}
  </>;
}

export function WorkspaceNavigationRail({ workspace }: { workspace: Workspace }) {
  const { catalog, rows, workflow, launch, navigation: { openSettings }, searchActions, sessionsOpen, setSessionsOpen } = workspace;
  const { select, servedCounts } = workflow;
  const { workflowCatalog, canStartRun } = catalog;
  const { activeWorkflowId } = rows;
  const { openStartFor } = launch;
  const profile = useMemo(() => ({
    onSettings: () => openSettings(),
    sessionControls: <SessionRailControls open={sessionsOpen} onOpenChange={setSessionsOpen} />,
  }), [openSettings, sessionsOpen, setSessionsOpen]);
  const rail = useMemo(() => ({
    workflows: workflowCatalog,
    counts: servedCounts,
    active: activeWorkflowId,
    onSelect: (id: string) => { select(id); },
    onStart: openStartFor,
    canStart: canStartRun,
  }), [workflowCatalog, servedCounts, activeWorkflowId, select, openStartFor, canStartRun]);
  const notificationScope = useMemo(() => ({ route: workspace.route, scope: workspace.commandScope.scope }),
    [workspace.route, workspace.commandScope.scope]);
  return <WorkspaceRail rail={rail} profile={profile} settingsOpen={workspace.pageCovered}
    notificationScope={notificationScope} inbox={workspace.inbox} onOpenNotification={workspace.openNotification}
    searchData={workspace.search} onSearch={searchActions.onSearch} onSearchAction={searchActions.onSearchAction} />;
}

function screenOf(workspace: Workspace): AssistantScreen | undefined {
  const { takeover, route, dayView, rows, launch } = workspace;
  if (takeover === "settings") return route.settings === "spreadsheets" ? "spreadsheets" : undefined;
  if (takeover === "activity") return "analytics";
  if (takeover === "explore") return "explorer";
  if (takeover !== "none") return undefined;
  if (launch.aside.active || launch.aside.drawn) return launch.aside.active && launch.aside.checks ? "run-checks" : undefined;
  if (route.run !== undefined && rows.logRow !== undefined && dayView.valid) return route.section === "review" ? undefined : "run-logs";
  return dayView.valid && route.run === undefined ? "queue" : undefined;
}

export function WorkspaceAssistant({ workspace }: { workspace: Workspace }) {
  const { rows: { selectedRow, activeWorkflowId }, catalog, commandScope, navigation, takeover, route, launch } = workspace;
  const { aside } = launch;
  const runDrawn = aside.active || aside.drawn;
  const runAside = useMemo(() => !runDrawn ? undefined : {
    active: aside.active, open: aside.ask, resume: aside.resume,
  }, [runDrawn, aside.active, aside.ask, aside.resume]);
  const servedSelected = selectedRow !== undefined && servesWorkflowRuns(storedRunWorkflowSource(selectedRow, catalog.composition.sources));
  const subjectRef = servedSelected ? `run_${selectedRow.runId}_${selectedRow.rowRevision}` : undefined;
  const runLabel = servedSelected ? runDisplayId(selectedRow.runId, selectedRow.traceId) : undefined;
  return <PanelBoundary resetKey={`${activeWorkflowId}:${workspace.assistantIsOpen}`} sentence="Couldn't open the assistant." className="fixed bottom-2 right-2 z-50">
    <HubShell subjectRef={subjectRef} runLabel={runLabel} screen={screenOf(workspace)} commands={commandScope.binding} authority={commandScope.epoch} onOpenSettings={navigation.openSettings}
      runAside={runAside}
      onOpenTarget={workspace.openAssistantTarget} settingsOpen={takeover === "archive" || takeover === "settings" && route.settings !== "spreadsheets"} />
  </PanelBoundary>;
}
