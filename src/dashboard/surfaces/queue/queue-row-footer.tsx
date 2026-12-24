import { cn } from "../../lib/class-names.js";
import { formatTime } from "../../lib/date-format.js";
import { useServedView } from "../../state/served-clock.js";
import { dsBorder, dsText } from "../../ds/theme/tokens.js";
import { Tooltip } from "../../ds/ui.js";
import { isTerminalQueueStatus } from "../../../models/dashboard/projection.js";
import { runTiming } from "../shared/status/format.js";
import { runDisplayId } from "../shared/status/run-display-model.js";
import { QueueAttemptSelector } from "./queue-chips.js";
import { QueueButtons, RetryFailed, type Retries } from "./queue-row-actions.js";
import type { QueueRowProps, RowDerived } from "./queue-row.js";

function RunTimingText({ surface, nowIso }: { surface: Parameters<typeof runTiming>[0]; nowIso: string }) {
  const text = useServedView(nowIso, now => runTiming(surface, now, isTerminalQueueStatus)?.text);
  return <Tooltip content={runTiming(surface, nowIso, isTerminalQueueStatus)?.title} variant="wrap">
    <span data-queue-duration className="shrink-0 whitespace-nowrap">{text}</span>
  </Tooltip>;
}

function timed({ surface, batch, state }: QueueRowProps): boolean {
  const run = batch ?? surface;
  if (batch === undefined && isTerminalQueueStatus(run.status) && run.endedAt.state === "absent") return false;
  return runTiming(run, state.nowIso, isTerminalQueueStatus) !== undefined;
}

function RunId({ row: { surface, batch } }: { row: QueueRowProps }) {
  const [full, short] = batch === undefined ? [surface.traceId, runDisplayId(surface.runId, surface.traceId)] : [`Batch ${batch.id}`, `Batch ${batch.id.slice(0, 8)}`];
  return <Tooltip content={full} variant="wrap">
    <span data-queue-run-id className="min-w-0 truncate text-[color:var(--ds-fg-secondary)] max-[1099px]:hidden">{short}</span>
  </Tooltip>;
}

function FooterButtons({ row: { surface, handlers: { onAction } }, derived }: { row: QueueRowProps; derived: RowDerived }) {
  const retries: Retries = surface.surfaceKind !== "operation" ? [] : derived.members.flatMap(member => derived.actionsOf(member)
    .filter(action => action.kind === "command" && action.key === "retry-member")
    .map(action => async () => { await onAction?.(action, { runId: member.runId, expectedVersion: member.rowRevision }); }));
  return <QueueButtons name={derived.title} surface={surface} actions={derived.actions} onAction={onAction}
    className="flex shrink-0 cursor-default items-center gap-[var(--ds-space-hair)]">
    {retries.length > 0 && <RetryFailed retries={retries} />}
  </QueueButtons>;
}

export function QueueRowFooter({ row, derived }: { row: QueueRowProps; derived: RowDerived }) {
  const { surface, batch, itemGroup, handlers, state } = row;
  const run = batch ?? surface;
  return <div data-queue-row-footer className={cn(dsText.meta, dsBorder.subtle,
    "flex items-center gap-[var(--ds-space-base)] border-t bg-[var(--ds-recess-bg)] px-[var(--ds-space-cozy)] py-[var(--ds-space-tight)] tabular-nums text-[color:var(--ds-fg-muted)]")}>
    <div className="flex min-h-[var(--ds-h-sm)] min-w-0 flex-1 items-center gap-[var(--ds-space-base)]">
      <time data-queue-time className="shrink-0 whitespace-nowrap">{formatTime(run.startedAt)}</time>
      {batch === undefined && <QueueAttemptSelector title={derived.title} surface={surface} item={itemGroup} selectedRunId={String(surface.runId)} onSelect={handlers.onSelect} />}
      <RunId row={row} />
      {timed(row) && <RunTimingText surface={run} nowIso={state.nowIso} />}
    </div>
    {batch === undefined && <FooterButtons row={row} derived={derived} />}
  </div>;
}
