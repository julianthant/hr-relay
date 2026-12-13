import { useMemo, type MouseEvent, type ReactNode } from "react";
import { dsLayer } from "../ds/theme/tokens.js";
import { SessionRailControls } from "../surfaces/sessions/session-rail-controls.js";
import type { AccountPage } from "../surfaces/settings/account/account-settings.js";
import { DASHBOARD_LOGS_REGION_ID, DASHBOARD_MAIN_REGION_ID } from "../surfaces/settings/settings-model.js";
import { PanelBoundary } from "../surfaces/shared/panel-boundary.js";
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

export function WorkspaceNavigationRail({ workspace, accountPage }: { workspace: Workspace; accountPage: AccountPage | undefined }) {
  const { catalog, rows, workflow, launch, navigation: { openSettings }, searchActions, sessionsOpen, setSessionsOpen, setLogoutOpen } = workspace;
  const { select, servedCounts } = workflow;
  const { workflowCatalog, canStartRun } = catalog;
  const { activeWorkflowId } = rows;
  const { openStartFor } = launch;
  const profile = useMemo(() => ({
    account: accountPage === undefined ? undefined
      : { name: accountPage.values.name, initials: accountPage.values.initials, email: accountPage.values.ucpathUsername },
    onSettings: () => openSettings(),
    onLogout: () => setLogoutOpen(true),
    sessionControls: <SessionRailControls open={sessionsOpen} onOpenChange={setSessionsOpen} />,
  }), [accountPage, openSettings, sessionsOpen, setSessionsOpen, setLogoutOpen]);
  const rail = useMemo(() => ({
    workflows: workflowCatalog,
    counts: servedCounts,
    active: activeWorkflowId,
    onSelect: (id: string) => { select(id); },
    onStart: openStartFor,
    canStart: canStartRun,
  }), [workflowCatalog, servedCounts, activeWorkflowId, select, openStartFor, canStartRun]);
  return <WorkspaceRail rail={rail} profile={profile} settingsOpen={workspace.pageCovered}
    inbox={workspace.inbox} onOpenNotification={workspace.openNotification}
    searchData={workspace.search} onSearch={searchActions.onSearch} onSearchAction={searchActions.onSearchAction} />;
}

export function WorkspaceAssistant({ workspace, onProfileLogout }: { workspace: Workspace; onProfileLogout: (() => Promise<void>) | undefined }) {
  const { rows: { selectedRow, activeWorkflowId }, catalog, commandScope, navigation, takeover, route, setRoute } = workspace;
  const subjectRef = selectedRow === undefined || !servesWorkflowRuns(storedRunWorkflowSource(selectedRow, catalog.composition.sources)) ? undefined
    : `run_${selectedRow.runId}_${selectedRow.rowRevision}`;
  const logOut = (): void => {
    if (onProfileLogout === undefined) setRoute({ start: false, onboarding: "login" });
    else void onProfileLogout();
  };
  return <PanelBoundary resetKey={`${activeWorkflowId}:${workspace.assistantIsOpen}`} sentence="Couldn't open the assistant." className="fixed bottom-2 right-2 z-50">
    <HubShell subjectRef={subjectRef} commands={commandScope.binding} authority={commandScope.epoch} onOpenSettings={navigation.openSettings}
      onOpenTarget={workspace.openAssistantTarget} settingsOpen={takeover === "archive" || takeover === "settings" && route.settings !== "spreadsheets"}
      logoutOpen={workspace.logoutOpen} onLogoutOpenChange={workspace.setLogoutOpen} onLogout={() => navigation.leaveSettings(logOut)} />
  </PanelBoundary>;
}
