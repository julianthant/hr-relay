import { useCallback, useMemo } from "react";
import type { QueueOrder, QueueSortKey } from "../surfaces/queue/queue-bands-model.js";
import type { QueueGrouping } from "../surfaces/queue/queue-grouping-model.js";
import type { StatusBucket } from "../surfaces/shell/shell-model.js";
import type { AppRouteState } from "./navigation/url-state.js";
import type { RouteSetter } from "./navigation/view-route-model.js";

export interface QueueView {
  readonly filter: readonly StatusBucket[];
  readonly onFilter: (next: readonly StatusBucket[]) => void;
  readonly openWells: ReadonlySet<string>;
  readonly onWells: (next: ReadonlySet<string>) => void;
  readonly sort: QueueSortKey;
  readonly order: QueueOrder;
  readonly onSort: (sort: QueueSortKey, order: QueueOrder) => void;
  readonly group: QueueGrouping;
  readonly onGroup: (group: QueueGrouping) => void;
}

export function useQueueView({ view }: AppRouteState, setRoute: RouteSetter): QueueView {
  const filter = useMemo(() => (view?.queueFilter ?? ["all"]) as readonly StatusBucket[], [view?.queueFilter]);
  const onFilter = useCallback((next: readonly StatusBucket[]) => setRoute(current => ({ ...current, view: { ...current.view, queueFilter: [...next] } })), [setRoute]);
  const openWells = useMemo(() => new Set(view?.queueOpen ?? []), [view?.queueOpen]);
  const onWells = useCallback((next: ReadonlySet<string>) => setRoute(current => ({ ...current, view: { ...current.view, queueOpen: [...next] } })), [setRoute]);
  const onSort = useCallback((next: QueueSortKey, order: QueueOrder) => setRoute(current => ({ ...current, view: { ...current.view, queueSort: next, queueOrder: order } })), [setRoute]);
  const onGroup = useCallback((group: QueueGrouping) => setRoute(current => ({ ...current, view: { ...current.view, queueGroup: group } })), [setRoute]);
  return { filter, onFilter, openWells, onWells, sort: view?.queueSort ?? "attention", order: view?.queueOrder ?? "newest", onSort, group: view?.queueGroup ?? "status", onGroup };
}
