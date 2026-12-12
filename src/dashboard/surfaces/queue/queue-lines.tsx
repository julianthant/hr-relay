import { memo, type Ref } from "react";
import { Virtuoso, type VirtuosoHandle } from "react-virtuoso";
import { dsBorder, dsRadius, dsText } from "../../ds/ui.js";
import { cn } from "../../lib/utils.js";
import { dayLabel } from "../shared/status/format.js";
import type { QueueBusinessOutcome } from "../shared/status/status-model.js";
import { NO_MEMBERS, type QueueActionsOf } from "./queue-members-model.js";
import { queueLineKey, queueRowPropsEqual, type QueueDigest, type QueueLine } from "./queue-lines-model.js";
import type { QueueItemGroup, QueueSurfaceWire } from "./queue-model.js";
import { QueueRow } from "./queue-row.js";
import type { QueueHandlers, QueueViewState } from "./queue.js";

export interface QueueLineContext {
  readonly state: QueueViewState;
  readonly handlers: QueueHandlers;
  readonly actionsOf: QueueActionsOf;
  readonly workflowLabelOf: (workflowId: string) => string;
  readonly outcomes: ReadonlyMap<string, QueueBusinessOutcome> | undefined;
  readonly itemByRunId: ReadonlyMap<string, QueueItemGroup>;
  readonly membersOf: ReadonlyMap<string, QueueSurfaceWire[]>;
  readonly day: string;
  readonly isToday: boolean;
  readonly grouped: boolean;
  readonly digest: QueueDigest;
}

const MemoQueueRow = memo(QueueRow, queueRowPropsEqual);

function DigestLine({ ctx }: { ctx: QueueLineContext }) {
  const { digest, grouped, isToday, day } = ctx;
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
      <span className="font-semibold text-[color:var(--ds-success-fg)]">{digest.done}</span> completed
    </span>
    {digest.warned > 0 && <span className="text-[color:var(--ds-status-waiting-fg)]"><span className="font-semibold">{digest.warned}</span> with warnings</span>}
    {digest.failed > 0 && <span className="text-[color:var(--ds-status-failed-fg)]"><span className="font-semibold">{digest.failed}</span> failed</span>}
    {digest.cancelled > 0 && <span><span className="font-semibold">{digest.cancelled}</span> cancelled</span>}
  </div>;
}

function BandLine({ band, ctx }: { band: Extract<QueueLine, { kind: "band" }>["band"]; ctx: QueueLineContext }) {
  return <div data-queue-band={band.key}
    className={cn(
      dsText.caps,
      "mx-[var(--ds-space-cozy)] mt-[var(--ds-space-loose)] mb-[var(--ds-space-snug)] flex items-center gap-[var(--ds-space-base)] !font-semibold !uppercase tracking-[var(--ds-tracking-caps)]",
      band.key === "attention"
        ? "!text-[color:var(--ds-status-waiting-fg)]"
        : "!text-[color:var(--ds-fg-muted)]",
    )}
  >
    {band.key === "finished" && !ctx.isToday ? "Finished" : band.label}
    <span
      title={ctx.grouped ? "Displayed rows; each Lookup batch counts once." : undefined}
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

function RowLine({ surface, ctx }: { surface: Extract<QueueLine, { kind: "row" }>["surface"]; ctx: QueueLineContext }) {
  const { state, handlers, actionsOf, workflowLabelOf, itemByRunId, membersOf } = ctx;
  if ("kind" in surface) return <MemoQueueRow batch={surface} surface={surface.representative}
    state={state} handlers={handlers} actionsOf={actionsOf} workflowLabelOf={workflowLabelOf} />;
  const item = itemByRunId.get(String(surface.runId));
  if (item === undefined) throw new Error(`queue row lost item ${String(surface.itemId)}`);
  const selectedAttempt = item.attempts.find((attempt) => String(attempt.runId) === state.selectedRunId);
  const visible = selectedAttempt ?? item.representative;
  return <MemoQueueRow
    surface={visible}
    outcome={ctx.outcomes?.get(String(visible.runId))}
    itemGroup={item}
    members={membersOf.get(String(visible.runId)) ?? NO_MEMBERS}
    membersOf={membersOf}
    state={state}
    handlers={handlers}
    actionsOf={actionsOf}
    workflowLabelOf={workflowLabelOf}
  />;
}

function QueueLineView({ line, ctx }: { line: QueueLine; ctx: QueueLineContext }) {
  if (line.kind === "digest") return <DigestLine ctx={ctx} />;
  if (line.kind === "band") return <BandLine band={line.band} ctx={ctx} />;
  return <RowLine surface={line.surface} ctx={ctx} />;
}

function queueItemKeyOf(_: number, line: QueueLine, ctx: QueueLineContext): string {
  return queueLineKey(line, ctx.itemByRunId);
}

function queueItemContent(_: number, line: QueueLine, ctx: QueueLineContext) {
  return <div className="flow-root"><QueueLineView line={line} ctx={ctx} /></div>;
}

export function QueueLineList({ lines, ctx, windowed, scroller, listRef }: {
  lines: readonly QueueLine[];
  ctx: QueueLineContext;
  windowed: boolean;
  scroller: HTMLDivElement | null;
  listRef: Ref<VirtuosoHandle>;
}) {
  if (!windowed) return <>{lines.map(line => <QueueLineView key={queueLineKey(line, ctx.itemByRunId)} line={line} ctx={ctx} />)}</>;
  if (scroller === null) return null;
  return <Virtuoso ref={listRef} customScrollParent={scroller} data={lines} context={ctx} increaseViewportBy={400}
    computeItemKey={queueItemKeyOf} itemContent={queueItemContent} />;
}
