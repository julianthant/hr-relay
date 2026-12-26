import { useCallback, useState } from "react";
import { RunIdSchema } from "../../rules/identity/ids.js";
import { PanelRight } from "lucide-react";
import { EmptyState, FailureNotice, Panel, PanelBody } from "../ds/ui.js";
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

function EmptyLogs({ title, failed }: { title: string; failed?: boolean }) {
  return <Panel className="min-h-0"><PanelBody className="grid place-items-center p-[var(--ds-space-page)]">
    {failed ? <FailureNotice empty sentence={title} /> : <EmptyState icon={<PanelRight aria-hidden className={dsIcon.lg} />} title={title} />}
  </PanelBody></Panel>;
}

function LocateRun({ workspace, run, correct }: { workspace: Workspace; run: string; correct: (day: string) => void }) {
  const { commandScope: { client }, dayView: { day }, setRoute } = workspace;
  const [problem, setProblem] = useState<string>();
  const locate = useCallback((node: HTMLDivElement | null) => {
    if (!node) return undefined;
    const controller = new AbortController();
    const { signal } = controller;
    const found = (page: Awaited<ReturnType<typeof client.searchRuns>>) => {
      if (signal.aborted) return;
      const hit = page.results.find(row => row.runId === run);
      if (!hit || hit.partitionDay === day) setProblem("Run unavailable");
      else {
        correct(hit.partitionDay);
        setRoute(current => current.run === run ? { ...current, day: hit.partitionDay } : current, "replace");
      }
    };
    queueMicrotask(() => {
      if (signal.aborted) return;
      void client.searchRuns({ q: run, scope: "run" }, signal).then(found, () => {
        if (!signal.aborted) setProblem("Could not load logs");
      });
    });
    return () => controller.abort();
  }, [client, correct, day, run, setRoute]);
  return problem ? <EmptyLogs failed title={problem} /> : <div className="contents" ref={locate}><RunPanelSkeleton /></div>;
}

function WorkspaceRun({ workspace }: { workspace: Workspace }) {
  const { route: { run }, rows: { logRow, queueRows }, dayView } = workspace;
  const [corrected, correct] = useState<string>();
  if (!run) return <EmptyLogs title={dayView.served && !queueRows.length ? "No run open" : "Select a run"} />;
  if (logRow && dayView.valid) return <WorkspaceRunLogs workspace={workspace} row={logRow} />;
  if (dayView.failed || dayView.problem) return <EmptyLogs title="No run open" />;
  if (!dayView.served) return <RunPanelSkeleton />;
  if (dayView.day === corrected || !RunIdSchema.safeParse(run).success) return <EmptyLogs failed title="Run unavailable" />;
  return <LocateRun key={dayView.day} workspace={workspace} run={run} correct={correct} />;
}

export function WorkspaceLogColumn({ workspace }: { workspace: Workspace }) {
  return <div className="dashboard-log-column">
    <PanelBoundary resetKey={workspace.route.run ?? ""} sentence="Could not show this run">
      <WorkspaceRun key={workspace.route.run} workspace={workspace} />
    </PanelBoundary>
  </div>;
}
