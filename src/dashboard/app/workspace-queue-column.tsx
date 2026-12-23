import { CalendarDays, TriangleAlert } from "lucide-react";
import { useContext, useMemo, type ReactNode } from "react";
import { DelayedSpinner, EmptyState, FailureNotice } from "../ds/ui.js";
import { FocusQueueHeader } from "../surfaces/queue/queue-focus.js";
import { QueueHeader } from "../surfaces/queue/queue-header.js";
import { QueuePanel } from "../surfaces/queue/queue.js";
import { MacWindowContext } from "../surfaces/shell/mac-window-model.js";
import { WorkflowMenu } from "../surfaces/shell/mac-window.js";
import { QueueSkeleton } from "../surfaces/shared/loading/loading.js";
import { RUN_START_DOOR_ID } from "./dashboard-app-model.js";
import type { Workspace } from "./workspace-model.js";

export function KeptDayMark() {
  return <span data-queue-stale className="inline-flex size-4 items-center justify-center"><DelayedSpinner /></span>;
}

const renderQueueBody = (body: ReactNode) => <FocusQueueHeader>{body}</FocusQueueHeader>;

function QueueAbsence({ workspace: { dayView, catalog, rows } }: { workspace: Workspace }) {
  if (dayView.problem !== undefined) return <EmptyState icon={<CalendarDays aria-hidden />} title="Choose a valid date" description={dayView.problem} />;
  if (dayView.failed) return <FailureNotice sentence="Couldn't load the queue." action={{ label: "Retry", onClick: dayView.state.refresh }} />;
  if (dayView.shown === undefined) return <EmptyState title="Loading queue" description={`Waiting for the queue for ${dayView.day}.`} />;
  if (catalog.workflows.length === 0) return <EmptyState icon={<TriangleAlert aria-hidden />} title="No workflows available" description="Check Settings." />;
  return <EmptyState icon={<TriangleAlert aria-hidden />} title="Workflow unavailable" description={`Workflow ${rows.activeWorkflowId} is not served by this build. Choose an available workflow.`} />;
}

function WorkspaceQueue({ workspace }: { workspace: Workspace }) {
  const { queue, dayView, rows, workflow, launch, activeLabel } = workspace;
  const panel = useMemo(() => ({ panelLabel: activeLabel, onStartRun: launch.openStart }), [activeLabel, launch.openStart]);
  if (dayView.shown === undefined && dayView.problem === undefined && !dayView.failed && !dayView.streamDown) return <QueueSkeleton />;
  if (dayView.shown === undefined || !rows.queueAvailable) {
    return <section aria-label="Queue" className="grid min-h-0 place-items-center p-[var(--ds-space-page)]"><QueueAbsence workspace={workspace} /></section>;
  }
  return <QueuePanel
    surfaces={queue.surfaces}
    outcomes={queue.outcomes}
    state={queue.viewState}
    handlers={queue.queueHandlers}
    actionsOf={queue.actionsOf}
    workflowLabelOf={workflow.labelOf}
    listing={queue.listing}
    panel={panel}
    renderBody={renderQueueBody}
  />;
}

export function WorkspaceQueueColumn({ workspace }: { workspace: Workspace }) {
  const { dayView: { kept, day, today }, catalog, rows, route, setRoute, workflow, launch, activeLabel, queueView } = workspace;
  const menu = useContext(MacWindowContext)
    ? <WorkflowMenu label={activeLabel} workflows={catalog.workflowCatalog} counts={workflow.servedCounts} active={rows.activeWorkflowId} onSelect={workflow.select} />
    : undefined;
  return <div className="dashboard-queue-column" aria-busy={kept === undefined ? undefined : true}>
    <h1 className="sr-only">{activeLabel} queue</h1>
    <QueueHeader title={activeLabel} startId={RUN_START_DOOR_ID} onStartRun={launch.openStart}
      titleMenu={menu}
      dayMark={kept !== undefined ? <KeptDayMark /> : undefined}
      days={{ day, today, onDay: next => setRoute({ ...route, day: next, run: undefined }) }}
      options={{ sort: queueView.sort, order: queueView.order, onSort: queueView.onSort, active: queueView.filter, counts: workflow.statusBuckets, onFilter: queueView.onFilter }} />
    <WorkspaceQueue workspace={workspace} />
  </div>;
}
