import "../surfaces/shell/hub-shell.css";
import "../ds/theme/hub-theme.css";
import "../surfaces/run-detail/logs/log-presentation.css";
import "../surfaces/shared/codex-text.css";
import "../surfaces/shell/assistant-mark.css";
import "../surfaces/shell/assistant-launcher.css";
import "../surfaces/sessions/sessions.css";
import "../surfaces/shell/permanent-shell.css";
import { useEffect } from "react";
import { Button, EmptyState } from "../ds/ui.js";
import { DashboardCommandBindingProvider } from "../state/client-context.js";
import { OperatorLabelContext } from "../state/operator-label.js";
import { ServedClockContext } from "../state/served-clock.js";
import { SessionsProvider } from "../surfaces/sessions/session-panel.js";
import { WorkspaceDialogs } from "./workspace-dialogs.js";
import type { WorkspaceInput } from "./workspace-input.js";
import { WorkspaceMain } from "./workspace-main.js";
import { useWorkspace, type Workspace } from "./workspace-model.js";
import { WorkspaceAssistant, WorkspaceNavigationRail, WorkspaceSkipLinks } from "./workspace-shell.js";

function WorkspaceFrame({ workspace, input }: { workspace: Workspace; input: WorkspaceInput }) {
  const Host = workspace.catalog.harness?.Host;
  const { duoSetup } = input.profile;
  const { onSettingsExitGuardChange } = workspace.navigation;
  const showingDuoSetup = duoSetup !== undefined;
  useEffect(() => {
    if (!showingDuoSetup) return;
    onSettingsExitGuardChange((_proceed, cancel) => cancel?.());
    return () => onSettingsExitGuardChange(undefined);
  }, [showingDuoSetup, onSettingsExitGuardChange]);

  return (
    <div
      data-mock-ready={workspace.ready ? "true" : "loading"}
      className="dashboard-shell relative flex min-h-0 min-w-0 flex-1 flex-col"
      data-settings-takeover={workspace.pageCovered}
    >
      {duoSetup ?? <>
        <WorkspaceSkipLinks workspace={workspace} />
        <div className="dashboard-workspace relative flex min-h-0 min-w-0 flex-1 flex-col">
          <WorkspaceNavigationRail workspace={workspace} />
          <WorkspaceMain workspace={workspace} input={input} />
        </div>
        <WorkspaceAssistant workspace={workspace} />
        {Host && <Host />}
      </>}
      <WorkspaceDialogs workspace={workspace} duoNotSetUp={input.profile.accountPage?.duoNotSetUp} duoKeys={input.profile.accountPage?.duoKeys} />
    </div>
  );
}

export function LoadedApp(input: WorkspaceInput) {
  const workspace = useWorkspace(input);
  const { boot, catalog, commandScope, dayView, rows, setRoute } = workspace;
  if (workspace.destinationProblem) {
    return <EmptyState title="Destination unavailable" description={workspace.destinationProblem} action={<Button onClick={() => setRoute({ start: false })}>Open dashboard</Button>} />;
  }
  const sessions = dayView.requested === undefined ? undefined : { client: commandScope.client, executor: commandScope.executor, scope: commandScope.scope,
    dayState: dayView.state, day: dayView.day, now: dayView.clock.now, workflowId: rows.activeWorkflowId };
  return (
    <ServedClockContext.Provider value={dayView.clock}>
      <OperatorLabelContext.Provider value={boot.actor.label}>
        <DashboardCommandBindingProvider binding={commandScope.binding}>
          <SessionsProvider harness={catalog.composition.sessionsHarness} catalog={catalog.servedWorkflowCatalog} binding={sessions}>
            <WorkspaceFrame workspace={workspace} input={input} />
          </SessionsProvider>
        </DashboardCommandBindingProvider>
      </OperatorLabelContext.Provider>
    </ServedClockContext.Provider>
  );
}
