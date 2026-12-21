import { useContext, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { DailyRecordsQuerySchema, type DailyRecord, type DailyRecordsExportRequest, type DailyRecordsQuery, type DailyRecordsWire } from "../../../../models/dashboard/daily-records.js";
import { PACIFIC_TIME_ZONE } from "../../../../models/dashboard/search-calendar.js";
import { systemClock } from "../../../../rules/time/clock.js";
import { sameDailyRecordsSelection, type SelectionDownload, type DashboardClient } from "../../../client/index.js";
import { ServedClockContext } from "../../../state/served-clock.js";
import { useDashboardClient, useDashboardCommandBinding, useDashboardReadOnlyReason } from "../../../state/client-context-model.js";
import { formatLocalDay } from "../../../lib/date-format.js";
import { observeResource } from "../../../state/async-resource.js";

type Snapshot = { value?: DailyRecordsWire; loading: boolean; failed?: boolean; exporting?: boolean; exportFailed?: boolean };
type ExportChoice = Pick<DailyRecordsExportRequest, "scope" | "format">;

function saveDownload(result: SelectionDownload) {
  const url = URL.createObjectURL(new Blob([result.bytes], { type: result.mediaType }));
  const link = document.createElement("a");
  link.href = url;
  link.download = result.filename;
  try { link.click(); } finally { URL.revokeObjectURL(url); }
}

function createRecordsRead(owner: { client: DashboardClient; readOnly: string | undefined }, query: DailyRecordsQuery | undefined) {
  let snapshot: Snapshot = { loading: query !== undefined };
  let notify: (() => void) | undefined;
  let cancelRead: (() => void) | undefined;
  let controller: AbortController | undefined;
  let exportController: AbortController | undefined;
  const publish = (next: Snapshot) => { snapshot = next; notify?.(); };
  const read = () => {
    if (!query || !notify) return;
    controller?.abort();
    cancelRead?.();
    exportController?.abort();
    const request = new AbortController();
    controller = request;
    publish({ value: snapshot.value, loading: true });
    cancelRead = observeResource(() => owner.client.dailyRecords(query, request.signal),
      value => publish({ loading: false, value }),
      () => publish({ loading: false, failed: true, value: snapshot.value }));
  };
  const download = async (choice: ExportChoice) => {
    const value = snapshot.value;
    if (owner.readOnly || !notify || snapshot.loading || snapshot.failed || snapshot.exporting || !value?.selection.workflow) return;
    const request = new AbortController();
    exportController = request;
    publish({ ...snapshot, exporting: true, exportFailed: false });
    try {
      const result = await owner.client.exportDailyRecords({ ...choice, selection: {
        ...value.selection, workflow: value.selection.workflow, month: value.month, selectionDigest: value.selectionDigest,
      } }, request.signal);
      if (request.signal.aborted || !notify) return;
      saveDownload(result);
      publish({ ...snapshot, exporting: false });
    } catch {
      if (!request.signal.aborted && notify) publish({ ...snapshot, exporting: false, exportFailed: true });
    }
  };
  return {
    snapshot: () => snapshot, read, download,
    subscribe(this: void, listener: () => void) {
      notify = listener;
      read();
      return () => {
        notify = undefined;
        controller?.abort();
        cancelRead?.();
        exportController?.abort();
      };
    },
  };
}

function initialQuery(now: string | Date): DailyRecordsQuery {
  const today = formatLocalDay(now, PACIFIC_TIME_ZONE);
  return { month: today.slice(0, 7), from: today, to: today };
}

export function useDailyRecords() {
  const client = useDashboardClient();
  const authority = useDashboardCommandBinding()?.authority.epoch;
  const readOnly = useDashboardReadOnlyReason();
  const clock = useContext(ServedClockContext);
  const [query, setQuery] = useState(() => initialQuery(clock?.current() ?? systemClock.now()));
  const parsed = DailyRecordsQuerySchema.safeParse(query);
  const valid = parsed.success;
  const owner = useMemo(() => ({ client, authority, readOnly }), [client, authority, readOnly]);
  const store = useMemo(() => createRecordsRead(owner, valid ? query : undefined), [owner, query, valid]);
  const snapshot = useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
  const catalog = useRef<{ storeOwner: unknown; value: DailyRecordsWire } | undefined>(undefined);
  if (catalog.current?.storeOwner !== owner) catalog.current = undefined;
  if (snapshot.value) catalog.current = { storeOwner: owner, value: snapshot.value };
  const metadata = catalog.current?.storeOwner === owner ? catalog.current.value : undefined;
  const change = (patch: Partial<DailyRecordsQuery>) => setQuery(previous => ({
    ...previous, ...patch, offset: undefined, selectionDigest: undefined,
  }));
  const page = (offset: number) => {
    if (!snapshot.loading && !snapshot.failed && snapshot.value) setQuery(previous => ({
      ...previous, offset, selectionDigest: snapshot.value?.selectionDigest,
    }));
  };
  const retained = metadata && metadata.month === query.month && metadata.selectionDigest === query.selectionDigest
    && sameDailyRecordsSelection(metadata.selection, query);
  const presentation = valid && retained && !snapshot.value ? { ...snapshot, value: metadata } : snapshot;
  const retry = () => {
    if (query.selectionDigest !== undefined) change({});
    else store.read();
  };
  return { query, valid, snapshot: presentation, metadata, change, page, retry, download: store.download, readOnly };
}

export type DailyRecordsViewModel = ReturnType<typeof useDailyRecords>;

export function recordIdentityLabel({ person, identityRestricted }: DailyRecord): string {
  if (identityRestricted) return "Identity restricted";
  if (!person) return "Unidentified";
  return person.label ?? "Identified · label unavailable";
}

export function monthDays(month: string): string[] {
  if (!/^\d{4}-\d{2}$/u.test(month)) return [];
  const count = new Date(`${month}-01T00:00:00Z`);
  if (!Number.isFinite(count.valueOf()) || count.toISOString().slice(0, 7) !== month) return [];
  count.setUTCMonth(count.getUTCMonth() + 1, 0);
  return Array.from({ length: count.getUTCDate() }, (_, index) => `${month}-${String(index + 1).padStart(2, "0")}`);
}
