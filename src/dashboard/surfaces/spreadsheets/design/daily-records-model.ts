import { useContext, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { DailyRecordsQuerySchema, type DailyRecord, type DailyRecordsExportRequest, type DailyRecordsQuery, type DailyRecordsWire } from "../../../../models/dashboard/daily-records.js";
import { PACIFIC_TIME_ZONE } from "../../../../models/dashboard/search-calendar.js";
import { RunIdSchema, WorkflowIdSchema } from "../../../../rules/identity/ids.js";
import { DashboardClientError } from "../../../client/errors.js";
import { systemClock } from "../../../../rules/time/clock.js";
import { sameDailyRecordsSelection, type SelectionDownload, type DashboardClient } from "../../../client/index.js";
import { ServedClockContext } from "../../../state/served-clock.js";
import { useDashboardClient, useDashboardCommandBinding, useDashboardReadOnlyReason } from "../../../state/client-context-model.js";
import { formatLocalDay, formatMonthDay } from "../../../lib/date-format.js";
import { observeResource } from "../../../state/async-resource.js";

type RecordsFailure = { kind: "stale" } | { kind: "unreadable"; runId: string; workflow?: string } | { kind: "other" };
type Snapshot = { value?: DailyRecordsWire; loading: boolean; failure?: RecordsFailure; exporting?: boolean; exportFailure?: RecordsFailure };
type RecordsOwner = { client: DashboardClient; readOnly: string | undefined };
type ExportChoice = Pick<DailyRecordsExportRequest, "scope" | "format">;

function recordsFailure(error: unknown): RecordsFailure {
  if (error instanceof DashboardClientError && error.kind === "http") {
    if (error.code === "DASHBOARD_SNAPSHOT_OVERTAKEN") return { kind: "stale" };
    if (error.code === "DAILY_RECORDS_RUN_UNREADABLE") {
      const match = /^Daily records could not read run (\S+?)(?: \((\S+)\))?\. Open that run's Logs\.$/u.exec(error.message);
      const runId = RunIdSchema.safeParse(match?.[1]).data;
      const workflow = WorkflowIdSchema.optional().safeParse(match?.[2]);
      if (runId && workflow.success) return { kind: "unreadable", runId, workflow: workflow.data };
    }
  }
  return { kind: "other" };
}

function saveDownload(result: SelectionDownload) {
  const url = URL.createObjectURL(new Blob([result.bytes], { type: result.mediaType }));
  const link = document.createElement("a");
  link.href = url;
  link.download = result.filename;
  try { link.click(); } finally { URL.revokeObjectURL(url); }
}

async function downloadRecords(owner: RecordsOwner, value: DailyRecordsWire, choice: ExportChoice, signal: AbortSignal) {
  const { month, selectionDigest, selection } = value;
  if (!selection.workflow) return;
  const result = await owner.client.exportDailyRecords({
    ...choice, selection: { ...selection, workflow: selection.workflow, month, selectionDigest },
  }, signal);
  if (!signal.aborted) saveDownload(result);
}

function createRecordsRead(owner: RecordsOwner, query: DailyRecordsQuery | undefined) {
  let snapshot: Snapshot = { loading: query !== undefined };
  let notify: (() => void) | undefined;
  let cancelRead: (() => void) | undefined;
  let controller: AbortController | undefined;
  let exportController: AbortController | undefined;
  const publish = (next: Snapshot) => {
    snapshot = next;
    notify?.();
  };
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
      error => publish({ loading: false, failure: recordsFailure(error), value: snapshot.value }));
  };
  const download = (choice: ExportChoice) => {
    const value = snapshot.value;
    if (owner.readOnly || !notify || snapshot.loading || snapshot.failure || snapshot.exporting
      || snapshot.exportFailure?.kind === "stale" || !value?.selection.workflow || !value.totals.records) return;
    if (choice.scope === "day" && value.selection.from !== value.selection.to) return;
    const request = new AbortController();
    exportController = request;
    const settle = (failure?: RecordsFailure) => {
      if (!request.signal.aborted && notify) publish({ ...snapshot, exporting: false, exportFailure: failure });
    };
    publish({ ...snapshot, exporting: true, exportFailure: undefined });
    void downloadRecords(owner, value, choice, request.signal)
      .then(() => settle(), (error: unknown) => settle(recordsFailure(error)));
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
    if (!snapshot.loading && !snapshot.failure && snapshot.exportFailure?.kind !== "stale" && snapshot.value) setQuery(previous => ({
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

export function recordIdentityLabel({ person, identityRestricted, unavailableReason }: DailyRecord): string {
  if (identityRestricted) return "Identity restricted";
  if (unavailableReason === "older-evidence-format") return "Older evidence could not identify the person";
  if (unavailableReason === "identity-not-verified") return "Identity not verified by a lookup";
  if (!person) return "Unidentified";
  return person.label ?? "Identified · label unavailable";
}

export function recordJobLabel({ job, identityRestricted }: DailyRecord): string {
  if (!job || identityRestricted) return "Unavailable";
  const kind = job.kind === "position-number" ? "Position number" : "Employment record number";
  return `${kind} ${job.number}`;
}

export function groupRecordPage(rows: DailyRecordsWire["rows"]): DailyRecord[] {
  const workflows = new Map<string, Map<string, DailyRecord[]>>();
  for (const row of rows) {
    const people = workflows.get(row.workflowId) ?? new Map<string, DailyRecord[]>();
    const person = !row.identityRestricted && row.person ? row.person.key : recordIdentityLabel(row);
    const group = people.get(person) ?? [];
    group.push(row);
    people.set(person, group);
    workflows.set(row.workflowId, people);
  }
  return [...workflows.values()].flatMap(people => [...people.values()].flat());
}

export function monthDays(month: string): string[] {
  if (!/^\d{4}-\d{2}$/u.test(month)) return [];
  const count = new Date(`${month}-01T00:00:00Z`);
  if (!Number.isFinite(count.valueOf()) || count.toISOString().slice(0, 7) !== month) return [];
  count.setUTCMonth(count.getUTCMonth() + 1, 0);
  return Array.from({ length: count.getUTCDate() }, (_, index) => `${month}-${String(index + 1).padStart(2, "0")}`);
}

export function recordWorksheets({ query, metadata, snapshot }: DailyRecordsViewModel) {
  const today = metadata?.today;
  const days = monthDays(query.month).filter(day => today === undefined || day <= today);
  const { value, loading, failure } = snapshot;
  const currentWorkbook = !loading && !failure && value?.month === query.month
    ? value.workflows.find(workflow => workflow.workflowId === query.workflow) : undefined;
  const sheets = days.map(day => {
    const count = currentWorkbook?.days.find(sheet => sheet.day === day)?.records;
    const label = formatMonthDay(`${day}T00:00:00Z`, "UTC", "short");
    return { value: day, label: count === undefined ? label : `${label} (${count} retained ${count === 1 ? "run" : "runs"})` };
  });
  const sheet = query.from === query.to && days.includes(query.from) ? query.from : "";
  return { sheet, sheets };
}
