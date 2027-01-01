import {
  DAILY_RECORDS_EXPORT_EMPTY, refusedRecordsDay,
  type DailyRecordsExportRequest, type DailyRecordsQuery, type DailyRecordsWire,
} from "../../../../models/dashboard/daily-records.js";
import { RunIdSchema, WorkflowIdSchema } from "../../../../rules/identity/ids.js";
import { DashboardClientError } from "../../../client/errors.js";
import type { SelectionDownload, DashboardClient } from "../../../client/index.js";
import { observeResource } from "../../../state/async-resource.js";

type RecordsFailure = { kind: "future"; today: string } | { kind: "stale" } | { kind: "unreadable"; runId: string; workflow?: string } | { kind: "empty" } | { kind: "other" };
export type Snapshot = { value?: DailyRecordsWire; loading: boolean; failure?: RecordsFailure; exporting?: boolean; exportFailure?: RecordsFailure };
type RecordsOwner = { client: DashboardClient; readOnly: string | undefined };
type ExportChoice = Pick<DailyRecordsExportRequest, "scope" | "format">;

function recordsFailure(error: unknown): RecordsFailure {
  if (error instanceof DashboardClientError && error.kind === "http") {
    if (error.code === "SECTION_UNAVAILABLE") {
      if (error.message === DAILY_RECORDS_EXPORT_EMPTY) return { kind: "empty" };
      const today = refusedRecordsDay(error.message);
      if (today) return { kind: "future", today };
    }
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

async function downloadRecords(owner: RecordsOwner, shown: { value: DailyRecordsWire; search: DailyRecordsQuery["search"] }, choice: ExportChoice, signal: AbortSignal) {
  const { value: { month, selectionDigest, selection }, search } = shown;
  const { workflow, workflowIds, ...filters } = selection;
  if (!workflow || workflowIds) return;
  const result = await owner.client.exportDailyRecords({
    ...choice, selection: { ...filters, workflow, month, search, selectionDigest },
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

function observeRecords(load: (signal: AbortSignal) => Promise<DailyRecordsWire>, settle: (next: Snapshot) => void) {
  const request = new AbortController();
  const cancel = observeResource(() => load(request.signal), value => settle({ loading: false, value }),
    error => settle({ loading: false, failure: recordsFailure(error) }));
  return () => {
    cancel();
    request.abort();
  };
}

function createRecordsSelection(load: ((signal: AbortSignal) => Promise<DailyRecordsWire>) | undefined, settled: (result: Snapshot) => void) {
  let open = false;
  let pending = false;
  let cancelRead: (() => void) | undefined;
  const stopRead = () => {
    cancelRead?.();
    cancelRead = undefined;
  };
  const suspend = () => {
    if (!cancelRead) return;
    pending = true;
    stopRead();
  };
  const readPending = () => {
    if (!open || !pending || !load || document.visibilityState === "hidden") return;
    pending = false;
    cancelRead = observeRecords(signal => {
      signal.throwIfAborted();
      if (document.visibilityState === "hidden") {
        suspend();
        signal.throwIfAborted();
      }
      return load(signal);
    }, next => {
      cancelRead = undefined;
      settled(next);
    });
  };
  const visibilityChanged = () => {
    if (document.visibilityState === "hidden") suspend();
    else readPending();
  };
  return {
    read() {
      stopRead();
      pending = true;
      readPending();
    },
    open() {
      open = true;
      document.addEventListener("visibilitychange", visibilityChanged);
      return () => {
        open = false;
        pending = false;
        document.removeEventListener("visibilitychange", visibilityChanged);
        stopRead();
      };
    },
  };
}

export function createRecordsRead(owner: RecordsOwner, query: DailyRecordsQuery | undefined, settled: (result: Snapshot) => void) {
  let snapshot: Snapshot = { loading: query !== undefined };
  let notify: (() => void) | undefined;
  let exportController: AbortController | undefined;
  const publish = (next: Snapshot) => {
    snapshot = next;
    notify?.();
  };
  const selection = createRecordsSelection(query && (signal => owner.client.dailyRecords(query, signal)), next => {
    publish(next);
    settled(next);
  });
  const read = () => {
    if (!query || !notify) return;
    exportController?.abort();
    publish({ loading: true });
    selection.read();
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
    void downloadRecords(owner, { value, search: query?.search }, choice, request.signal)
      .then(() => settle(), (error: unknown) => settle(recordsFailure(error)));
  };
  const cancelDownload = () => {
    exportController?.abort();
    if (snapshot.exporting) publish({ ...snapshot, exporting: false });
  };
  return {
    snapshot: () => snapshot, read, download, cancelDownload,
    subscribe(this: void, listener: () => void) {
      notify = listener;
      const close = selection.open();
      read();
      return () => {
        notify = undefined;
        close();
        exportController?.abort();
        snapshot = { loading: query !== undefined };
      };
    },
  };
}

export function failureText({ kind }: { kind: Exclude<RecordsFailure["kind"], "unreadable"> }, exporting: boolean): { sentence: string; action?: string } {
  if (kind === "future") return { sentence: "Choose dates through today (Pacific)" };
  if (kind === "empty") return { sentence: "No records match this selection" };
  if (kind === "stale") return { sentence: "Records changed", action: "Refresh" };
  return exporting ? { sentence: "Could not download records" } : { sentence: "Could not load records", action: "Retry" };
}
