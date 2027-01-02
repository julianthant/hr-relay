import type { ReactNode } from "react";
import { useDsModalOpen } from "../ds/primitives/overlay-model.js";
import { usePersonPreferences } from "../lib/person-preferences.js";
import { FailureNotice, Notice } from "../ds/ui.js";
import { BulkCommandFeedback } from "../surfaces/queue/queue-toolbar.js";
import { SessionPanel } from "../surfaces/sessions/session-panel.js";
import { DASHBOARD_MAIN_REGION_ID } from "../surfaces/settings/settings-model.js";
import { AssistantLauncher } from "../surfaces/shell/assistant-launcher.js";
import { StorageNotice } from "../surfaces/settings/storage/storage-settings.js";
import { CommandResultFeed } from "../surfaces/shared/actions/actions.js";
import { QueueDateCheckContext } from "../surfaces/shared/actions/action-toggle-model.js";
import { recoveryToastTitle } from "../surfaces/shared/actions/command-recovery-model.js";
import { RunIdSchema } from "../../rules/identity/ids.js";
import { stoppedWorkerToasts } from "./commands/worker-startup-toast.js";
import { ConnectionNotices, DateCheckNotice } from "./connection-notices.js";
import { DashboardPageBoundary } from "./dashboard-page-boundary.js";
import { DashboardTakeovers } from "./dashboard-takeovers.js";
import type { WorkspaceInput } from "./workspace-input.js";
import { WorkspaceLogColumn } from "./workspace-log-column.js";
import type { Workspace } from "./workspace-model.js";
import { WorkspaceQueueColumn } from "./workspace-queue-column.js";

function WorkspaceNotices({ workspace: { route, takeover, boot, application, dayView, workflow } }: { workspace: Workspace }) {
  const day = dayView.state.day;
  const { problem, state } = usePersonPreferences();
  return <>
    {takeover !== "settings" && state !== "failed" && problem && <div className="fixed left-1/2 top-2 z-50 -translate-x-1/2 rounded-lg bg-background">
      <FailureNotice form="row" sentence={problem} />
    </div>}
    <StorageNotice key={JSON.stringify([takeover, route.settings, route.run, route.explore])} storage={boot.storage} />
    {application.quitting && <Notice sticky tone="info" title="Relay quits after runs pause" />}
    <ConnectionNotices frozenIso={boot.serverClock.now} streamDown={dayView.streamDown} dayFailed={dayView.failed} lifecycleFailed={application.lifecycleFailed} />
    {day.state === "loaded" && stoppedWorkerToasts(day.value, workflow.labelOf)
      .map(warning => <Notice key={warning.title} sticky tone={warning.tone} title={warning.title} name={warning.name} />)}
  </>;
}

function WorkspaceFeedback({ workspace: { recovery, commands, bulk, navigation, openNotification, toast } }: { workspace: Workspace }) {
  const selectBulkRun = (runId: string): void => {
    if (bulk.opened === null) {
      navigation.selectRun(runId);
      return;
    }
    const day = bulk.opened.days?.get(runId);
    const refuse = () => toast({ tone: "danger", key: "run-unavailable", title: "Could not open this run" });
    if (day === undefined) {
      refuse();
      return;
    }
    openNotification({ kind: "run", runId: RunIdSchema.parse(runId), day }, () => undefined, refuse);
  };
  return <>
    {recovery.map(entry => <Notice key={entry.inFlightKey} tone="warning" sticky title={recoveryToastTitle(entry)} />)}
    <BulkCommandFeedback bulkOutcome={bulk.opened ?? bulk.latest} reviewing={bulk.reviewing} onReviewed={bulk.finishReview} onSelectRun={selectBulkRun} />
    <CommandResultFeed results={commands.commandResults} />
  </>;
}

function WorkspaceColumns({ workspace }: { workspace: Workspace }) {
  const { checking, dateCheck, clock } = workspace.dayView;
  return <div className="flex min-h-0 flex-1 flex-col">
    <div className="relative min-h-0 min-w-0 flex-1">
      {checking && <div className="absolute inset-0 grid place-items-center">
        <DateCheckNotice failed={dateCheck === "failed"} retry={clock.retry} />
      </div>}
      <div className="dashboard-panel-columns aria-busy:invisible" aria-busy={checking} aria-hidden={checking || undefined} inert={checking}>
        <QueueDateCheckContext.Provider value={checking}>
          <WorkspaceQueueColumn workspace={workspace} />
        </QueueDateCheckContext.Provider>
        <WorkspaceLogColumn workspace={workspace} />
      </div>
    </div>
  </div>;
}

function MainRegion({ searching, children }: { searching: boolean; children: ReactNode }) {
  const covered = useDsModalOpen() || searching;
  return <main id={DASHBOARD_MAIN_REGION_ID} tabIndex={-1} aria-hidden={covered || undefined} className="flex min-h-0 min-w-0 flex-1 flex-col">{children}</main>;
}

export function WorkspaceMain({ workspace, input }: { workspace: Workspace; input: WorkspaceInput }) {
  const { route, setRoute, revealed, takeover, pageCovered, sessionsOpen, setSessionsOpen } = workspace;
  const profileId = input.profile.target?.profileId;
  const assistantOffered = takeover === "none" || takeover === "settings" && route.settings === "spreadsheets";
  return <MainRegion searching={revealed && route.view?.search === true}>
    <DashboardPageBoundary resetKey={JSON.stringify(route)} onRecover={() => setRoute({ start: false }, "replace")}>
      {input.profile.deletionNotice}
      <WorkspaceNotices workspace={workspace} />
      <div className="flex min-h-0 flex-1">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <DashboardTakeovers workspace={workspace} profile={input.profile} appearance={input.appearance}>
            <WorkspaceFeedback workspace={workspace} />
            <WorkspaceColumns workspace={workspace} />
          </DashboardTakeovers>
          {assistantOffered && <AssistantLauncher key={profileId} profileId={profileId} />}
          {!pageCovered && <SessionPanel open={sessionsOpen} onOpenChange={setSessionsOpen} />}
        </div>
      </div>
    </DashboardPageBoundary>
  </MainRegion>;
}
