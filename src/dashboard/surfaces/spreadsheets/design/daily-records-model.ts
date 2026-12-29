import { useCallback, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { DailyRecordsQuerySchema, type DailyRecord, type DailyRecordsQuery, type DailyRecordsWire } from "../../../../models/dashboard/daily-records.js";
import { UNAVAILABLE_WORKFLOW_LABEL } from "../../../../models/dashboard/queue-fields.js";
import { sameDailyRecordsSelection } from "../../../client/index.js";
import { useDashboardClient, useDashboardCommandBinding, useDashboardReadOnlyReason } from "../../../state/client-context-model.js";
import { nextSort, type RecordSort, type SortColumn } from "./daily-records-filters.js";
import { createRecordsRead, type Snapshot } from "./daily-records-read.js";
import { useRecordsQuery } from "./daily-records-selection.js";
import { useRecordsToday } from "./daily-records-today.js";

function useServedRecords(storeOwner: object, search: string | undefined, sort: RecordSort, value: DailyRecordsWire | undefined) {
  const served = useRef<{ storeOwner: object; shownSearch: string | undefined; shownSort: RecordSort; metadata: DailyRecordsWire }>(undefined);
  if (served.current?.storeOwner !== storeOwner) served.current = undefined;
  if (value) served.current = { storeOwner, shownSearch: search, shownSort: sort, metadata: value };
  return { metadata: served.current?.metadata, shownSearch: served.current?.shownSearch, shownSort: served.current?.shownSort };
}

function useRecordsSort({ sort: sent, offset }: DailyRecordsQuery) {
  const [newestFirst, setNewestFirst] = useState(false);
  const [sorting, setSorting] = useState(false);
  const sort: RecordSort = sent ?? (newestFirst ? "time-desc" : undefined);
  const choose = (column: SortColumn) => {
    const next = nextSort(column, sort);
    const patch = { sort: next === "time-desc" ? undefined : next };
    setNewestFirst(next === "time-desc");
    if (patch.sort !== sent || offset !== undefined) setSorting(true);
    return patch;
  };
  return { sort, sorting, choose, sorted: () => setSorting(false) };
}

function useRecordsSnapshot(store: ReturnType<typeof createRecordsRead>, { query, pending, searchField, saveDefault }: ReturnType<typeof useRecordsQuery>) {
  const committed = query.search ?? "";
  const subscribe = useCallback((listener: () => void) => {
    saveDefault();
    return pending ? pending() : store.subscribe(listener);
  }, [pending, saveDefault, store]);
  const snapshot = useSyncExternalStore(subscribe, store.snapshot, store.snapshot);
  const type = (text: string) => {
    if (text.trim() !== committed) store.cancel();
    searchField.type(text);
  };
  return { snapshot, typing: pending !== undefined, searchField: { text: searchField.text, type } };
}

function showFirstRow(section: HTMLElement | null, paged: boolean) {
  const frame = section?.querySelector(".records-frame");
  if (frame) Object.assign(frame, paged ? { scrollTop: 0, scrollLeft: 0 } : { scrollTop: 0 });
  if (paged) section?.scrollIntoView({ block: "start", behavior: "instant" });
}

function shownRecords(snapshot: Snapshot, metadata: DailyRecordsWire | undefined, query: DailyRecordsQuery, reread: boolean): Snapshot {
  const retained = metadata && metadata.month === query.month && (reread || metadata.selectionDigest === query.selectionDigest)
    && sameDailyRecordsSelection({ ...metadata.selection, sort: query.sort }, query);
  const shown = retained && snapshot.loading && !snapshot.retrying && !snapshot.value ? { ...snapshot, value: metadata } : snapshot;
  return shown.loading && shown.value?.rows.length === 0 ? { loading: true } : shown;
}

export function useDailyRecords(section: RefObject<HTMLElement | null>) {
  const client = useDashboardClient();
  const authority = useDashboardCommandBinding()?.authority.epoch;
  const readOnly = useDashboardReadOnlyReason();
  const selection = useRecordsQuery(client);
  const { query, today: clockDay, opened, change, page: setPage } = selection;
  const owner = useMemo(() => ({ client, authority, readOnly }), [client, authority, readOnly]);
  const valid = DailyRecordsQuerySchema.safeParse(query).success;
  const onSettled = useRef<(result: Snapshot) => void>(undefined);
  const store = useMemo(() => createRecordsRead(owner, valid ? query : undefined, result => onSettled.current?.(result)),
    [owner, query, valid]);
  const { snapshot, typing, searchField } = useRecordsSnapshot(store, selection);
  const { sort, sorting, choose, sorted } = useRecordsSort(query);
  const { metadata, shownSearch, shownSort } = useServedRecords(owner, query.search, sort, snapshot.value);
  const searching = typing || shownSearch !== query.search;
  const { today, settled, showToday, forget } = useRecordsToday({
    clockDay, served: metadata, opened, query, select: day => change({ month: day.slice(0, 7), from: day, to: day }),
  });
  const turned = useRef<number>(undefined);
  const resorted = sorting || (metadata !== undefined && metadata.selection.sort !== query.sort);
  onSettled.current = result => {
    const paged = turned.current !== undefined && turned.current === query.offset;
    if (paged || resorted) showFirstRow(section.current, paged);
    turned.current = undefined;
    sorted();
    settled(result);
  };
  const page = (offset: number) => {
    if (!searching && !snapshot.loading && !snapshot.failure && snapshot.exportFailure?.kind !== "stale" && snapshot.value) {
      turned.current = offset;
      setPage(offset, snapshot.value.selectionDigest);
    }
  };
  const presentation = shownRecords(snapshot, valid ? metadata : undefined, query, searching || resorted);
  const retry = () => {
    section.current?.focus();
    if (query.selectionDigest !== undefined) change({});
    else store.read();
  };
  const edit = (patch: Parameters<typeof change>[0]) => {
    forget();
    change(patch);
  };
  const sortBy = (column: SortColumn) => edit(choose(column));
  return {
    query, searchField, shownSearch, shownSort, searching, today, valid, snapshot: presentation, metadata, change: edit, sortBy, page, retry,
    showToday: () => showToday(store.read), download: store.download, readOnly,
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

export function useUnreadableRun({ workflow: id }: Extract<NonNullable<Snapshot["failure"]>, { kind: "unreadable" }>, metadata: DailyRecordsWire | undefined) {
  const workflow = useDashboardCommandBinding()?.authority.epoch.bootstrap.workflows.find(candidate => candidate.id === id);
  const served = metadata?.workflows.find(candidate => candidate.workflowId === id)?.label;
  return workflow?.label ?? (served === UNAVAILABLE_WORKFLOW_LABEL ? undefined : served);
}

export function recordJobLabel({ job, identityRestricted }: DailyRecord): string | undefined {
  if (!job || identityRestricted) return undefined;
  const kind = job.kind === "position-number" ? "Position" : "Employment record";
  return `${kind} ${job.number}`;
}
