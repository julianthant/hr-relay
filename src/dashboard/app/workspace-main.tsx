import { useContext } from "react";
import { DashboardAccessContext } from "../state/client-context-model.js";
import { READ_ONLY_REASONS } from "../state/dashboard-access-model.js";
import { Banner, Notice } from "../ds/ui.js";
import { BulkCommandFeedback } from "../surfaces/queue/queue-toolbar.js";
import { SessionPanel } from "../surfaces/sessions/session-panel.js";
import { DASHBOARD_MAIN_REGION_ID } from "../surfaces/settings/settings-model.js";
import { StorageNotice } from "../surfaces/settings/storage/storage-settings.js";
import { CommandResultFeed } from "../surfaces/shared/actions/actions.js";
import { recoveryDetail, recoveryTitle } from "../surfaces/shared/actions/command-recovery-model.js";
import { RunIdSchema } from "../../rules/identity/ids.js";
import { stoppedWorkerToasts } from "./commands/worker-startup-toast.js";
import { ConnectionNotices } from "./connection-notices.js";
import { DashboardPageBoundary } from "./dashboard-page-boundary.js";
import { DashboardTakeovers } from "./dashboard-takeovers.js";
import { notificationTargetUnavailable } from "./navigation/run-navigation.js";
import type { WorkspaceInput } from "./workspace-input.js";
import { WorkspaceLogColumn } from "./workspace-log-column.js";
import type { Workspace } from "./workspace-model.js";
import { WorkspaceQueueColumn } from "./workspace-queue-column.js";

function WorkspaceNotices({ workspace: { route, takeover, boot, application, dayView, workflow } }: { workspace: Workspace }) {
  const day = dayView.state.day;
  return <>
    <StorageNotice key={JSON.stringify([takeover, route.settings, route.run, route.intake, route.explore])} storage={boot.storage} />
    {application.quitting && <Notice sticky tone="info" title="Relay quits after runs pause" />}
    <ConnectionNotices frozenIso={boot.serverClock.now} streamDown={dayView.streamDown} dayFailed={dayView.failed} lifecycleFailed={application.lifecycleFailed} />
    {day.state === "loaded" && stoppedWorkerToasts(day.value, workflow.labelOf)
      .map(warning => <Notice key={warning.title} sticky tone={warning.tone} title={warning.title} />)}
  </>;
}

function WorkspaceFeedback({ workspace: { recovery, commands, bulk, navigation, openNotification, toast } }: { workspace: Workspace }) {
  const selectBulkRun = (runId: string): void => {
    if (bulk.opened === null) {
      navigation.selectRun(runId);
      return;
    }
    const day = bulk.opened.days?.get(runId);
    const refuse = (message: string) => toast({ tone: "danger", key: "run-unavailable", title: "Run unavailable", description: message });
    if (day === undefined) { refuse(notificationTargetUnavailable()); return; }
    openNotification({ kind: "run", runId: RunIdSchema.parse(runId), day }, () => undefined, refuse);
  };
  return <>
    {recovery.map(entry => <Notice key={entry.inFlightKey} tone="warning" sticky title={recoveryTitle(entry)} description={recoveryDetail(entry)} />)}
    <BulkCommandFeedback bulkOutcome={bulk.opened ?? bulk.latest} reviewing={bulk.reviewing} onReviewed={bulk.finishReview} onSelectRun={selectBulkRun} />
    <CommandResultFeed results={commands.commandResults} />
  </>;
}

function WorkspaceColumns({ workspace }: { workspace: Workspace }) {
  const access = useContext(DashboardAccessContext);
  return <div className="flex min-h-0 flex-1 flex-col">
    {access === "unavailable" && <Banner tone="info" shape="band" title={READ_ONLY_REASONS.unavailable} />}
    <div className="relative min-h-0 min-w-0 flex-1">
      <div className="dashboard-panel-columns">
        <WorkspaceQueueColumn workspace={workspace} />
        <WorkspaceLogColumn workspace={workspace} />
      </div>
    </div>
  </div>;
}

export function WorkspaceMain({ workspace, input }: { workspace: Workspace; input: WorkspaceInput }) {
  const { route, setRoute, pageCovered, sessionsOpen, setSessionsOpen } = workspace;
  return <main id={DASHBOARD_MAIN_REGION_ID} tabIndex={-1} className="flex min-h-0 min-w-0 flex-1 flex-col">
    <DashboardPageBoundary resetKey={JSON.stringify(route)} onRecover={() => setRoute({ start: false }, "replace")}>
      {input.profile.deletionNotice}
      <WorkspaceNotices workspace={workspace} />
      <div className="flex min-h-0 flex-1">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <DashboardTakeovers workspace={workspace} profile={input.profile} appearance={input.appearance}>
            <WorkspaceFeedback workspace={workspace} />
            <WorkspaceColumns workspace={workspace} />
          </DashboardTakeovers>
          {!pageCovered && <SessionPanel open={sessionsOpen} onOpenChange={setSessionsOpen} />}
        </div>
      </div>
    </DashboardPageBoundary>
  </main>;
}
