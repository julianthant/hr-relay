import { Fragment, memo, type Ref } from "react";
import { Virtuoso, type VirtuosoHandle } from "react-virtuoso";
import { dsBorder, dsRadius, dsText } from "../../ds/theme/tokens.js";
import { cn } from "../../lib/class-names.js";
import { dayLabel } from "../shared/status/format.js";
import type { QueueBusinessOutcome } from "../shared/status/status-model.js";
import { NO_MEMBERS, type QueueActionsOf } from "./queue-members-model.js";
import { queueLineKey, queueRowPropsEqual, type QueueDigest, type QueueLine } from "./queue-lines-model.js";
import type { QueueItemGroup, QueueSurfaceWire } from "./queue-model.js";
import { QueueRow } from "./queue-row.js";
import type { QueueHandlers, QueueViewState } from "./queue.js";

export type QueueLineContext = readonly [
  day: string,
  isToday: boolean,
  grouped: boolean,
  digest: QueueDigest,
  state: QueueViewState,
  handlers: QueueHandlers,
  actionsOf: QueueActionsOf,
  workflowLabelOf: (workflowId: string) => string,
  outcomes: ReadonlyMap<string, QueueBusinessOutcome> | undefined,
  itemByRunId: ReadonlyMap<string, QueueItemGroup>,
  membersOf: ReadonlyMap<string, QueueSurfaceWire[]>,
];

const QUEUE_WINDOW_FROM = 100;

const MemoQueueRow = memo(QueueRow, queueRowPropsEqual);

function digestLine([day, isToday, grouped, [done, warned, failed, cancelled]]: QueueLineContext) {
  return <div data-queue-digest
    className={cn(
      dsText.meta,
      "mx-[var(--ds-space-cozy)] mt-[var(--ds-space-base)] flex flex-wrap items-center border border-dashed",
      "gap-x-[var(--ds-space-cozy)] gap-y-[var(--ds-space-tight)] px-[var(--ds-space-cozy)] py-[var(--ds-space-snug)]",
      dsRadius.md,
      dsBorder.base,
      "text-[color:var(--ds-fg-muted)]",
    )}
  >
    <span className="font-semibold text-[color:var(--ds-fg-secondary)]">{isToday ? "Today:" : `${dayLabel(day)}:`}</span>
    <span title={grouped ? "Completed Queue rows; each Lookup batch counts once. Run totals remain in the status filters." : undefined}>
      <span className="font-semibold text-[color:var(--ds-success-fg)]">{done}</span> completed
    </span>
    {warned > 0 && <span className="text-[color:var(--ds-status-waiting-fg)]"><span className="font-semibold">{warned}</span> with warnings</span>}
    {failed > 0 && <span className="text-[color:var(--ds-status-failed-fg)]"><span className="font-semibold">{failed}</span> failed</span>}
    {cancelled > 0 && <span><span className="font-semibold">{cancelled}</span> cancelled</span>}
  </div>;
}

function bandLine(band: Extract<QueueLine, { kind: "band" }>["band"], isToday: boolean, grouped: boolean) {
  return <div data-queue-band={band.key}
    className={cn(
      dsText.caps,
      "mx-[var(--ds-space-cozy)] mt-[var(--ds-space-loose)] mb-[var(--ds-space-snug)] flex items-center gap-[var(--ds-space-base)] !font-semibold !uppercase tracking-[var(--ds-tracking-caps)]",
      band.key === "attention"
        ? "!text-[color:var(--ds-status-waiting-fg)]"
        : "!text-[color:var(--ds-fg-muted)]",
    )}
  >
    {band.key === "finished" && !isToday ? "Finished" : band.label}
    <span
      title={grouped ? "Displayed rows; each Lookup batch counts once." : undefined}
      className={cn(
        dsText.nums,
        dsText.micro,
        "inline-flex h-[var(--ds-h-xs)] items-center rounded-full border px-[var(--ds-space-snug)]",
        band.key === "attention" ? "border-[color:var(--ds-status-waiting-border)]" : dsBorder.base,
      )}
    >
      {band.rows.length}
    </span>
    <span aria-hidden className="h-px flex-1 bg-[var(--ds-border-subtle)]" />
  </div>;
}

function rowLine(surface: Extract<QueueLine, { kind: "row" }>["surface"], ctx: QueueLineContext) {
  const [, , , , state, handlers, actionsOf, workflowLabelOf, outcomes, itemByRunId, membersOf] = ctx;
  if ("kind" in surface) return <MemoQueueRow batch={surface} surface={surface.representative}
    state={state} handlers={handlers} actionsOf={actionsOf} workflowLabelOf={workflowLabelOf} />;
  const item = itemByRunId.get(String(surface.runId));
  if (item === undefined) throw new Error(`queue row lost item ${String(surface.itemId)}`);
  const selectedAttempt = item.attempts.find((attempt) => String(attempt.runId) === state.selectedRunId);
  const visible = selectedAttempt ?? item.representative;
  return <MemoQueueRow
    surface={visible}
    outcome={outcomes?.get(String(visible.runId))}
    itemGroup={item}
    members={membersOf.get(String(visible.runId)) ?? NO_MEMBERS}
    membersOf={membersOf}
    state={state}
    handlers={handlers}
    actionsOf={actionsOf}
    workflowLabelOf={workflowLabelOf}
  />;
}

function queueLineView(line: QueueLine, ctx: QueueLineContext) {
  if (line.kind === "digest") return digestLine(ctx);
  if (line.kind === "band") return bandLine(line.band, ctx[1], ctx[2]);
  return rowLine(line.surface, ctx);
}

function queueItemKeyOf(_: number, line: QueueLine, ctx: QueueLineContext): string {
  return queueLineKey(line, ctx[9]);
}

function queueItemContent(_: number, line: QueueLine, ctx: QueueLineContext) {
  return <div className="flow-root">{queueLineView(line, ctx)}</div>;
}

export function QueueLineList({ lines, ctx, scroller, listRef }: {
  lines: readonly QueueLine[];
  ctx: QueueLineContext;
  scroller: HTMLDivElement | null;
  listRef: Ref<VirtuosoHandle>;
}) {
  if (lines.length <= QUEUE_WINDOW_FROM) return <>{lines.map(line => <Fragment key={queueLineKey(line, ctx[9])}>{queueLineView(line, ctx)}</Fragment>)}</>;
  if (scroller === null) return null;
  return <Virtuoso ref={listRef} customScrollParent={scroller} data={lines} context={ctx} increaseViewportBy={400}
    computeItemKey={queueItemKeyOf} itemContent={queueItemContent} />;
}
