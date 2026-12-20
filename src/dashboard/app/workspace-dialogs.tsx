import { Suspense } from "react";
import { QuitDialog } from "../surfaces/queue/queue-toolbar.js";
import { ConfirmCommandDialog } from "../surfaces/shared/actions/actions.js";
import { PanelBoundary } from "../surfaces/shared/panel-boundary.js";
import { routeForStartedRun } from "./navigation/date-state-model.js";
import type { Workspace } from "./workspace-model.js";
import { renameRunDialog, runLaunchHost } from "./workspace-signals-model.js";

const RunLaunchHost = runLaunchHost.Component;
const RenameRunDialog = renameRunDialog.Component;

type DialogsProps = { workspace: Workspace; duoNotSetUp?: boolean | undefined };

function LaunchDialog({ workspace, duoNotSetUp }: DialogsProps) {
  const { launch: { controller }, route, setRoute, routeRef, revealed, catalog, rows: { activeWorkflowId }, boot, navigation, workflow } = workspace;
  return <PanelBoundary resetKey={`${activeWorkflowId}:${controller.open}`} sentence="Couldn't open Start run." className="fixed left-1/2 top-4 z-50 -translate-x-1/2">
    <Suspense fallback={null}><RunLaunchHost
      controller={controller}
      duoNotSetUp={duoNotSetUp}
      hidden={route.settings !== undefined || !revealed}
      onFixCheck={(section, settingsTarget) => setRoute(current => ({ ...current, settings: section, settingsTarget, settingsFrom: "run" }))}
      catalog={catalog.workflowCatalog}
      panelWorkflowId={activeWorkflowId}
      actorId={boot.actor.id}
      onApplied={workflowId => navigation.leaveSettings(() => {
        if (workflow.activate(workflowId)) setRoute(routeForStartedRun(routeRef.current));
      })}
      onOpenIntake={(workflowId, intake) => {
        if (workflow.activate(workflowId)) setRoute({ ...route, intake });
      }}
    /></Suspense>
  </PanelBoundary>;
}

export function WorkspaceDialogs({ workspace, duoNotSetUp }: DialogsProps) {
  const { application, confirmation } = workspace;
  return <>
    <LaunchDialog workspace={workspace} duoNotSetUp={duoNotSetUp} />
    <QuitDialog requested={application.quitRequested} canQuit={application.canQuit} onDismiss={application.dismissQuit} onQuit={application.quit} />
    <ConfirmCommandDialog pending={confirmation.command} onCancel={() => confirmation.setCommand(null)} onConfirm={confirmation.confirmCommand} />
    <Suspense fallback={null}><RenameRunDialog pending={confirmation.rename} onCancel={() => confirmation.setRename(null)} onConfirm={confirmation.confirmRename} /></Suspense>
  </>;
}
