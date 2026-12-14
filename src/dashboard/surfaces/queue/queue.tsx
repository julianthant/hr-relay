import { memo, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import type { VirtuosoHandle } from "react-virtuoso";
import { FileText } from "lucide-react";
import { Button, EmptyState } from "../../ds/ui.js";
import { dsBorder, dsIcon, dsRadius, dsSize, dsSurface, dsText } from "../../ds/theme/tokens.js";
import { cn } from "../../lib/class-names.js";
import type { QueueMemberSelection, QueueRecordMember } from "../../../models/dashboard/projection.js";
import type { DashboardActionHandler } from "../shared/actions/actions.js";
import type { QueueBusinessOutcome } from "../shared/status/status-model.js";
import { queueDisplayGroups, type QueueOrder, type QueueSortKey } from "./queue-bands-model.js";
import { NO_ACTIONS, type QueueActionsOf } from "./queue-members-model.js";
import { partition } from "./queue-items-model.js";
import { queueItemLayout, type QueueBatch } from "./queue-batches-model.js";
import { queueDigest, queueLines, rowHolds } from "./queue-lines-model.js";
import { QueueLineList, type QueueLineContext } from "./queue-lines.js";
import type { LinkedRunWire, QueueSurfaceWire } from "./queue-model.js";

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

function queueEmpty(filter: QueueFilterScope | undefined, panelLabel: string, onStartRun: (() => void) | undefined) {
  return (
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
  );
}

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
  const lines = queueLines(queueDisplayGroups(displayTop, sort, sortNowIso, order), filter === undefined);
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
  const list = useRef<VirtuosoHandle>(null);
  const selectedRunId = state.selectedRunId;
  useEffect(() => {
    if (selectedRunId === undefined) return;
    const index = lines.findIndex(line => line.kind === "row" && rowHolds(line.surface, selectedRunId, itemByRunId, membersOf));
    if (index >= 0) list.current?.scrollIntoView({ index, behavior: "auto" });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only a new selection scrolls; live reorders must not pull the view back
  }, [selectedRunId]);
  const ctx: QueueLineContext = [day, isToday, displayTop.some(row => "kind" in row), queueDigest(displayTop),
    state, handlers, actionsOf, workflowLabelOf, outcomes, itemByRunId, membersOf];
  const body = (
    <div ref={setScroller} data-queue-scroll className="min-h-0 flex-1 overflow-y-auto pb-3">
      {top.length === 0 && queueEmpty(filter, panelLabel, onStartRun)}
      <QueueLineList lines={lines} ctx={ctx} scroller={scroller} listRef={list} />
    </div>
  );
  return <section aria-label="Queue" className={cn("flex min-h-0 flex-col overflow-hidden border", dsRadius.lg, dsBorder.base, dsSurface.card)}>
    {renderBody ? renderBody(body) : <><div className={cn("flex shrink-0 items-center border-b px-3", dsSize.hBar, dsBorder.subtle)}><h2 className={cn(dsText.title, "truncate font-medium")}>{panelLabel}</h2></div>{body}</>}
  </section>;
});
