import { PanelRight } from "lucide-react";
import { EmptyState, Panel, PanelBody } from "../ds/ui.js";
import { dsIcon } from "../ds/theme/tokens.js";
import type { QueueSurfaceWire } from "../surfaces/queue/queue-model.js";
import { LogSample } from "../surfaces/run-detail/logs/log-sample.js";
import { useRunViewState } from "../surfaces/run-detail/run-view-model.js";
import { RunPanelRegion } from "../surfaces/shared/loading/loading.js";
import { PanelBoundary } from "../surfaces/shared/panel-boundary.js";
import type { Workspace } from "./workspace-model.js";

function WorkspaceRunLogs({ workspace, row }: { workspace: Workspace; row: QueueSurfaceWire | undefined }) {
  const { route, setRoute, catalog: { harness }, rows: { heldLogRow }, workflow, actions: { logAction }, confirmation, openRelatedRun } = workspace;
  const identity = row === undefined ? undefined : JSON.stringify([row.workflowId, row.traceId, row.attempt]);
  const viewState = useRunViewState(workspace.commandScope.epoch, identity);
  if (row === undefined) return <RunPanelRegion key={viewState.key} />;
  const selection = { row, workflowLabel: workflow.labelOf(row.workflowId) };
  const failure = route.view?.logFailure, member = route.view?.queueMember;
  if (harness?.LogPreview !== undefined && (row.parent === null || harness.logsChildRows === true)) return <harness.LogPreview selection={selection} onAction={logAction} />;
  return <RunPanelRegion key={viewState.key}>
    <LogSample viewState={viewState} confirm={confirmation.confirmDecision} onAction={row.workflowUnavailable === true ? undefined : logAction}
      reviewOpen={route.section === "review"} reviewFocus={member?.kind === "record" ? member.record : undefined}
      onOpenLinked={openRelatedRun} onReview={() => setRoute(current => ({ ...current, section: "review" }))} onLogs={() => setRoute(current => ({ ...current, section: "logs" }))}
      initialStepId={failure !== undefined && failure.runId === route.run ? failure.failureId : undefined} selection={{ ...selection, heldLogRow }} />
  </RunPanelRegion>;
}

function absentRunText({ route, dayView, rows }: Workspace): Readonly<{ title: string; description?: string }> {
  if (route.run === undefined) {
    return { title: dayView.served !== undefined && rows.queueRows.length === 0 ? "No run open" : "Select a run" };
  }
  const title = dayView.failed ? "No run open" : "Run unavailable";
  if (dayView.problem !== undefined) return { title, description: dayView.problem };
  return dayView.failed ? { title } : { title, description: `Run ${route.run} is not in the queue for ${dayView.day}.` };
}

function WorkspaceRun({ workspace }: { workspace: Workspace }) {
  const { route, rows: { logRow }, dayView } = workspace;
  if (route.run !== undefined && dayView.valid && !dayView.failed && (logRow !== undefined || dayView.served === undefined)) {
    return <WorkspaceRunLogs key={JSON.stringify([dayView.day, route.run, route.view?.logFailure?.failureId])} workspace={workspace} row={logRow} />;
  }
  return <Panel className="min-h-0"><PanelBody className="grid place-items-center p-[var(--ds-space-page)]">
    <EmptyState icon={<PanelRight aria-hidden className={dsIcon.lg} />} {...absentRunText(workspace)} />
  </PanelBody></Panel>;
}

export function WorkspaceLogColumn({ workspace }: { workspace: Workspace }) {
  return <div className="dashboard-log-column">
    <PanelBoundary resetKey={workspace.route.run ?? ""} sentence="Could not show this run">
      <WorkspaceRun workspace={workspace} />
    </PanelBoundary>
  </div>;
}
