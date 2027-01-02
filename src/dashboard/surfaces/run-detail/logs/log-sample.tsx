import { useMemo, type ReactNode } from "react";
import { isTerminalQueueStatus } from "../../../../models/dashboard/projection.js";
import type { DelegatedRecordRef } from "../../../../models/workflow/delegated-record.js";
import type { RunWiringConfirm } from "../../../state/run-wiring-adapter.js";
import type { DashboardActionHandler } from "../../shared/actions/actions.js";
import { LogFeedPadding, LogSkeleton, LogTimelineSkeleton } from "../../shared/loading/loading.js";
import { queueRowTitle, type LinkedRunWire } from "../../queue/queue-model.js";
import { LogPanel, type LogPanelBody, type LogPanelHeader } from "../log-panel.js";
import type { RunSummary } from "../data/run-data-model.js";
import { StartedByLine } from "../run-state-chips.js";
import type { useRunViewState } from "../run-view-model.js";
import { RunReview } from "../review/review.js";
import { ReviewDialog } from "../review/review-dialog.js";
import { DryRunPreviewRegion } from "./full-dry-run-preview.js";
import { dryRunPreviewShown, reviewSectionAvailable, useFailedRefresh, useRunCommands, useRunLinks, useRunLogData, type DryRunPreview, type RunCommands, type RunDetail, type RunResource } from "./log-sample-model.js";
import { DuoWaitTime, LogNotices, LogsNotLoaded, RunActionControls, RunNotices, RunStatus, RunToolbar } from "./log-sample-parts.js";
import type { LogSelection } from "./log-selection-model.js";

type ServedNavigation = Readonly<{ reviewOpen?: boolean; reviewFocus?: DelegatedRecordRef; onReview?: () => void; onLogs?: () => void; onAction?: DashboardActionHandler; onOpenLinked?: (target: LinkedRunWire) => void }>;
type LogData = ReturnType<typeof useRunLogData>;

function placeholderFor({ failureMissing, snapshot, state, retryable, error, stepCount }: {
  failureMissing: boolean; snapshot: RunResource["snapshot"]; state: RunResource["state"]; retryable: RunResource["retryable"]; error: RunResource["error"];
  stepCount: number;
}): ReactNode {
  if (failureMissing) return <LogsNotLoaded sentence="This run or step no longer exists." />;
  if (snapshot !== undefined) return undefined;
  if (state === "loading") return <><LogTimelineSkeleton stepCount={stepCount || undefined} /><LogFeedPadding><LogSkeleton /></LogFeedPadding></>;
  if (state === "failed") return <LogsNotLoaded sentence={retryable === false ? error : undefined} />;
  return undefined;
}

function timeNoteFor(duoWait: LogData["duoWait"], waitStepId: string | undefined, nowIso: string) {
  return (id: string): ReactNode => duoWait !== undefined && id === waitStepId ? <DuoWaitTime since={duoWait.since} nowIso={nowIso} /> : undefined;
}

type HeaderInput = Readonly<{
  selection: LogSelection; onAction?: DashboardActionHandler; onOpenLinked?: (target: LinkedRunWire) => void; filingAttempts: RunDetail["filingAttempts"] | undefined;
  links: Pick<LogPanelHeader, "linkedRuns" | "rerun" | "records">; retry: Pick<RunCommands, "retry" | "batchRetry" | "retryEnabled" | "retryRun" | "looseCommand">;
  setupProblem: string | undefined; evidence: readonly string[] | undefined;
  resource: Pick<RunResource, "snapshot" | "state" | "onChildRetry" | "onBatchMemberRetry">;
}>;

function headerOf({ selection, onAction, onOpenLinked, filingAttempts, links, retry, setupProblem, evidence, resource }: HeaderInput): LogPanelHeader {
  const { row } = selection;
  const { snapshot, state, onChildRetry, onBatchMemberRetry } = resource;
  return {
    status: <RunStatus row={row} />,
    subtitle: <StartedByLine surface={row} className="mt-0.5 block" />,
    notices: <RunNotices setupProblem={setupProblem} evidence={evidence} command={retry.looseCommand} />,
    refreshing: state === "loading" && snapshot !== undefined,
    toolbar: <><RunToolbar runId={row.runId} parentRun={row.parent} onOpenLinked={onOpenLinked} filingAttempts={filingAttempts} />
      <RunActionControls selection={selection} onAction={onAction} filingAttempts={filingAttempts} detail={snapshot?.detail}
        retry={{ action: retry.retry, batch: retry.batchRetry, enabled: retry.retryEnabled, run: retry.retryRun, onChild: onChildRetry, onBatchMember: onBatchMemberRetry }} /></>,
    linkedRuns: links.linkedRuns, onOpenLinkedRun: onOpenLinked, rerun: links.rerun, records: links.records,
  };
}

type BodyInput = Readonly<{
  unconfirmed: RunCommands["unconfirmed"]; refreshFailed: boolean; live: boolean;
  content: ReactNode; searchNotes: LogData["searchNotes"]; initialStepId: string | undefined; openingReady: boolean;
  lastStepId: string | undefined; preview: DryRunPreview | undefined; duoWait: LogData["duoWait"]; waitStepId: string | undefined; row: LogSelection["row"];
}>;

function summaryOf({ facts, status, workflowUnavailable }: LogSelection["row"]): RunSummary {
  const ended = isTerminalQueueStatus(status);
  return facts.state === "present" ? { facts: facts.value, ended } : { facts: [], factsUnavailable: workflowUnavailable === true, ended };
}

function isLogLive({ status, pauseControl, operatorWait }: LogSelection["row"], resource: RunResource): boolean {
  return resource.state === "loaded" && resource.snapshot?.detail.outcome.state === "absent"
    && (status === "running" || status === "cancelling") && pauseControl?.state !== "paused" && operatorWait.state === "absent";
}

function bodyOf(input: BodyInput): LogPanelBody {
  const { content, searchNotes, initialStepId, lastStepId, preview } = input;
  return {
    live: input.live,
    notices: <LogNotices unconfirmed={input.unconfirmed} />,
    content, searchNotes, initialStepId, openingReady: input.openingReady, cover: input.refreshFailed ? <LogsNotLoaded /> : undefined,
    afterStep: id => id === lastStepId && dryRunPreviewShown(preview) ? <div className="col-start-2 mt-4 min-w-0"><DryRunPreviewRegion preview={preview} /></div> : undefined,
    timeNote: timeNoteFor(input.duoWait, input.waitStepId, input.row.updatedAt),
    summary: summaryOf(input.row),
    failedLaunch: input.row.failedLaunch === true,
    trailingContent: lastStepId === undefined && dryRunPreviewShown(preview) ? <div className="mt-4 min-w-0"><DryRunPreviewRegion preview={preview} /></div> : undefined,
  };
}

export function LogSample({ selection, initialStepId, confirm, reviewOpen, reviewFocus, onReview, onLogs, onAction, onOpenLinked, viewState }: {
  selection: LogSelection; initialStepId?: string; confirm?: RunWiringConfirm; viewState?: ReturnType<typeof useRunViewState> } & ServedNavigation) {
  const data = useRunLogData(selection, confirm, initialStepId);
  const { resource, projection, shown, duoWait, failureMissing, setupProblem, searchNotes } = data;
  const { snapshot, state, retryable, error, onChildRetry, onBatchMemberRetry } = resource;
  const commands = useRunCommands({ selection, resource, binding: data.binding, onAction, steps: shown.steps });
  const { retry, batchRetry, retryEnabled, retryRun, looseCommand, unconfirmed } = commands;
  const { linkedRuns, rerun, records } = useRunLinks(selection, onAction, onReview, snapshot);
  const filingAttempts = snapshot?.detail.filingAttempts;
  const { runId, pipeline } = selection.row;
  const stepCount = pipeline.length;
  const lastStepId = projection.steps.at(-1)?.id;
  const preview = snapshot?.logs.dryRunPreview;
  const refreshFailed = useFailedRefresh(runId, resource);
  const evidence = refreshFailed ? undefined : snapshot?.unavailableEvidence;
  const shownStepId = snapshot !== undefined && !failureMissing ? initialStepId : undefined;
  const header = useMemo(() => headerOf({ selection, onAction, onOpenLinked, filingAttempts, links: { linkedRuns, rerun, records },
    retry: { retry, batchRetry, retryEnabled, retryRun, looseCommand }, setupProblem, evidence,
    resource: { snapshot, state, onChildRetry, onBatchMemberRetry } }),
  [selection, onAction, onOpenLinked, filingAttempts, snapshot, state, onChildRetry, onBatchMemberRetry,
    retry, batchRetry, retryEnabled, retryRun, looseCommand, setupProblem, evidence, linkedRuns, rerun, records]);
  const content = useMemo(() => placeholderFor({ failureMissing, snapshot, state, retryable, error, stepCount }),
    [failureMissing, snapshot, state, retryable, error, stepCount]);
  const live = isLogLive(selection.row, resource);
  const body = useMemo(() => bodyOf({
    unconfirmed, refreshFailed, live, content, searchNotes, initialStepId: shownStepId, openingReady: state === "loaded",
    lastStepId, preview, duoWait, waitStepId: shown.waitStepId, row: selection.row,
  }),
    [unconfirmed, refreshFailed, live, content, searchNotes, shownStepId, state, lastStepId, preview, duoWait, shown.waitStepId, selection.row]);
  const title = selection.row.logTitle ?? snapshot?.detail.header.title ?? queueRowTitle(selection.row);
  return <><LogPanel title={title} steps={commands.steps} timeline={shown.timeline} viewState={viewState}
    onDecision={resource.onDecision === undefined && !commands.navigationDecision ? undefined : commands.decide} onCancelRun={commands.cancelRun} header={header} body={body} />
    {reviewSectionAvailable(snapshot) && <ReviewDialog open={Boolean(reviewOpen)} onOpenChange={open => { if (!open) onLogs?.(); }}
      subject={selection.workflowLabel}>
      <RunReview selection={selection} focus={reviewFocus} />
    </ReviewDialog>}</>;
}
