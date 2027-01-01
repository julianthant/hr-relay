import { useCallback, useMemo } from "react";
import type { DashboardDayWire, QueueBusinessOutcome, QueueMemberSelection } from "../../models/dashboard/projection.js";
import { isQueueTopLevel } from "../../models/dashboard/queue-parent.js";
import type { ActionDescriptorWire } from "../../models/dashboard/actions.js";
import { filterQueueSurfaces } from "../surfaces/queue/queue-filter-model.js";
import { lookupBatchId, queueItemKey } from "../surfaces/queue/queue-items-model.js";
import type { QueueSortKey } from "../surfaces/queue/queue-bands-model.js";
import type { QueueSurfaceWire } from "../surfaces/queue/queue-model.js";
import type { QueueHandlers, QueueViewState } from "../surfaces/queue/queue.js";
import type { StatusBucket } from "../surfaces/shell/shell-model.js";

type AttemptTimings = ReadonlyMap<string, NonNullable<DashboardDayWire["attemptHistory"]>[number]>;

interface QueueScope {
  readonly rows: readonly QueueSurfaceWire[];
  readonly activeWorkflowId: string;
  readonly metadata: AttemptTimings | undefined;
}

type QueueWiringInput = Readonly<{
  allRows: readonly QueueSurfaceWire[] | undefined;
  cards?: Parameters<typeof filterQueueSurfaces>[2];
  starts?: DashboardDayWire["failedStarts"];
  attemptHistory?: DashboardDayWire["attemptHistory"];
  rows: readonly QueueSurfaceWire[];
  activeWorkflowId: string;
  kept?: boolean;
  filter: readonly StatusBucket[];
  selectedRunId: string | undefined;
  selectedMember?: QueueMemberSelection;
  openMember?: QueueHandlers["onOpenMember"];
  openWells: ReadonlySet<string>;
  now: () => string;
  sort?: QueueSortKey;
  selectRun: (runId: string, partitionDay?: string) => void;
  openRelatedRun: NonNullable<QueueHandlers["onOpenLinked"]>;
  onWells: (next: ReadonlySet<string>) => void;
  setBatchGrouping: NonNullable<QueueHandlers["onSetBatchGrouping"]>;
  runQueueAction: NonNullable<QueueHandlers["onAction"]>;
  renameTitle?: QueueHandlers["onRenameTitle"];
}>;

function scopeCandidates(allRows: readonly QueueSurfaceWire[], { rows, activeWorkflowId, metadata }: QueueScope) {
  const canonical = new Map(allRows.map(surface => [surface.runId, surface]));
  const visible = rows.flatMap(row => {
    const surface = canonical.get(row.runId);
    return surface === undefined ? [] : [surface];
  });
  const batches = new Set(visible.map(lookupBatchId).filter(id => id !== undefined));
  const inBatch = (surface: QueueSurfaceWire): boolean => {
    const id = lookupBatchId(surface);
    return id !== undefined && batches.has(id);
  };
  const items = new Set(visible.map(queueItemKey));
  const visibleIds = new Set(visible.map(surface => surface.runId));
  const candidates = metadata === undefined && batches.size === 0 ? [...visible, ...allRows.filter(surface => !visibleIds.has(surface.runId))] : allRows;
  const shown = (surface: QueueSurfaceWire): boolean => inBatch(surface) || (metadata === undefined ? visibleIds.has(surface.runId) : items.has(queueItemKey(surface)));
  const roots = candidates.filter(surface => isQueueTopLevel(surface) && shown(surface) && (surface.workflowId === activeWorkflowId || surface.workflowUnavailable === true));
  const mayFollow = (surface: QueueSurfaceWire): boolean => metadata !== undefined || surface.workflowId !== activeWorkflowId || visibleIds.has(surface.runId) || inBatch(surface);
  return { candidates, roots, mayFollow };
}

function includedRuns({ candidates, roots, mayFollow }: ReturnType<typeof scopeCandidates>): ReadonlySet<string> {
  const included = new Set(roots.map(surface => String(surface.runId)));
  const followers = candidates.filter(mayFollow);
  let size: number;
  do {
    size = included.size;
    for (const { runId, parent } of followers) {
      if (parent !== null && parent.visibility !== "linked" && included.has(parent.runId)) included.add(runId);
    }
  } while (included.size > size);
  return included;
}

type AttemptTiming = NonNullable<ReturnType<AttemptTimings["get"]>>;
const scopedRows = new WeakMap<QueueSurfaceWire, Readonly<{ timing: AttemptTiming | undefined; kept: boolean; row: QueueSurfaceWire }>>();

function scopedSurface(surface: QueueSurfaceWire, metadata: AttemptTimings | undefined, kept: boolean): QueueSurfaceWire {
  const timing = metadata?.get(surface.runId);
  if (metadata !== undefined && timing === undefined) throw new Error("queue run has no selected-day attempt metadata");
  const known = scopedRows.get(surface);
  if (known !== undefined && known.timing === timing && known.kept === kept) return known.row;
  const row = scopeSurface(surface, timing, kept);
  scopedRows.set(surface, { timing, kept, row });
  return row;
}

function scopeSurface(surface: QueueSurfaceWire, timing: AttemptTiming | undefined, kept: boolean): QueueSurfaceWire {
  const actions = kept ? [] : surface.actions.filter(action => action.kind !== "command" || action.command !== "archive");
  if (timing === undefined && actions.length === surface.actions.length) return surface;
  return { ...surface, ...(timing === undefined ? {} : { startedAt: timing.startedAt, endedAt: timing.endedAt }), actions };
}

function useDayRuns({ allRows, attemptHistory, rows, activeWorkflowId, kept = false }: QueueWiringInput): readonly QueueSurfaceWire[] {
  return useMemo(() => {
    if (allRows === undefined) return [];
    const metadata = attemptHistory === undefined ? undefined : new Map(attemptHistory.map(entry => [entry.runId, entry]));
    const scope = scopeCandidates(allRows, { rows, activeWorkflowId, metadata });
    const included = includedRuns(scope);
    return scope.candidates.filter(surface => included.has(surface.runId)).map(surface => scopedSurface(surface, metadata, kept));
  }, [allRows, attemptHistory, rows, activeWorkflowId, kept]);
}

function useQueueHandlers(input: QueueWiringInput): QueueHandlers {
  const { kept = false, openWells, selectRun, openRelatedRun, openMember, onWells, setBatchGrouping, runQueueAction, renameTitle } = input;
  return useMemo(
    (): QueueHandlers => ({
      ...(kept ? {} : { onSetBatchGrouping: setBatchGrouping, onAction: runQueueAction }),
      onSelect: runId => selectRun(runId),
      ...(openMember === undefined ? {} : { onOpenMember: openMember }),
      onToggleWell: (runId) => {
        const next = new Set(openWells);
        if (next.has(runId)) next.delete(runId);
        else next.add(runId);
        onWells(next);
      },
      onOpenParent: openRelatedRun,
      onOpenLinked: openRelatedRun,
      ...(renameTitle === undefined || kept ? {} : { onRenameTitle: renameTitle }),
    }),
    [kept, setBatchGrouping, selectRun, runQueueAction, openWells, onWells, openRelatedRun, openMember, renameTitle],
  );
}

export function useQueueWiring(input: QueueWiringInput) {
  const { activeWorkflowId, selectedRunId, selectedMember, openWells, now, sort } = input;
  const dayRuns = useDayRuns(input);
  const { surfaces, counts, hidden, failedStarts } = useMemo(() => filterQueueSurfaces(dayRuns, input.filter, input.cards, input.starts),
    [dayRuns, input.filter, input.cards, input.starts]);
  const queueHandlers = useQueueHandlers(input);

  const outcomes = useMemo((): ReadonlyMap<string, QueueBusinessOutcome> => new Map(
    surfaces.flatMap(surface => surface.outcome === undefined ? [] : [[surface.runId, surface.outcome] as const]),
  ), [surfaces]);

  const nowIso = useMemo(() => now(), [now]);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- these inputs only decide when to re-read the instant
  const sortNowIso = useMemo(() => now(), [surfaces, sort, selectedRunId, selectedMember, openWells, activeWorkflowId, now]);

  const viewState = useMemo(
    (): QueueViewState => ({
      ...(selectedRunId === undefined ? {} : { selectedRunId }),
      ...(selectedMember === undefined ? {} : { selectedMember }),
      openWells,
      panelWorkflowId: activeWorkflowId,
      nowIso,
    }),
    [selectedRunId, selectedMember, openWells, activeWorkflowId, nowIso],
  );

  const actionsOf = useCallback((surface: QueueSurfaceWire): readonly ActionDescriptorWire[] => surface.actions, []);
  return { surfaces, counts, hidden, failedStarts, outcomes, viewState, sortNowIso, queueHandlers, actionsOf };
}
