import type { ReactNode } from "react";
import { usePersonPreferences } from "../lib/person-preferences.js";
import { useBackgroundHidden } from "../ds/primitives/overlay-model.js";
import { Banner, DelayedSpinner, FailureNotice } from "../ds/ui.js";
import { BulkCommandFeedback } from "../surfaces/queue/queue-toolbar.js";
import { SessionPanel } from "../surfaces/sessions/session-panel.js";
import { DASHBOARD_MAIN_REGION_ID } from "../surfaces/settings/settings-model.js";
import { AssistantLauncher } from "../surfaces/shell/assistant-launcher.js";
import { StorageNotice } from "../surfaces/settings/storage/storage-settings.js";
import { CommandResultFeed } from "../surfaces/shared/actions/actions.js";
import { recoveryToastTitle } from "../surfaces/shared/actions/command-recovery-model.js";
import { RunIdSchema } from "../../rules/identity/ids.js";
import { stoppedWorkerToasts } from "./commands/worker-startup-toast.js";
import { ConnectionNotices } from "./connection-notices.js";
import { DashboardPageBoundary } from "./dashboard-page-boundary.js";
import { DashboardTakeovers } from "./dashboard-takeovers.js";
import { priorityUnread } from "./workspace-inbox-model.js";
import type { WorkspaceInput } from "./workspace-input.js";
import { WorkspaceLogColumn } from "./workspace-log-column.js";
import { usePreflightAttention } from "./workspace-signals-model.js";
import type { Workspace } from "./workspace-model.js";
import { WorkspaceQueueColumn } from "./workspace-queue-column.js";

function WorkspaceNotices({ workspace: { takeover, boot, application, dayView, workflow, commandScope, recovery } }: { workspace: Workspace }) {
  const check = usePreflightAttention(commandScope.client);
  const day = dayView.state.day;
  const { problem, state } = usePersonPreferences();
  const unsaved = takeover !== "settings" && state !== "failed" && problem;
  return <div className="workspace-notices">
    {unsaved && <FailureNotice form="row" sentence={unsaved} />}
    {recovery.map(entry => <FailureNotice key={entry.inFlightKey} form="row" sentence={recoveryToastTitle(entry)} />)}
    {check && <FailureNotice form="row" {...check} />}
    {application.quitting && <FailureNotice form="row" sentence="Relay quits after runs pause" />}
    <ConnectionNotices frozenIso={boot.serverClock.now} streamDown={dayView.streamDown} dayFailed={dayView.failed} lifecycleFailed={application.lifecycleFailed} />
    {day.state === "loaded" && stoppedWorkerToasts(day.value, workflow.labelOf)
      .map(warning => <Banner key={warning.title} form="row" tone={warning.tone} title={warning.title} />)}
  </div>;
}

function WorkspaceFeedback({ workspace: { commands, bulk, navigation, openNotification, toast } }: { workspace: Workspace }) {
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
    <BulkCommandFeedback bulkOutcome={bulk.opened ?? bulk.latest} reviewing={bulk.reviewing} onReviewed={bulk.finishReview} onSelectRun={selectBulkRun} />
    <CommandResultFeed results={commands.commandResults} />
  </>;
}

function WorkspaceColumns({ workspace }: { workspace: Workspace }) {
  const { checking, dateFailed, clock } = workspace.dayView;
  return <div className="relative min-h-0 min-w-0 flex-1">
    {checking && <div className="absolute inset-0 grid place-items-center">
      {dateFailed ? <FailureNotice form="row" sentence="Could not check the date" action={{ label: "Retry", onClick: clock.retry }} /> : <DelayedSpinner label="Checking date" />}
    </div>}
    <div className="dashboard-panel-columns aria-busy:invisible" aria-busy={checking}>
      <WorkspaceQueueColumn workspace={workspace} />
      <WorkspaceLogColumn workspace={workspace} />
    </div>
  </div>;
}

function MainRegion({ focusRef, children }: { focusRef: Workspace["focusOpenedRun"]; children: ReactNode }) {
  const hidden = useBackgroundHidden();
  return <main ref={focusRef} id={DASHBOARD_MAIN_REGION_ID} tabIndex={-1} aria-hidden={hidden || undefined} className="flex min-h-0 min-w-0 flex-1 flex-col">{children}</main>;
}

export function WorkspaceMain({ workspace, input }: { workspace: Workspace; input: WorkspaceInput }) {
  const { route, setRoute, takeover, pageCovered, sessionsOpen, setSessionsOpen } = workspace;
  const profileId = input.profile.target?.profileId;
  const assistantOffered = takeover === "none" || takeover === "settings" && route.settings === "spreadsheets";
  return <MainRegion focusRef={workspace.focusOpenedRun}>
    <DashboardPageBoundary resetKey={JSON.stringify(route)} onRecover={() => setRoute({ start: false }, "replace")}>
      {input.profile.deletionNotice}
      <StorageNotice key={JSON.stringify([takeover, route.settings, route.run, route.explore])} storage={workspace.boot.storage} />
      <div className="flex min-h-0 flex-1">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <DashboardTakeovers workspace={workspace} profile={input.profile} appearance={input.appearance}>
            <WorkspaceFeedback workspace={workspace} />
            <WorkspaceColumns workspace={workspace} />
          </DashboardTakeovers>
          {assistantOffered && <AssistantLauncher key={profileId} profileId={profileId} priorityNotifications={priorityUnread(workspace.inbox)} />}
          {!pageCovered && <SessionPanel open={sessionsOpen} onOpenChange={setSessionsOpen} />}
        </div>
      </div>
      <WorkspaceNotices workspace={workspace} />
    </DashboardPageBoundary>
  </MainRegion>;
}
