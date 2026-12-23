import type { ReactNode } from "react";
import { ArrowLeft, CircleAlert, Info, RotateCcw } from "lucide-react";
import { UNAVAILABLE_WORKFLOW_LABEL } from "../../../../models/dashboard/projection.js";
import { Banner, FailureNotice, IconButton, Notice, Tooltip } from "../../../ds/ui.js";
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
import type { AnswerMark, RunCommands, RunDetail, RunResource } from "./log-sample-model.js";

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
    aria-label={`Back to ${parentRun.title}`}
    className="max-w-48" icon={<ArrowLeft aria-hidden className="size-4 shrink-0" />}
    text={<Tooltip content={`Back to ${parentRun.title}`} whenCut><span className="min-w-0 truncate">{parentRun.title}</span></Tooltip>} onClick={() => onOpenLinked(parentRun)} />}
    {filingAttempts !== undefined && <FilingAttemptLinks history={filingAttempts} runId={runId} />}</>;
}

function RunFact({ icon, className, children }: { icon: ReactNode; className?: string; children: ReactNode }) {
  return <span className={cn("flex min-w-0 items-center gap-2 text-[13px] leading-6 text-ui-secondary [&>svg]:size-3.5 [&>svg]:shrink-0", className)}>{icon}{children}</span>;
}

export function RunNotices({ setupProblem, refreshFailed = false, evidence = [], answerMark, command }: {
  setupProblem?: string; refreshFailed?: boolean; evidence?: readonly string[]; answerMark?: AnswerMark; command?: LogDecisionCommand;
}) {
  const answer = command === undefined || command.state === "refused" ? undefined : command;
  return <div data-run-notices className="flex flex-wrap items-center gap-x-4 empty:hidden">
    {setupProblem !== undefined && <Banner tone="warning" title={setupProblem} className="basis-full" />}
    {answer && <CommandNote command={answer} className={answer.state === "settled" ? "sr-only" : "basis-full text-ui-secondary"} />}
    {answerMark && <RunFact icon={<CircleAlert aria-hidden className="text-[color:var(--ds-status-waiting-fg)]" />} className={answerMark === "in-view" ? "invisible order-last" : undefined}>Not confirmed</RunFact>}
    {refreshFailed && <FailureNotice sentence="Couldn't refresh logs" className="text-ui-secondary" />}
    {evidence.length > 0 && <RunFact icon={<Info aria-hidden className="text-ui-muted" />}>{evidence.join(" · ")}</RunFact>}
  </div>;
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
