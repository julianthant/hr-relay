import { useContext, type ReactNode } from "react";
import { ArrowLeft, RotateCcw } from "lucide-react";
import { UNAVAILABLE_WORKFLOW_LABEL } from "../../../../models/dashboard/projection.js";
import { DelayedSpinner, FailureNotice, IconButton, Notice } from "../../../ds/ui.js";
import { cn } from "../../../lib/class-names.js";
import { formatDuration } from "../../../lib/date-format.js";
import { useServedView } from "../../../state/served-clock.js";
import type { DashboardActionHandler } from "../../shared/actions/actions.js";
import { elapsedSecondsBetween } from "../../shared/status/format.js";
import type { LinkedRunWire } from "../../queue/queue-model.js";
import { RunStateChips } from "../run-state-chips.js";
import { LogActionButton } from "./log-action-button.js";
import { CommandNote } from "./log-decision.js";
import type { LogDecisionCommand } from "./log-feed-model.js";
import { LogHeaderCompact } from "./log-header-compact.js";
import { FilingAttemptLinks, MemberRunControls } from "./log-member-controls.js";
import type { LogSelection } from "./log-selection-model.js";
import type { RunCommands, RunDetail, RunResource } from "./log-sample-model.js";

type Row = LogSelection["row"];

type RetryControls = Readonly<{
  action?: Readonly<{ label: string }>;
  batch?: Readonly<{ label: string }>;
  enabled: boolean;
  run: RunCommands["retryRun"];
  onChild: RunResource["onChildRetry"];
  onBatchMember: RunResource["onBatchMemberRetry"];
}>;

export function DuoWaitTime({ since, nowIso }: { since: string; nowIso: string }) {
  const elapsed = useServedView(nowIso, now => formatDuration(Math.max(0, elapsedSecondsBetween(since, now))));
  return <span className="mt-0.5 block text-ui-warning">Duo · {elapsed}</span>;
}

export function RunStatus({ row }: { row: Row }) {
  return <>{row.workflowUnavailable === true
    && <span className="text-caption text-ui-muted">{UNAVAILABLE_WORKFLOW_LABEL}</span>}<RunStateChips row={row} /></>;
}

export function RunToolbar({ runId, parentRun, onOpenLinked, filingAttempts }: { runId: string; parentRun: Row["parent"]; onOpenLinked?: (target: LinkedRunWire) => void; filingAttempts?: RunDetail["filingAttempts"] }) {
  return <>{parentRun !== null && onOpenLinked !== undefined && <LogActionButton variant="ghost" label={`Back to ${parentRun.title}`}
    aria-label={`Back to ${parentRun.title}`} title={`Back to ${parentRun.title}`}
    className="max-w-48" icon={<ArrowLeft aria-hidden className="size-4 shrink-0" />}
    text={<span className="min-w-0 truncate">{parentRun.title}</span>} onClick={() => onOpenLinked(parentRun)} />}
    {filingAttempts !== undefined && <FilingAttemptLinks history={filingAttempts} runId={runId} />}</>;
}

function HeaderMark({ text }: { text: string }) {
  const compact = useContext(LogHeaderCompact);
  return <span title={text}><FailureNotice sentence={text} className={cn("whitespace-nowrap text-ui-secondary", compact && "[&_span[title]]:sr-only")} /></span>;
}

export function RunMarks({ command, state, evidence, refreshFailed }: { command?: LogDecisionCommand; state: RunResource["state"]; evidence: readonly string[] | undefined; refreshFailed: string }) {
  const missing = evidence?.join(" · ");
  return <>
    {command !== undefined && command.state !== "refused" && <CommandNote command={command} className={command.state === "settled" ? "sr-only" : "whitespace-nowrap text-ui-secondary"} />}
    {evidence !== undefined && state === "failed" && <HeaderMark text={refreshFailed} />}
    {evidence !== undefined && state === "loading" && <span role="status"><DelayedSpinner /><span className="sr-only">Refreshing</span></span>}
    {state === "loaded" && missing && <HeaderMark text={missing} />}
  </>;
}

export function RunActionControls({ selection, onAction, filingAttempts, detail, retry }: {
  selection: LogSelection; onAction?: DashboardActionHandler; filingAttempts?: RunDetail["filingAttempts"]; detail?: RunDetail; retry: RetryControls;
}) {
  return <span role="group" aria-label="Run actions" className="flex items-center gap-[inherit] empty:hidden">
    <MemberRunControls selection={selection} onAction={onAction} filingAttempts={filingAttempts} controlsReady={retry.enabled} />
    {detail?.ocrReviewChanges !== undefined && <Notice sticky tone="warning" title="Earlier review changes no longer apply" description="Review the new values." />}
    {detail?.childRetry !== undefined && <IconButton size="md" label={detail.childRetry.label}
      icon={<RotateCcw aria-hidden className="size-4" />} disabled={retry.onChild === undefined} onClick={retry.onChild} />}
    {retry.batch !== undefined && <IconButton size="md" label={retry.batch.label} icon={<RotateCcw aria-hidden className="size-4" />} disabled={retry.onBatchMember === undefined} onClick={retry.onBatchMember} />}
    {retry.action !== undefined && onAction !== undefined && <IconButton size="md" label={retry.action.label} icon={<RotateCcw aria-hidden className="size-4" />} disabled={!retry.enabled} onClick={retry.run} />}
  </span>;
}
