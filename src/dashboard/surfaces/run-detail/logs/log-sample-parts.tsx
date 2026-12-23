import type { ReactNode } from "react";
import { ArrowLeft, RotateCcw } from "lucide-react";
import { UNAVAILABLE_WORKFLOW_LABEL } from "../../../../models/dashboard/projection.js";
import { Badge, Button, IconButton, Notice } from "../../../ds/ui.js";
import { formatDuration } from "../../../lib/date-format.js";
import { useServedView } from "../../../state/served-clock.js";
import type { DashboardActionHandler } from "../../shared/actions/actions.js";
import { elapsedSecondsBetween } from "../../shared/status/format.js";
import type { LinkedRunWire } from "../../queue/queue-model.js";
import { RunStateChips } from "../run-state-chips.js";
import { LogActionButton } from "./log-action-button.js";
import { FilingAttemptLinks, MemberRunControls } from "./log-member-controls.js";
import type { LogSelection } from "./log-selection-model.js";
import type { RunCommands, RunDetail, RunResource } from "./log-sample-model.js";
import { rereadFrom } from "./log-reread-model.js";

const WRAPPED = "h-auto min-h-[var(--ds-h-xs)] max-w-full shrink py-px leading-4! whitespace-normal [overflow-wrap:anywhere]";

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

export function RunFeedback({ command, replay, state, snapshot, onReread }: {
  command?: Pick<NonNullable<RunResource["command"]>, "state" | "feedback">; replay?: RunResource["replay"];
  state: RunResource["state"]; snapshot?: Pick<NonNullable<RunResource["snapshot"]>, "unavailableEvidence">; onReread?: () => void;
}) {
  const refreshFailed = state === "failed" && snapshot !== undefined && <>
    <Badge role="alert" tone="warning">Couldn't refresh logs</Badge>
    {onReread && <Button size="sm" aria-label="Refresh logs" onClick={event => rereadFrom(event.currentTarget, onReread)}>Refresh</Button>}
  </>;
  if (command) return <>{refreshFailed}
    <Badge tone="neutral" className={WRAPPED}>{command.state === "pending" ? "Pending" : command.feedback}</Badge>
    {replay && <Button size="sm" onClick={replay}>Replay exact decision</Button>}</>;
  if (refreshFailed) return refreshFailed;
  if (state === "loading" && snapshot) return <Badge tone="neutral">Refreshing</Badge>;
  return <>{snapshot?.unavailableEvidence.map(message => <Badge key={message} tone="neutral" className={WRAPPED}>{message}</Badge>)}</>;
}

export function RunActionControls({ selection, onAction, filingAttempts, detail, retry, feedback }: {
  selection: LogSelection; onAction?: DashboardActionHandler; filingAttempts?: RunDetail["filingAttempts"]; detail?: RunDetail; retry: RetryControls; feedback: ReactNode;
}) {
  return <>
    <MemberRunControls selection={selection} onAction={onAction} filingAttempts={filingAttempts} controlsReady={retry.enabled} />
    {detail?.ocrReviewChanges !== undefined && <Notice sticky tone="warning" title="Earlier review changes no longer apply" description="Review the new values." />}
    {detail?.childRetry !== undefined && <IconButton size="md" label={detail.childRetry.label}
      icon={<RotateCcw aria-hidden className="size-4" />} disabled={retry.onChild === undefined} onClick={retry.onChild} />}
    {retry.batch !== undefined && <IconButton size="md" label={retry.batch.label} icon={<RotateCcw aria-hidden className="size-4" />} disabled={retry.onBatchMember === undefined} onClick={retry.onBatchMember} />}
    {retry.action !== undefined && onAction !== undefined && <IconButton size="md" label={retry.action.label} icon={<RotateCcw aria-hidden className="size-4" />} disabled={!retry.enabled} onClick={retry.run} />}
    {feedback}
  </>;
}
