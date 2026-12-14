import { PanelRight } from "lucide-react";
import { EmptyState, Panel, PanelBody } from "../ds/ui.js";
import { dsIcon } from "../ds/theme/tokens.js";
import type { QueueSurfaceWire } from "../surfaces/queue/queue-model.js";
import { LogSample } from "../surfaces/run-detail/logs/log-sample.js";
import { RunPanelSkeleton } from "../surfaces/shared/loading/loading.js";
import { PanelBoundary } from "../surfaces/shared/panel-boundary.js";
import type { Workspace } from "./workspace-model.js";

function WorkspaceRunLogs({ workspace, row }: { workspace: Workspace; row: QueueSurfaceWire }) {
  const { route, setRoute, catalog: { harness }, workflow, actions: { logAction }, confirmation, openRelatedRun } = workspace;
  const selection = { row, workflowLabel: workflow.labelOf(row.workflowId) };
  const failure = route.view?.logFailure, member = route.view?.queueMember;
  if (harness?.LogPreview !== undefined && (row.parent === null || harness.logsChildRows === true)) return <harness.LogPreview selection={selection} onAction={logAction} />;
  return <LogSample key={`${route.run}:${failure?.failureId ?? ""}`} confirm={confirmation.confirmDecision} onAction={row.workflowUnavailable === true ? undefined : logAction}
    reviewOpen={route.section === "review"} reviewFocus={member?.kind === "record" ? member.record : undefined}
    onOpenLinked={openRelatedRun} onReview={() => setRoute(current => ({ ...current, section: "review" }))} onLogs={() => setRoute(current => ({ ...current, section: "logs" }))}
    initialStepId={failure !== undefined && failure.runId === route.run ? failure.failureId : undefined} selection={selection} />;
}

function absentRunText({ route, dayView, rows }: Workspace): Readonly<{ title: string; description?: string }> {
  if (route.run === undefined) {
    return { title: "No run open", description: dayView.served !== undefined && rows.queueRows.length === 0 ? undefined : "Select a run from the queue to open its logs." };
  }
  const title = dayView.failed ? "No run open" : "Run unavailable";
  if (dayView.problem !== undefined) return { title, description: dayView.problem };
  return { title, description: dayView.failed ? "Select a run once the queue loads."
    : `Run ${route.run} is not in the loaded queue for ${dayView.day}. Select a run from this day.` };
}

function WorkspaceRun({ workspace }: { workspace: Workspace }) {
  const { route, rows: { logRow }, dayView } = workspace;
  if (route.run !== undefined && logRow !== undefined && dayView.valid) return <WorkspaceRunLogs workspace={workspace} row={logRow} />;
  if (route.run !== undefined && dayView.problem === undefined && !dayView.failed && dayView.served === undefined) return <RunPanelSkeleton />;
  return <Panel className="min-h-0"><PanelBody className="grid place-items-center p-[var(--ds-space-page)]">
    <EmptyState icon={<PanelRight aria-hidden className={dsIcon.lg} />} {...absentRunText(workspace)} />
  </PanelBody></Panel>;
}

export function WorkspaceLogColumn({ workspace }: { workspace: Workspace }) {
  return <div className="dashboard-log-column">
    <PanelBoundary resetKey={workspace.route.run ?? ""} sentence="Couldn't show this run.">
      <WorkspaceRun workspace={workspace} />
    </PanelBoundary>
  </div>;
}
