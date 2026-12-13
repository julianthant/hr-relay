import { memo, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Virtuoso, type VirtuosoHandle } from "react-virtuoso";
import { FileText } from "lucide-react";
import { Button, EmptyState } from "../../ds/ui.js";
import { dsBorder, dsIcon, dsRadius, dsSize, dsSurface, dsText } from "../../ds/theme/tokens.js";
import { cn } from "../../lib/class-names.js";
import type { QueueMemberSelection, QueueRecordMember } from "../../../models/dashboard/projection.js";
import type { DashboardActionHandler } from "../shared/actions/actions.js";
import { dayLabel } from "../shared/status/format.js";
import { dsStatusOf, type ProposedStatus, type QueueBusinessOutcome } from "../shared/status/status-model.js";
import {
  bandOf, NO_ACTIONS, NO_MEMBERS, partition, queueDisplayGroups, queueItemLayout,
  type LinkedRunWire, type QueueActionsOf, type QueueBatch, type QueueOrder, type QueueSortKey, type QueueSurfaceWire,
} from "./queue-model.js";
import { QueueRow } from "./queue-row.js";

export interface QueueViewState {
  selectedRunId?: string;
  selectedMember?: QueueMemberSelection;
  openWells: ReadonlySet<string>;
  panelWorkflowId?: string;
  nowIso: string;
}

export interface QueueHandlers {
  onSetBatchGrouping?: (batch: QueueBatch, grouped: boolean) => Promise<void>;
  onSelect: (runId: string) => void;
  onOpenMember?: (member: QueueRecordMember) => void;
  onAction?: DashboardActionHandler;
  onToggleWell?: (runId: string) => void;
  onOpenRoster?: (runId: string) => void;
  onPreviewAction?: (action: 'retry' | 'delete', ids: readonly string[]) => void;
  onOpenParent?: (parent: NonNullable<QueueSurfaceWire["parent"]>) => void;
  onOpenLinked?: (link: LinkedRunWire) => void;
  onRenameTitle?: (runId: string, name: string) => void;
}

export type QueueFilterScope = { kind: "needsYou" } | { kind: "status"; word: string };

interface QueueListing {
  sort?: QueueSortKey;
  order?: QueueOrder;
  sortNowIso?: string;
  filter?: QueueFilterScope;
}

interface QueuePanelDay {
  panelLabel: string;
  day: string;
  isToday?: boolean;
  onStartRun?: () => void;
}

const MemoQueueRow = memo(QueueRow, (before, after) => {
  const shallowEqual = (left: object, right: object): boolean => {
    const entries = Object.entries(left);
    return entries.length === Object.keys(right).length
      && entries.every(([key, value]) => value === Reflect.get(right, key));
  };
  const { state: beforeState, handlers: beforeHandlers, ...beforeProps } = before;
  const { state: afterState, handlers: afterHandlers, ...afterProps } = after;
  const { selectedRunId: beforeSelected, ...beforeView } = beforeState;
  const { selectedRunId: afterSelected, ...afterView } = afterState;
  if (!shallowEqual(beforeProps, afterProps) || !shallowEqual(beforeHandlers, afterHandlers)
    || !shallowEqual(beforeView, afterView)) return false;
  if (beforeSelected === afterSelected) return true;
  const belongs = (id: string | undefined): boolean => {
    if (id === undefined) return false;
    if (String(after.surface.runId) === id || after.itemGroup?.attempts.some(attempt => String(attempt.runId) === id)
      || after.members?.some(member => String(member.runId) === id)
      || after.batch?.items.some(item => item.attempts.some(attempt => attempt.runId === id))) return true;
    const descendants = new Set([String(after.surface.runId)]);
    for (const parentId of descendants) for (const member of after.membersOf?.get(parentId) ?? []) {
      if (member.runId === id) return true;
      descendants.add(member.runId);
    }
    return false;
  };
  return !belongs(beforeSelected) && !belongs(afterSelected);
});

const QUEUE_WINDOW_FROM = 100;

export const QueuePanel = memo(function QueuePanel({
  outcomes,
  surfaces,
  state,
  handlers,
  actionsOf = NO_ACTIONS,
  workflowLabelOf,
  listing: { sort = "attention", order, sortNowIso = state.nowIso, filter } = {},
  panel: { panelLabel, day, isToday = false, onStartRun },
  renderBody,
}: {
  outcomes?: ReadonlyMap<string, QueueBusinessOutcome>;
  surfaces: readonly QueueSurfaceWire[];
  state: QueueViewState;
  handlers: QueueHandlers;
  actionsOf?: QueueActionsOf;
  workflowLabelOf: (workflowId: string) => string;
  listing?: QueueListing;
  panel: QueuePanelDay;
  renderBody?: (body: ReactNode) => ReactNode;
}) {
  const { top, membersOf } = useMemo(() => partition(surfaces), [surfaces]);
  const { displayTop, itemByRunId } = useMemo(() => queueItemLayout(top), [top]);
  const bands = queueDisplayGroups(displayTop, sort, sortNowIso, order);
  const grouped = displayTop.some(row => "kind" in row);

  const finished = displayTop.filter((surface) => bandOf(dsStatusOf(surface.status)) === "finished");
  const digestOf = (status: ProposedStatus): number =>
    finished.filter((surface) => dsStatusOf(surface.status) === status).length;
  const digest = {
    done: digestOf("verifiedDone"),
    warned: digestOf("doneWarnings"),
    failed: digestOf("failed"),
    cancelled: digestOf("cancelled"),
  };

  type Line = { kind: "band"; band: (typeof bands)[number] } | { kind: "digest" } | { kind: "row"; surface: (typeof bands)[number]["rows"][number] };
  const lines: Line[] = bands.flatMap(band => band.rows.length === 0 ? [] : [
    ...(band.key === null ? [] : [{ kind: "band" as const, band }]),
    ...(band.key === "finished" && filter === undefined ? [{ kind: "digest" as const }] : []),
    ...band.rows.map(surface => ({ kind: "row" as const, surface })),
  ]);
  const holds = (surface: Extract<Line, { kind: "row" }>["surface"], runId: string): boolean => {
    if ("kind" in surface) return [...surface.members, ...surface.history].some(row => String(row.runId) === runId);
    const item = itemByRunId.get(String(surface.runId));
    return (item?.attempts ?? []).some(attempt => String(attempt.runId) === runId)
      || (membersOf.get(String(surface.runId)) ?? NO_MEMBERS).some(member => String(member.runId) === runId);
  };
  const windowed = lines.length > QUEUE_WINDOW_FROM;
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
  const list = useRef<VirtuosoHandle>(null);
  const selectedRunId = state.selectedRunId;
  useEffect(() => {
    if (selectedRunId === undefined) return;
    const index = lines.findIndex(line => line.kind === "row" && holds(line.surface, selectedRunId));
    if (index >= 0) list.current?.scrollIntoView({ index, behavior: "auto" });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only a new selection scrolls; live reorders must not pull the view back
  }, [selectedRunId]);
  const renderLine = (line: Line): ReactNode => {
    if (line.kind === "digest") return <div key="digest" data-queue-digest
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
    if (line.kind === "band") {
      const band = line.band;
      return <div key={`band:${band.key}`} data-queue-band={band.key}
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
    const surface = line.surface;
    if ("kind" in surface) return <MemoQueueRow key={surface.key} batch={surface} surface={surface.representative}
      state={state} handlers={handlers} actionsOf={actionsOf} workflowLabelOf={workflowLabelOf} />;
    const item = itemByRunId.get(String(surface.runId));
    if (item === undefined) throw new Error(`queue row lost item ${String(surface.itemId)}`);
    const selectedAttempt = item.attempts.find((attempt) => String(attempt.runId) === state.selectedRunId);
    const visible = selectedAttempt ?? item.representative;
    return <MemoQueueRow
      key={item.key}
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
  };

  const body = (
      <div ref={setScroller} data-queue-scroll className="min-h-0 flex-1 overflow-y-auto pb-3">
        {top.length === 0 && (
          <EmptyState
            className="mx-[var(--ds-space-cozy)] mt-[var(--ds-space-cozy)]"
            icon={<FileText aria-hidden className={dsIcon.lg} />}
            title={filter === undefined
              ? "No runs on this day"
              : filter.kind === "needsYou"
                ? `No ${panelLabel} runs need your attention`
                : `No ${panelLabel} runs are ${filter.word}`}
            {...(filter === undefined ? {} : { description: "Clear the filter to see all runs." })}
            {...(filter === undefined && onStartRun !== undefined ? { action: <Button size="sm" variant="secondary" onClick={onStartRun}>Start run</Button> } : {})}
          />
        )}
        {windowed
          ? scroller !== null && <Virtuoso ref={list} customScrollParent={scroller} data={lines} increaseViewportBy={400}
            computeItemKey={(_, line) => line.kind === "band" ? `band:${line.band.key}` : line.kind === "digest" ? "digest" : "kind" in line.surface ? line.surface.key : itemByRunId.get(String(line.surface.runId))?.key ?? String(line.surface.runId)}
            itemContent={(_, line) => <div className="flow-root">{renderLine(line)}</div>} />
          : lines.map(renderLine)}
      </div>
  );
  return <section aria-label="Queue" className={cn("flex min-h-0 flex-col overflow-hidden border", dsRadius.lg, dsBorder.base, dsSurface.card)}>
    {renderBody ? renderBody(body) : <><div className={cn("flex shrink-0 items-center border-b px-3", dsSize.hBar, dsBorder.subtle)}><h2 className={cn(dsText.title, "truncate font-medium")}>{panelLabel}</h2></div>{body}</>}
  </section>;
});
