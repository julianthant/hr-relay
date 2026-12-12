import type { ReactNode } from "react";
import { DelayedSpinner, EmptyState, FailureNotice, Panel, PanelBody } from "../ds/ui.js";
import { FocusQueueHeader } from "../surfaces/queue/queue-focus.js";
import { QueueHeader } from "../surfaces/queue/queue-header.js";
import { QueuePanel } from "../surfaces/queue/queue.js";
import { QueueSkeleton } from "../surfaces/shared/loading/loading.js";
import { AssistantLauncher } from "../surfaces/shell/assistant-launcher.js";
import { RUN_START_DOOR_ID } from "./dashboard-app-model.js";
import type { Workspace } from "./workspace-model.js";

export function KeptDayMark() {
  return <span data-queue-stale className="inline-flex size-4 items-center justify-center"><DelayedSpinner /></span>;
}

const renderQueueBody = (body: ReactNode) => <FocusQueueHeader>{body}</FocusQueueHeader>;

function QueueAbsence({ workspace: { dayView, catalog, rows } }: { workspace: Workspace }) {
  if (dayView.problem !== undefined) return <EmptyState title="Choose a valid date" description={dayView.problem} />;
  if (dayView.failed) return <FailureNotice sentence="Couldn't load the queue." action={{ label: "Retry", onClick: dayView.state.refresh }} />;
  if (dayView.shown === undefined) return <EmptyState title="Loading queue" description={`Waiting for the queue for ${dayView.day}.`} />;
  if (catalog.workflows.length === 0) return <EmptyState title="No workflows available" description="This server serves no workflows. Check Settings for availability." />;
  return <EmptyState title="Workflow unavailable" description={`Workflow ${rows.activeWorkflowId} is not served by this build. Choose an available workflow.`} />;
}

function WorkspaceQueue({ workspace }: { workspace: Workspace }) {
  const { queue, dayView, rows, workflow, launch, activeLabel, queueView: { sort, order } } = workspace;
  if (dayView.shown === undefined && dayView.problem === undefined && !dayView.failed && !dayView.streamDown) return <QueueSkeleton />;
  if (dayView.shown === undefined || !rows.queueAvailable) {
    return <Panel className="min-h-0"><PanelBody className="grid place-items-center p-[var(--ds-space-page)]"><QueueAbsence workspace={workspace} /></PanelBody></Panel>;
  }
  return <QueuePanel
    surfaces={queue.surfaces}
    outcomes={queue.outcomes}
    state={queue.viewState}
    sortNowIso={queue.sortNowIso}
    handlers={queue.queueHandlers}
    actionsOf={queue.actionsOf}
    workflowLabelOf={workflow.labelOf}
    panelLabel={activeLabel}
    day={dayView.day}
    isToday={dayView.day === dayView.today}
    onStartRun={launch.openStart}
    sort={sort}
    order={order}
    renderBody={renderQueueBody}
    {...(queue.filterScope === undefined ? {} : { filter: queue.filterScope })}
  />;
}

export function WorkspaceQueueColumn({ workspace }: { workspace: Workspace }) {
  const { dayView: { kept, day, today }, route, setRoute, workflow, launch, activeLabel, queueView } = workspace;
  return <div className="dashboard-queue-column" aria-busy={kept === undefined ? undefined : true}>
    <h1 className="sr-only">{activeLabel} queue</h1>
    <QueueHeader title={activeLabel} ask={<AssistantLauncher />} startId={RUN_START_DOOR_ID} onStartRun={launch.openStart}
      day={day} today={today} onDay={next => setRoute({ ...route, day: next, run: undefined })} dayMark={kept !== undefined ? <KeptDayMark /> : undefined}
      sort={queueView.sort} order={queueView.order} onSort={queueView.onSort} active={queueView.filter} counts={workflow.statusBuckets} onFilter={queueView.onFilter} />
    <WorkspaceQueue workspace={workspace} />
  </div>;
}
