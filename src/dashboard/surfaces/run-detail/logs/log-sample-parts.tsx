import { ArrowLeft, Info, RotateCcw } from "lucide-react";
import { UNAVAILABLE_WORKFLOW_LABEL } from "../../../../models/dashboard/projection.js";
import { Badge, DelayedSpinner, FailureNotice, IconButton, Notice, Tooltip } from "../../../ds/ui.js";
import { dsFocus } from "../../../ds/theme/tokens.js";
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
import { FilingAttemptLinks, MemberRunControls } from "./log-member-controls.js";
import type { LogSelection } from "./log-selection-model.js";
import type { RunCommands, RunDetail, RunResource } from "./log-sample-model.js";

type Row = LogSelection["row"];

const PARENT_TEXT_YIELDS = "group-[:not([data-measuring]):has([data-refresh-failed])]/head:hidden";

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
    text={<span className={cn("min-w-0 truncate", PARENT_TEXT_YIELDS)}>{parentRun.title}</span>} onClick={() => onOpenLinked(parentRun)} />}
    {filingAttempts !== undefined && <FilingAttemptLinks history={filingAttempts} runId={runId} />}</>;
}

export function RunMarks({ answerUnseen = false, state, evidence }: { answerUnseen?: boolean; state: RunResource["state"]; evidence: readonly string[] | undefined }) {
  const missing = evidence?.join(" · ");
  return <>
    {missing && <Tooltip side="bottom" content={missing}>
      <span tabIndex={0} className={cn("inline-flex size-6 shrink-0 items-center justify-center rounded text-ui-muted", dsFocus)}><Info aria-hidden className="size-3.5" /><span className="sr-only">{missing}</span></span>
    </Tooltip>}
    {answerUnseen && <Badge tone="warning">Not confirmed</Badge>}
    {evidence !== undefined && <span data-logs-stale className="inline-flex min-w-4 shrink-0 items-center justify-center">
      {state === "loading" && <DelayedSpinner />}
      {state === "failed" && <span data-refresh-failed><FailureNotice sentence="Couldn't refresh logs" className="whitespace-nowrap text-ui-secondary" /></span>}
    </span>}
  </>;
}

export function RunNote({ command }: { command?: LogDecisionCommand }) {
  if (command === undefined || command.state === "refused") return null;
  return <CommandNote command={command} className={command.state === "settled" ? "sr-only" : "mt-0.5 text-ui-secondary"} />;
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
