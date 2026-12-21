import { useMemo, type ReactNode } from "react";
import { createErrorCatalogFailure, formatErrorCatalogFailure } from "../../../../models/failures/error-catalog.js";
import type { DelegatedRecordRef } from "../../../../models/workflow/delegated-record.js";
import { Banner, FailureNotice } from "../../../ds/ui.js";
import type { RunWiringConfirm } from "../../../state/run-wiring-adapter.js";
import type { DashboardActionHandler } from "../../shared/actions/actions.js";
import { LogFeedPadding, LogSkeleton, LogTimelineSkeleton } from "../../shared/loading/loading.js";
import { queueRowTitle, type LinkedRunWire } from "../../queue/queue-model.js";
import { LogPanel, type LogPanelBody, type LogPanelHeader } from "../log-panel.js";
import { StartedByLine } from "../run-state-chips.js";
import { RunReview } from "../review/review.js";
import { ReviewDialog } from "../review/review-dialog.js";
import { DryRunPreviewRegion } from "./full-dry-run-preview.js";
import { dryRunPreviewShown, reviewSectionAvailable, useRunCommands, useRunLinks, useRunLogData, type DryRunPreview, type RunCommands, type RunDetail, type RunResource } from "./log-sample-model.js";
import { DuoWaitTime, RunActionControls, RunFeedback, RunStatus, RunToolbar } from "./log-sample-parts.js";
import type { LogSelection } from "./log-selection-model.js";
import { UcpathFoundTransactions } from "./ucpath-found-transactions.js";

type ServedNavigation = Readonly<{ reviewOpen?: boolean; reviewFocus?: DelegatedRecordRef; onReview?: () => void; onLogs?: () => void; onAction?: DashboardActionHandler; onOpenLinked?: (target: LinkedRunWire) => void }>;
type LogData = ReturnType<typeof useRunLogData>;

const logsReadFailedTitle = (): string => formatErrorCatalogFailure(createErrorCatalogFailure("LOGS_READ_FAILED_TITLE", {})).text;
const logsUnavailableTitle = (): string => formatErrorCatalogFailure(createErrorCatalogFailure("LOGS_UNAVAILABLE_TITLE", {})).text;

function placeholderFor({ failureMissing, snapshot, state, retryable, error, unavailableTitle }: {
  failureMissing: boolean; snapshot: RunResource["snapshot"]; state: RunResource["state"]; retryable: RunResource["retryable"]; error: RunResource["error"]; unavailableTitle: string;
}): ReactNode {
  if (failureMissing) return <div className="p-[var(--ds-space-section)]"><FailureNotice sentence={`${unavailableTitle}: this run or step no longer exists.`} /></div>;
  if (snapshot !== undefined) return undefined;
  if (state === "loading") return <><LogTimelineSkeleton /><LogFeedPadding><LogSkeleton /></LogFeedPadding></>;
  if (state === "failed") return <div className="p-[var(--ds-space-section)]"><FailureNotice sentence={retryable === false && error !== undefined ? error : "Couldn't load logs."} /></div>;
  return undefined;
}

function timeNoteFor(duoWait: LogData["duoWait"], waitStepId: string | undefined, nowIso: string) {
  return (id: string): ReactNode => duoWait !== undefined && id === waitStepId ? <DuoWaitTime since={duoWait.since} nowIso={nowIso} /> : undefined;
}

function afterStepFor({ findings, runId, checking, onUcpathDecision, lastStepId, preview }: {
  findings: LogData["projection"]["ucpathFindings"]; runId: string; checking: boolean; onUcpathDecision: RunResource["onUcpathDecision"]; lastStepId: string | undefined; preview: DryRunPreview | undefined;
}) {
  return (id: string): ReactNode => {
    const showFindings = findings?.stepId === id;
    const shownPreview = id === lastStepId && dryRunPreviewShown(preview) ? preview : undefined;
    if (!showFindings && shownPreview === undefined) return undefined;
    return <>{showFindings && findings !== undefined ? <div className="col-start-2 mt-4 min-w-0"><UcpathFoundTransactions key={`${runId}:${findings.stepId}`} attemptLabel={findings.attemptLabel}
      presentation={checking ? { state: "checking" } : findings.presentation}
      onDecision={onUcpathDecision} /></div> : undefined}
      {shownPreview !== undefined ? <div className="col-start-2 mt-4 min-w-0"><DryRunPreviewRegion preview={shownPreview} /></div> : undefined}</>;
  };
}

type HeaderInput = Readonly<{
  selection: LogSelection; onAction?: DashboardActionHandler; onOpenLinked?: (target: LinkedRunWire) => void; filingAttempts: RunDetail["filingAttempts"] | undefined; failedTitle: string;
  links: Pick<LogPanelHeader, "linkedRuns" | "rerun" | "records">; retry: Pick<RunCommands, "retry" | "batchRetry" | "retryEnabled" | "retryRun">;
  resource: Pick<RunResource, "snapshot" | "command" | "replay" | "checkOutcome" | "state" | "onChildRetry" | "onBatchMemberRetry">;
}>;

function headerOf({ selection, onAction, onOpenLinked, filingAttempts, failedTitle, links, retry, resource }: HeaderInput): LogPanelHeader {
  const { row } = selection;
  const { snapshot, command, replay, checkOutcome, state, onChildRetry, onBatchMemberRetry } = resource;
  return {
    status: <RunStatus row={row} />,
    subtitle: <StartedByLine surface={row} wrap className="mt-0.5" />,
    toolbar: <RunToolbar runId={row.runId} parentRun={row.parent} onOpenLinked={onOpenLinked} filingAttempts={filingAttempts} />,
    linkedRuns: links.linkedRuns, onOpenLinkedRun: onOpenLinked, rerun: links.rerun, records: links.records,
    runActions: <RunActionControls selection={selection} onAction={onAction} filingAttempts={filingAttempts} detail={snapshot?.detail}
      retry={{ action: retry.retry, batch: retry.batchRetry, enabled: retry.retryEnabled, run: retry.retryRun, onChild: onChildRetry, onBatchMember: onBatchMemberRetry }}
      feedback={<RunFeedback command={command} replay={replay} checkOutcome={checkOutcome} state={state} snapshot={snapshot} failedTitle={failedTitle} />} />,
  };
}

type BodyInput = Readonly<{
  setupProblem: string | undefined; content: ReactNode; searchNotes: LogData["searchNotes"]; initialStepId: string | undefined; openingReady: boolean;
  findings: LogData["projection"]["ucpathFindings"]; runId: string; checking: boolean; onUcpathDecision: RunResource["onUcpathDecision"];
  lastStepId: string | undefined; preview: DryRunPreview | undefined; duoWait: LogData["duoWait"]; waitStepId: string | undefined; updatedAt: string;
}>;

function bodyOf(input: BodyInput): LogPanelBody {
  const { setupProblem, content, searchNotes, initialStepId, lastStepId, preview } = input;
  return {
    navigation: setupProblem !== undefined ? <div className="px-3 py-2"><Banner tone="warning" title={setupProblem} /></div> : undefined,
    content, searchNotes, initialStepId, openingReady: input.openingReady,
    afterStep: afterStepFor(input),
    timeNote: timeNoteFor(input.duoWait, input.waitStepId, input.updatedAt),
    trailingContent: lastStepId === undefined && dryRunPreviewShown(preview) ? <div className="mt-4 min-w-0"><DryRunPreviewRegion preview={preview} /></div> : undefined,
  };
}

export function LogSample({ selection, initialStepId, confirm, ...navigation }: { selection: LogSelection; initialStepId?: string; confirm?: RunWiringConfirm } & ServedNavigation) {
  return <ServedLogSample selection={selection} initialStepId={initialStepId} confirm={confirm} {...navigation} />;
}

function ServedLogSample({ selection, initialStepId, confirm, reviewOpen, reviewFocus, onReview, onLogs, onAction, onOpenLinked }: { selection: LogSelection; initialStepId?: string; confirm?: RunWiringConfirm } & ServedNavigation) {
  const data = useRunLogData(selection, confirm, initialStepId);
  const { resource, projection, shown, duoWait, failureMissing, setupProblem, searchNotes } = data;
  const { snapshot, command, replay, checkOutcome, state, retryable, error, onChildRetry, onBatchMemberRetry, onUcpathDecision } = resource;
  const commands = useRunCommands({ selection, resource, binding: data.binding, onAction, steps: shown.steps });
  const { retry, batchRetry, retryEnabled, retryRun } = commands;
  const { linkedRuns, rerun, records } = useRunLinks(selection, onAction, onReview, snapshot);
  const filingAttempts = snapshot?.detail.filingAttempts;
  const failedTitle = logsReadFailedTitle();
  const unavailableTitle = logsUnavailableTitle();
  const { runId, updatedAt } = selection.row;
  const lastStepId = projection.steps.at(-1)?.id;
  const preview = snapshot?.logs.dryRunPreview;
  const checking = command?.state === "pending";
  const findings = projection.ucpathFindings;
  const shownStepId = snapshot !== undefined && !failureMissing ? initialStepId : undefined;
  const header = useMemo(() => headerOf({ selection, onAction, onOpenLinked, filingAttempts, failedTitle, links: { linkedRuns, rerun, records }, retry: { retry, batchRetry, retryEnabled, retryRun },
    resource: { snapshot, command, replay, checkOutcome, state, onChildRetry, onBatchMemberRetry } }),
  [selection, onAction, onOpenLinked, filingAttempts, snapshot, command, replay, checkOutcome, state, onChildRetry, onBatchMemberRetry,
    retry, batchRetry, retryEnabled, retryRun, linkedRuns, rerun, records, failedTitle]);
  const content = useMemo(() => placeholderFor({ failureMissing, snapshot, state, retryable, error, unavailableTitle }), [failureMissing, unavailableTitle, snapshot, state, retryable, error]);
  const body = useMemo(() => bodyOf({
    setupProblem, content, searchNotes, initialStepId: shownStepId, openingReady: state === "loaded", findings, runId, checking, onUcpathDecision,
    lastStepId, preview, duoWait, waitStepId: shown.waitStepId, updatedAt,
  }),
    [setupProblem, content, searchNotes, shownStepId, state, findings, runId, checking, onUcpathDecision, lastStepId, preview, duoWait, shown.waitStepId, updatedAt]);
  return <><LogPanel title={snapshot?.detail.header.title ?? queueRowTitle(selection.row)} steps={commands.steps} timeline={shown.timeline}
    onDecision={resource.onDecision === undefined && !commands.navigationDecision ? undefined : commands.decide} onCancelRun={commands.cancelRun} header={header} body={body} />
    {reviewSectionAvailable(snapshot) && <ReviewDialog open={Boolean(reviewOpen)} onOpenChange={open => { if (!open) onLogs?.(); }}
      subject={selection.workflowLabel}>
      <RunReview selection={selection} focus={reviewFocus} />
    </ReviewDialog>}</>;
}
