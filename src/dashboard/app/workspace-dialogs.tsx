import type { DuoKeysPort } from "../surfaces/settings/account/duo-key-change-model.js";
import { Suspense } from "react";
import { QuitDialog } from "../surfaces/queue/queue-toolbar.js";
import { RunAssistantContext } from "../surfaces/run-start/run-assistant-model.js";
import { ConfirmCommandDialog } from "../surfaces/shared/actions/actions.js";
import { DASHBOARD_MAIN_REGION_ID } from "../surfaces/settings/settings-model.js";
import { PanelBoundary } from "../surfaces/shared/panel-boundary.js";
import { routeForStartedRun } from "./navigation/date-state-model.js";
import type { Workspace } from "./workspace-model.js";
import { rerunSourceName } from "./workspace-run-action-model.js";
import { renameRunDialog, runLaunchHost } from "./workspace-signals-model.js";

const RunLaunchHost = runLaunchHost.Component;
const RenameRunDialog = renameRunDialog.Component;

type DialogsProps = { workspace: Workspace; duoNotSetUp?: boolean | undefined; duoKeys?: Pick<DuoKeysPort, "read"> | undefined };

function LaunchDialog({ workspace, duoNotSetUp, duoKeys }: DialogsProps) {
  const { launch: { controller, aside }, route, setRoute, routeRef, revealed, catalog, rows: { activeWorkflowId }, boot, navigation, workflow, dayView } = workspace;
  return <PanelBoundary resetKey={`${activeWorkflowId}:${controller.open}`} sentence="Could not open Start run" className="fixed left-1/2 top-4 z-50 -translate-x-1/2">
    <RunAssistantContext.Provider value={aside.assistant}><Suspense fallback={null}><RunLaunchHost
      controller={controller}
      rerunName={rerunSourceName(dayView.served, controller.rerunSource)}
      hidden={route.settings !== undefined || !revealed || aside.active}
      settingsFix={{ duoNotSetUp, duoKeys,
        open: (section, settingsTarget) => setRoute(current => ({ ...current, settings: section, settingsTarget, settingsFrom: "run" })),
      }}
      catalog={catalog.workflowCatalog}
      panelWorkflowId={aside.panelWorkflowId}
      actorId={boot.actor.id}
      onApplied={(workflowId, _count, _runId, receipt) => navigation.leaveSettings(() => {
        const activate = receipt === "confirmed" ? workflow.activate : workspace.rows.canSelectWorkflowId;
        if (!activate(workflowId)) return;
        const next = routeForStartedRun(routeRef.current);
        setRoute({ ...next, view: { ...next.view, workflow: workflowId } });
      })}
    /></Suspense></RunAssistantContext.Provider>
  </PanelBoundary>;
}

function restoreRunDialogFocus(event: Event, trigger: HTMLElement | null | undefined): void {
  event.preventDefault();
  if (document.activeElement?.closest('[role="dialog"]')) return;
  if (trigger?.isConnected && trigger !== document.body && !trigger.closest("[inert], [hidden]")) {
    trigger.focus({ preventScroll: true });
    if (document.activeElement === trigger) return;
  }
  document.getElementById(DASHBOARD_MAIN_REGION_ID)?.focus({ preventScroll: true });
}

export function WorkspaceDialogs({ workspace, duoNotSetUp, duoKeys }: DialogsProps) {
  const { application, confirmation, commandScope: { scope, currentScope } } = workspace;
  const restoreFocus = (event: Event, trigger: HTMLElement | null | undefined) =>
    restoreRunDialogFocus(event, currentScope.current === scope ? trigger : null);
  const { command, rename, setCommand, setRename } = confirmation;
  return <>
    <LaunchDialog workspace={workspace} duoNotSetUp={duoNotSetUp} duoKeys={duoKeys} />
    <QuitDialog problem={application.quitProblem} effect={application.quitEffect} requested={application.quitRequested} canQuit={application.canQuit}
      onDismiss={application.dismissQuit} onQuit={application.quit} />
    <ConfirmCommandDialog pending={command} onCancel={() => setCommand(current => current === command ? null : current)}
      onConfirm={confirmation.confirmCommand} restoreFocus={restoreFocus} />
    <Suspense fallback={null}><RenameRunDialog pending={rename} onCancel={() => setRename(current => current === rename ? null : current)}
      onConfirm={confirmation.confirmRename} restoreFocus={restoreFocus} /></Suspense>
  </>;
}
