import { useCallback, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { DailyRecordsQuerySchema, type DailyRecord, type DailyRecordsQuery, type DailyRecordsWire } from "../../../../models/dashboard/daily-records.js";
import { UNAVAILABLE_WORKFLOW_LABEL } from "../../../../models/dashboard/queue-fields.js";
import { useDashboardClient, useDashboardCommandBinding, useDashboardReadOnlyReason } from "../../../state/client-context-model.js";
import { runDisplayId } from "../../shared/status/run-display-model.js";
import { createRecordsRead, type Snapshot } from "./daily-records-read.js";
import { useRecordsQuery } from "./daily-records-selection.js";
import { useRecordsToday } from "./daily-records-today.js";

export type SortColumn = "person" | "workflow" | "result" | "time";
type RecordSort = DailyRecordsQuery["sort"];

export function sortDirection(column: SortColumn, sort: RecordSort) {
  if (sort === `${column}-desc`) return "descending";
  if (sort === `${column}-asc`) return "ascending";
  return "none";
}

function nextSort(column: SortColumn, sort: RecordSort): RecordSort {
  const direction = sortDirection(column, sort);
  if (direction === "none") return `${column}-desc`;
  return direction === "descending" ? `${column}-asc` : undefined;
}

function useRecordsSort(owner: object, query: DailyRecordsQuery, change: ReturnType<typeof useRecordsQuery>["change"], forget: () => void) {
  const [newestFirst, setNewestFirst] = useState<object>();
  const sort = query.sort ?? (newestFirst === owner ? "time-desc" : undefined);
  const sortBy = (column: SortColumn) => {
    forget();
    const next = nextSort(column, sort);
    setNewestFirst(next === "time-desc" ? owner : undefined);
    const requested = next === "time-desc" ? undefined : next;
    if (requested !== query.sort || query.offset !== undefined) change({ sort: requested });
  };
  const displayedSort = (value: DailyRecordsWire | undefined) => {
    if (!value) return undefined;
    return value.selection.sort ?? (sort === "time-desc" ? sort : undefined);
  };
  return { sortBy, displayedSort };
}

function settlePage(section: HTMLElement | null, result: Snapshot, paged: boolean, sorted: boolean) {
  const focused = document.activeElement;
  if (result.failure && section?.contains(focused) && focused?.closest('thead, nav[aria-label="Record pages"]')) {
    section.focus({ preventScroll: true });
  }
  if (result.value && (sorted || paged)) {
    const frame = section?.querySelector(".records-frame");
    if (frame) {
      frame.scrollTop = 0;
      if (paged) frame.scrollLeft = 0;
    }
  }
  if (paged) section?.scrollIntoView({ block: "start", behavior: "instant" });
}

function useServedRecords(storeOwner: object, value: DailyRecordsWire | undefined) {
  const served = useRef<{ storeOwner: object; metadata: DailyRecordsWire }>(undefined);
  if (served.current?.storeOwner !== storeOwner) served.current = undefined;
  if (value) served.current = { storeOwner, metadata: value };
  return served.current?.metadata;
}

export function useDailyRecords(section: RefObject<HTMLElement | null>) {
  const client = useDashboardClient();
  const authority = useDashboardCommandBinding()?.authority.epoch;
  const readOnly = useDashboardReadOnlyReason();
  const { query, today: clockDay, opened, change, page: setPage, saveDefault, searchField, typing } = useRecordsQuery(client);
  const parsed = DailyRecordsQuerySchema.safeParse(query);
  const owner = useMemo(() => ({ client, authority, readOnly }), [client, authority, readOnly]);
  const valid = parsed.success;
  const onSettled = useRef<(result: Snapshot) => void>(undefined);
  const store = useMemo(() => createRecordsRead(owner, valid ? query : undefined, result => onSettled.current?.(result)),
    [owner, query, valid]);
  const subscribe = useCallback((listener: () => void) => {
    saveDefault();
    return typing ? () => undefined : store.subscribe(listener);
  }, [saveDefault, store, typing]);
  const read = useSyncExternalStore(subscribe, store.snapshot, store.snapshot);
  const snapshot: Snapshot = valid && typing ? { loading: true } : read;
  const metadata = useServedRecords(owner, read.value);
  const { today, settled, showToday, forget } = useRecordsToday({
    owner, clockDay, served: metadata, opened, query, select: day => change({ month: day.slice(0, 7), from: day, to: day }),
  });
  const turned = useRef<number>(undefined);
  onSettled.current = result => {
    const paged = turned.current !== undefined && turned.current === query.offset;
    settlePage(section.current, result, paged, metadata?.selection.sort !== query.sort);
    turned.current = undefined;
    settled(result);
  };
  const sorting = useRecordsSort(owner, query, change, forget);
  const page = (offset: number) => {
    if (!snapshot.loading && !snapshot.failure && snapshot.exportFailure?.kind !== "stale" && snapshot.value) {
      turned.current = offset;
      setPage(offset, snapshot.value.selectionDigest);
    }
  };
  const retry = () => {
    section.current?.focus();
    if (query.selectionDigest !== undefined) change({});
    else store.read();
  };
  const edit = (patch: Parameters<typeof change>[0]) => {
    forget();
    change(patch);
  };
  return {
    query, searchField, today, valid, snapshot, sort: sorting.displayedSort(snapshot.value), sortBy: sorting.sortBy, listed: authority?.bootstrap.workflows,
    searching: valid && snapshot.loading && (typing || query.search !== undefined),
    turning: !typing && snapshot.loading && query.offset !== undefined, metadata, change: edit, page, retry,
    showToday: () => showToday(store.read), download: store.download, cancelDownload: store.cancelDownload, readOnly,
  };
}

export type DailyRecordsViewModel = ReturnType<typeof useDailyRecords>;

export function useSidewaysScroll() {
  const [scrolls, setScrolls] = useState(false);
  const frame = useCallback((element: HTMLDivElement | null) => {
    const table = element?.querySelector("table");
    if (!element || !table) return undefined;
    const measure = () => setScrolls(table.offsetWidth > element.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    observer.observe(table);
    return () => observer.disconnect();
  }, []);
  return { scrolls, frame };
}

export function useUnreadableRun({ runId, workflow: id }: Extract<NonNullable<Snapshot["failure"]>, { kind: "unreadable" }>, metadata: DailyRecordsWire | undefined) {
  const workflow = useDashboardCommandBinding()?.authority.epoch.bootstrap.workflows.find(candidate => candidate.id === id);
  const served = metadata?.workflows.find(candidate => candidate.workflowId === id)?.label;
  return { run: runDisplayId(runId, workflow?.code ?? ""), label: workflow?.label ?? (served === UNAVAILABLE_WORKFLOW_LABEL ? undefined : served) };
}

export function recordJobLabel({ job, identityRestricted }: DailyRecord): string | undefined {
  if (!job || identityRestricted) return undefined;
  const kind = job.kind === "position-number" ? "Position" : "Employment record";
  return `${kind} ${job.number}`;
}
