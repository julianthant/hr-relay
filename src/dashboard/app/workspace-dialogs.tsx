import { Suspense } from "react";
import { QuitDialog } from "../surfaces/queue/queue-toolbar.js";
import { ConfirmCommandDialog } from "../surfaces/shared/actions/actions.js";
import { DASHBOARD_MAIN_REGION_ID } from "../surfaces/settings/settings-model.js";
import { PanelBoundary } from "../surfaces/shared/panel-boundary.js";
import { routeForStartedRun } from "./navigation/date-state-model.js";
import { routeForCrossDateSearchResult, routeWithoutTakeovers } from "./navigation/url-state.js";
import type { Workspace } from "./workspace-model.js";
import { renameRunDialog, runLaunchHost } from "./workspace-signals-model.js";

const RunLaunchHost = runLaunchHost.Component;
const RenameRunDialog = renameRunDialog.Component;

function LaunchDialog({ workspace }: { workspace: Workspace }) {
  const { launch: { controller }, route, setRoute, routeRef, revealed, catalog, rows: { activeWorkflowId }, boot, navigation, workflow } = workspace;
  return <PanelBoundary resetKey={`${activeWorkflowId}:${controller.open}`} sentence="Couldn't open Start run." className="fixed left-1/2 top-4 z-50 -translate-x-1/2">
    <Suspense fallback={null}><RunLaunchHost
      controller={controller}
      hidden={route.settings !== undefined || !revealed}
      onFixCheck={(section, settingsTarget) => setRoute(current => ({ ...current, settings: section, settingsTarget, settingsFrom: "run" }))}
      catalog={catalog.workflowCatalog}
      panelWorkflowId={activeWorkflowId}
      actorId={boot.actor.id}
      onApplied={(workflowId, _count, runId, partitionDay) => navigation.leaveSettings(() => {
        if (runId !== undefined && partitionDay !== undefined) {
          setRoute(current => {
            const next = routeForCrossDateSearchResult(routeWithoutTakeovers(current), { runId, partitionDay });
            return { ...next, section: "logs", view: { ...next.view, workflow: workflowId, queueMember: undefined } };
          });
        } else if (workflow.activate(workflowId)) setRoute(routeForStartedRun(routeRef.current));
      })}
      onOpenIntake={(workflowId, intake) => {
        if (workflow.activate(workflowId)) setRoute({ ...route, intake });
      }}
    /></Suspense>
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

export function WorkspaceDialogs({ workspace }: { workspace: Workspace }) {
  const { application, confirmation } = workspace;
  const { command, rename, setCommand, setRename } = confirmation;
  return <>
    <LaunchDialog workspace={workspace} />
    <QuitDialog requested={application.quitRequested} canQuit={application.canQuit} onDismiss={application.dismissQuit} onQuit={application.quit} />
    <ConfirmCommandDialog pending={command} onCancel={() => setCommand(current => current === command ? null : current)}
      onConfirm={confirmation.confirmCommand} restoreFocus={restoreRunDialogFocus} />
    <Suspense fallback={null}><RenameRunDialog pending={rename} onCancel={() => setRename(current => current === rename ? null : current)}
      onConfirm={confirmation.confirmRename} restoreFocus={restoreRunDialogFocus} /></Suspense>
  </>;
}
