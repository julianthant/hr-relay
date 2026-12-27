import { Fragment, memo, type Ref } from "react";
import { Virtuoso, type VirtuosoHandle } from "react-virtuoso";
import { QueueMark } from "./queue-mark.js";
import { dsBorder, dsRadius, dsFocus, dsText } from "../../ds/theme/tokens.js";
import { cn } from "../../lib/class-names.js";
import { BareButton, Tooltip } from "../../ds/ui.js";
import type { QueueBusinessOutcome } from "../shared/status/status-model.js";
import { NO_MEMBERS, type QueueActionsOf } from "./queue-members-model.js";
import { queueLineKey, queueRowPropsEqual, warnedCount, type QueueLine } from "./queue-lines-model.js";
import type { QueueItemGroup, QueueSurfaceWire } from "./queue-model.js";
import { QueueRow } from "./queue-row.js";
import type { QueueHandlers, QueueViewState } from "./queue.js";

export interface QueueLineContext {
  readonly onToggleDone: () => void;
  readonly state: QueueViewState;
  readonly handlers: QueueHandlers;
  readonly actionsOf: QueueActionsOf;
  readonly workflowLabelOf: (workflowId: string) => string;
  readonly outcomes: ReadonlyMap<string, QueueBusinessOutcome> | undefined;
  readonly itemByRunId: ReadonlyMap<string, QueueItemGroup>;
  readonly membersOf: ReadonlyMap<string, QueueSurfaceWire[]>;
}

const QUEUE_WINDOW_FROM = 100;

const MemoQueueRow = memo(QueueRow, queueRowPropsEqual);

function bandLine({ band, count }: Extract<QueueLine, { kind: "band" }>) {
  const warned = band.key === "finished" ? warnedCount(band.rows) : 0;
  return <h3 data-queue-band={band.key}
    className={cn(
      dsText.title,
      "m-0 flex items-center gap-[var(--ds-space-base)] px-[var(--ds-space-loose)] pb-[var(--ds-space-snug)]",
      "pt-5 first:pt-[var(--ds-space-base)] [[data-index='0']_&]:pt-[var(--ds-space-base)] font-normal text-[color:var(--ds-fg-muted)]",
    )}
  >
    {band.label}
    <span>{count}</span>
    {warned > 0 && <span>· {warned} with warnings</span>}
  </h3>;
}

function foldLine(hidden: number, onToggle: () => void) {
  return <BareButton type="button" data-queue-fold aria-expanded={hidden === 0} onClick={onToggle}
    className={cn(dsText.meta, dsFocus, "ml-[var(--ds-space-loose)] cursor-pointer rounded-sm",
      "py-[var(--ds-space-tight)] text-[color:var(--ds-fg-muted)] hover:text-[color:var(--ds-fg)]")}>
    {hidden === 0 ? "Show fewer" : `Show ${String(hidden)} more`}
  </BareButton>;
}

function rowLine(surface: Extract<QueueLine, { kind: "row" }>["surface"], ctx: QueueLineContext) {
  const { state, handlers, actionsOf, workflowLabelOf, outcomes, itemByRunId, membersOf } = ctx;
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
  if (line.kind === "fold") return foldLine(line.hidden, ctx.onToggleDone);
  if (line.kind === "band") return bandLine(line);
  if (line.kind !== "start") return rowLine(line.surface, ctx);
  const title = line.start.people.join(", ") || "Start failed";
  return <div className="px-[var(--ds-space-cozy)] pb-[var(--ds-space-base)]">
    <div role="group" className={cn("queue-row flex min-w-0 flex-col overflow-hidden border", dsRadius.lg, dsBorder.base)}>
      <div data-queue-body className="queue-row-body flex min-w-0 flex-col gap-[var(--ds-space-tight)] px-[var(--ds-space-cozy)] py-2.5">
        <div className="queue-row-lines relative flex min-h-5 min-w-0 items-center gap-[var(--ds-space-base)]">
          <QueueMark status="failed" paused={false} />
          <Tooltip content={title} whenCut variant="wrap">
            <span data-demo-row-title role="group" aria-label={title} tabIndex={0} className={cn(dsText.title, dsFocus, "min-w-0 truncate font-medium")}>{title}</span>
          </Tooltip>
        </div>
        <span className={dsText.meta}>{ctx.workflowLabelOf(line.start.workflowId)} · No run was created</span>
      </div>
    </div>
  </div>;
}

function queueItemKeyOf(_: number, line: QueueLine, ctx: QueueLineContext): string {
  return queueLineKey(line, ctx.itemByRunId);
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
  if (lines.length <= QUEUE_WINDOW_FROM) return <>{lines.map(line => <Fragment key={queueLineKey(line, ctx.itemByRunId)}>{queueLineView(line, ctx)}</Fragment>)}</>;
  if (scroller === null) return null;
  return <Virtuoso ref={listRef} customScrollParent={scroller} data={lines} context={ctx} increaseViewportBy={400}
    computeItemKey={queueItemKeyOf} itemContent={queueItemContent} />;
}
