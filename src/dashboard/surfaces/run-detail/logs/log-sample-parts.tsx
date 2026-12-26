import type { ReactNode } from "react";
import { ArrowLeft, Info, RotateCcw, TriangleAlert } from "lucide-react";
import { UNAVAILABLE_WORKFLOW_LABEL } from "../../../../models/dashboard/projection.js";
import { ERROR_CATALOG } from "../../../../models/failures/error-catalog.js";
import { Banner, EmptyState, IconButton, Notice, Spinner, Tooltip } from "../../../ds/ui.js";
import { dsIcon } from "../../../ds/theme/tokens.js";
import { formatDuration } from "../../../lib/date-format.js";
import { useServedView } from "../../../state/served-clock.js";
import type { DashboardActionHandler } from "../../shared/actions/actions.js";
import { elapsedSecondsBetween } from "../../shared/status/format.js";
import type { LinkedRunWire } from "../../queue/queue-model.js";
import { RunStateChips } from "../run-state-chips.js";
import { LogActionButton } from "./log-action-button.js";
import { CommandNote } from "./log-decision.js";
import type { LogDecisionCommand, UnconfirmedAnswer } from "./log-feed-model.js";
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
    aria-label={`Back to ${parentRun.title}`}
    className="log-group-back shrink" icon={<ArrowLeft aria-hidden className="size-4 shrink-0" />}
    text={<span className="grid min-w-8 grid-cols-[minmax(0,max-content)]">
      <Tooltip content={`Back to ${parentRun.title}`} whenCut><span className="min-w-0 truncate">{parentRun.title}</span></Tooltip>
    </span>} onClick={() => onOpenLinked(parentRun)} />}
    {filingAttempts !== undefined && <FilingAttemptLinks history={filingAttempts} runId={runId} />}</>;
}

function RunFact({ icon, children }: { icon?: ReactNode; children: ReactNode }) {
  return <span className="flex min-w-0 items-center gap-2 text-[13px] leading-6 text-ui-secondary [&>svg]:size-3.5 [&>svg]:shrink-0">{icon}{children}</span>;
}

export function RunNotices({ setupProblem, evidence = [], command }: {
  setupProblem?: string; evidence?: readonly string[]; command?: LogDecisionCommand;
}) {
  const answer = command === undefined || command.state === "refused" ? undefined : command;
  return <div data-run-notices className="flex flex-wrap items-center gap-x-4 empty:hidden">
    {setupProblem !== undefined && <Banner tone="warning" title={setupProblem} className="basis-full" />}
    {answer && <CommandNote command={answer} className={answer.state === "settled" ? "sr-only" : "basis-full text-ui-secondary"} />}
    {evidence.length > 0 && <RunFact icon={<Info aria-hidden className="text-ui-muted" />}>{evidence.join(" · ")}</RunFact>}
  </div>;
}

export function LogsNotLoaded({ sentence = ERROR_CATALOG.LOGS_READ_FAILED_TITLE.text }: { sentence?: string }) {
  return <div className="grid h-full flex-1 place-content-center">
    <div role="alert"><EmptyState icon={<TriangleAlert aria-hidden />} title={sentence} /></div>
  </div>;
}

export function LogNotices({ unconfirmed }: { unconfirmed?: UnconfirmedAnswer }) {
  if (unconfirmed === undefined) return null;
  return <div data-log-notices tabIndex={-1} className="shrink-0 border-b border-ui-stroke px-4 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ui-info">
    <div className="flex min-h-[var(--ds-h-sm)] items-center justify-between gap-2">
      <RunFact icon={unconfirmed.replaying && <Spinner />}><span role="status">{unconfirmed.replaying ? "Pending" : "Answer not confirmed yet"}</span></RunFact>
      {unconfirmed.replay && !unconfirmed.replaying && <IconButton size="sm" variant="ghost" label="Send the same answer again"
        icon={<RotateCcw aria-hidden className={dsIcon.sm} />} onClick={event => {
          event.currentTarget.closest<HTMLElement>("[data-log-notices]")?.focus();
          unconfirmed.replay?.();
        }} />}
    </div>
  </div>;
}

export function RunActionControls({ selection, onAction, filingAttempts, detail, retry }: {
  selection: LogSelection; onAction?: DashboardActionHandler; filingAttempts?: RunDetail["filingAttempts"]; detail?: RunDetail; retry: RetryControls;
}) {
  return <span role="group" aria-label="Run actions" className="flex items-center gap-[inherit] empty:hidden">
    <MemberRunControls selection={selection} onAction={onAction} filingAttempts={filingAttempts} controlsReady={retry.enabled} />
    {detail?.ocrReviewChanges !== undefined && <Notice sticky tone="warning" title="Earlier review changes no longer apply" />}
    {detail?.childRetry !== undefined && <IconButton size="md" label={detail.childRetry.label}
      icon={<RotateCcw aria-hidden className="size-4" />} disabled={retry.onChild === undefined} onClick={retry.onChild} />}
    {retry.batch !== undefined && <IconButton size="md" label={retry.batch.label} icon={<RotateCcw aria-hidden className="size-4" />} disabled={retry.onBatchMember === undefined} onClick={retry.onBatchMember} />}
    {retry.action !== undefined && onAction !== undefined && <IconButton size="md" label={retry.action.label} icon={<RotateCcw aria-hidden className="size-4" />} disabled={!retry.enabled} onClick={retry.run} />}
  </span>;
}
