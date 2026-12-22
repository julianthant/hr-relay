import { useCallback, useMemo, useRef, useSyncExternalStore } from "react";
import {
  DAILY_RECORDS_EXPORT_EMPTY, DailyRecordsQuerySchema,
  type DailyRecord, type DailyRecordsExportRequest, type DailyRecordsQuery, type DailyRecordsWire,
} from "../../../../models/dashboard/daily-records.js";
import { RunIdSchema, WorkflowIdSchema } from "../../../../rules/identity/ids.js";
import { DashboardClientError } from "../../../client/errors.js";
import { sameDailyRecordsSelection, type SelectionDownload, type DashboardClient } from "../../../client/index.js";
import { useDashboardClient, useDashboardCommandBinding, useDashboardReadOnlyReason } from "../../../state/client-context-model.js";
import { formatMonthDay } from "../../../lib/date-format.js";
import { useRecordsQuery } from "./daily-records-selection.js";
import { observeResource } from "../../../state/async-resource.js";

type RecordsFailure = { kind: "stale" } | { kind: "unreadable"; runId: string; workflow?: string } | { kind: "empty" } | { kind: "other" };
type Snapshot = { value?: DailyRecordsWire; loading: boolean; failure?: RecordsFailure; exporting?: boolean; exportFailure?: RecordsFailure };
type RecordsOwner = { client: DashboardClient; readOnly: string | undefined };
type ExportChoice = Pick<DailyRecordsExportRequest, "scope" | "format">;

const laterDay = (day: string, other = day) => other > day ? other : day;

function recordsFailure(error: unknown): RecordsFailure {
  if (error instanceof DashboardClientError && error.kind === "http") {
    if (error.code === "SECTION_UNAVAILABLE" && error.message === DAILY_RECORDS_EXPORT_EMPTY) return { kind: "empty" };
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
  try {
    link.click();
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function downloadRecords(owner: RecordsOwner, value: DailyRecordsWire, choice: ExportChoice, signal: AbortSignal) {
  const { month, selectionDigest, selection } = value;
  if (!selection.workflow) return;
  const result = await owner.client.exportDailyRecords({
    ...choice, selection: { ...selection, workflow: selection.workflow, month, selectionDigest },
  }, signal);
  if (!signal.aborted) saveDownload(result);
}

export function canExportRecords(snapshot: Snapshot, scope: ExportChoice["scope"], readOnly?: string) {
  const { value } = snapshot;
  if (readOnly || !value?.selection.workflow || snapshot.loading || snapshot.failure || snapshot.exporting
    || snapshot.exportFailure?.kind === "stale") return false;
  if (scope === "workbook") return true;
  return value.totals.records > 0 && (scope === "range" || value.selection.from === value.selection.to);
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
    if (!notify || !value || !canExportRecords(snapshot, choice.scope, owner.readOnly)) return;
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

export function useDailyRecords() {
  const client = useDashboardClient();
  const authority = useDashboardCommandBinding()?.authority.epoch;
  const readOnly = useDashboardReadOnlyReason();
  const { query, today: clockDay, change, page: setPage, saveDefault } = useRecordsQuery();
  const parsed = DailyRecordsQuerySchema.safeParse(query);
  const owner = useMemo(() => ({ client, authority, readOnly }), [client, authority, readOnly]);
  const catalog = useRef<{ storeOwner: unknown; value: DailyRecordsWire } | undefined>(undefined);
  if (catalog.current?.storeOwner !== owner) catalog.current = undefined;
  const checkDay = laterDay(clockDay, catalog.current?.value.today);
  const future = query.to > checkDay || query.from > checkDay;
  const valid = parsed.success && !future;
  const store = useMemo(() => createRecordsRead(owner, valid ? query : undefined), [owner, query, valid]);
  const subscribe = useCallback((listener: () => void) => {
    saveDefault();
    return store.subscribe(listener);
  }, [saveDefault, store]);
  const snapshot = useSyncExternalStore(subscribe, store.snapshot, store.snapshot);
  if (snapshot.value) catalog.current = { storeOwner: owner, value: snapshot.value };
  const metadata = catalog.current?.storeOwner === owner ? catalog.current.value : undefined;
  const today = laterDay(clockDay, metadata?.today);
  const page = (offset: number) => {
    if (!snapshot.loading && !snapshot.failure && snapshot.exportFailure?.kind !== "stale" && snapshot.value) {
      setPage(offset, snapshot.value.selectionDigest);
    }
  };
  const retained = metadata && metadata.month === query.month && metadata.selectionDigest === query.selectionDigest
    && sameDailyRecordsSelection(metadata.selection, query);
  const presentation = valid && retained && !snapshot.value ? { ...snapshot, value: metadata } : snapshot;
  const retry = () => {
    if (query.selectionDigest !== undefined) change({});
    else store.read();
  };
  return { query, today, valid, future, snapshot: presentation, metadata, change, page, retry, download: store.download, readOnly };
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

export function recordWorksheets({ query, today, snapshot }: DailyRecordsViewModel) {
  const days = monthDays(query.month).filter(day => day <= today);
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
