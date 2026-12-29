import { memo, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import type { VirtuosoHandle } from "react-virtuoso";
import { FileText } from "lucide-react";
import { Button, EmptyState } from "../../ds/ui.js";
import { dsBorder, dsIcon, dsSize, dsText } from "../../ds/theme/tokens.js";
import { cn } from "../../lib/class-names.js";
import type { QueueMemberSelection, QueueRecordMember } from "../../../models/dashboard/projection.js";
import type { DashboardActionHandler } from "../shared/actions/actions.js";
import type { QueueBusinessOutcome } from "../shared/status/status-model.js";
import type { QueueOrder, QueueSortKey } from "./queue-bands-model.js";
import type { QueueGrouping } from "./queue-grouping-model.js";
import { NO_ACTIONS, queueMemberKey, type QueueActionsOf } from "./queue-members-model.js";
import { partition } from "./queue-items-model.js";
import { queueItemLayout, type QueueBatch } from "./queue-batches-model.js";
import { heldBands, keptSelection, queueBands, queueLines, rowHolds, useHeldPlaces, type KeptSelection, type StartFailure } from "./queue-lines-model.js";
import { QueueLineList, type QueueLineContext } from "./queue-lines.js";
import type { LinkedRunWire, QueueSurfaceWire } from "./queue-model.js";
import { withStartedTogether } from "./queue-review-model.js";

export interface QueueViewState {
  selectedRunId?: string;
  selectedMember?: QueueMemberSelection;
  openWells: ReadonlySet<string>;
  kept?: ReadonlySet<string>;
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
  onOpenParent?: (parent: NonNullable<QueueSurfaceWire["parent"]>) => void;
  onOpenLinked?: (link: LinkedRunWire) => void;
  onRenameTitle?: (runId: string, name: string) => void;
}

export type QueueFilterScope = { kind: "needsYou" } | { kind: "status"; word: string };

interface QueueListing {
  failedStarts?: readonly StartFailure[];
  sort?: QueueSortKey;
  order?: QueueOrder;
  group?: QueueGrouping;
  sortNowIso?: string;
  filter?: QueueFilterScope;
  scope?: string;
}

interface QueuePanelDay {
  panelLabel: string;
  onStartRun?: () => void;
}

function queueEmpty(filter: QueueFilterScope | undefined, panelLabel: string, onStartRun: (() => void) | undefined) {
  return (
    <EmptyState
      className="flex-1"
      icon={<FileText aria-hidden className={dsIcon.lg} />}
      title={filter === undefined
        ? "No runs on this day"
        : filter.kind === "needsYou"
          ? `No ${panelLabel} runs need your attention`
          : `No ${panelLabel} runs are ${filter.word}`}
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
  listing: { sort = "attention", order, group, sortNowIso = state.nowIso, filter, scope, failedStarts } = {},
  panel: { panelLabel, onStartRun },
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
  const { held, hold, release } = useHeldPlaces(JSON.stringify([scope, sort, order, filter, state.panelWorkflowId]));
  const drawnGroup = held === undefined ? group : held.group;
  const [kept, setKept] = useState<KeptSelection>();
  const [doneOpen, setDoneOpen] = useState(false);
  const { selectedRunId, selectedMember } = state;
  const selection = [...(selectedRunId === undefined ? [] : [selectedRunId]), ...(selectedMember === undefined ? [] : [queueMemberKey(selectedMember)])];
  const bands = heldBands(queueBands(displayTop, membersOf, { sort, ...(order === undefined ? {} : { order }), ...(drawnGroup === undefined ? {} : { group: drawnGroup }), nowIso: sortNowIso }), held);
  const lines = queueLines(bands, { open: doneOpen, folds: filter === undefined }, row => [...selection, ...(kept ?? [])].some(id => rowHolds(row, id, itemByRunId, membersOf)), failedStarts);
  const listedItems = withStartedTogether(itemByRunId, bands.flatMap(band => band.rows), { sort, order, group: drawnGroup, nowIso: sortNowIso, filter });
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
  const list = useRef<VirtuosoHandle>(null);
  useEffect(() => {
    if (selectedRunId === undefined) return;
    const index = lines.findIndex(line => line.kind === "row" && rowHolds(line.surface, selectedRunId, itemByRunId, membersOf));
    if (index >= 0) list.current?.scrollIntoView({ index, behavior: "auto" });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only a new selection scrolls; live reorders must not pull the view back
  }, [selectedRunId]);
  const ctx: QueueLineContext = { onToggleDone: () => { setDoneOpen(open => !open); },
    state: { ...state, ...(kept === undefined ? {} : { kept }) }, handlers, actionsOf, workflowLabelOf, outcomes, itemByRunId: listedItems, membersOf };
  const body = (
    <div ref={setScroller} data-queue-scroll className="flex min-h-0 flex-1 flex-col overflow-y-auto pb-3"
      onPointerEnter={() => { hold(bands, drawnGroup); }}
      onPointerDownCapture={event => {
        const folding = event.target instanceof Element && event.target.closest("[aria-expanded]:not([aria-haspopup])") !== null;
        setKept(before => keptSelection(before, selection, folding));
      }}
      onPointerLeave={() => {
        release();
        setKept(undefined);
      }}>
      {lines.length === 0 && queueEmpty(filter, panelLabel, onStartRun)}
      <div className="shrink-0"><QueueLineList lines={lines} ctx={ctx} scroller={scroller} listRef={list} /></div>
    </div>
  );
  return <section aria-label="Queue" className={"flex min-h-0 flex-col overflow-hidden"}>
    {renderBody ? renderBody(body) : <><div className={cn("flex shrink-0 items-center border-b px-3", dsSize.hBar, dsBorder.subtle)}><h2 className={cn(dsText.title, "truncate font-medium")}>{panelLabel}</h2></div>{body}</>}
  </section>;
});
