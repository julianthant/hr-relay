import {
  DAILY_RECORDS_EXPORT_EMPTY, refusedRecordsDay,
  type DailyRecordsExportRequest, type DailyRecordsQuery, type DailyRecordsWire,
} from "../../../../models/dashboard/daily-records.js";
import { RunIdSchema, WorkflowIdSchema } from "../../../../rules/identity/ids.js";
import { DashboardClientError } from "../../../client/errors.js";
import type { SelectionDownload, DashboardClient } from "../../../client/index.js";
import { observeResource } from "../../../state/async-resource.js";

type RecordsFailure = { kind: "future"; today: string } | { kind: "stale" } | { kind: "unreadable"; runId: string; workflow?: string } | { kind: "empty" } | { kind: "other" };
export type Snapshot = { value?: DailyRecordsWire; loading: boolean; retrying?: boolean; failure?: RecordsFailure; exporting?: boolean; exportFailure?: RecordsFailure };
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

function observeRecords(load: () => Promise<DailyRecordsWire>,
  settle: (next: Snapshot) => void) {
  return observeResource(load, value => settle({ loading: false, value }),
    error => settle({ loading: false, failure: recordsFailure(error) }));
}

export function createRecordsRead(owner: RecordsOwner, query: DailyRecordsQuery | undefined, settled: (result: Snapshot) => void) {
  let snapshot: Snapshot = { loading: query !== undefined };
  let notify: (() => void) | undefined;
  let cancelRead: (() => void) | undefined;
  let controller: AbortController | undefined;
  let exportController: AbortController | undefined;
  const publish = (next: Snapshot) => {
    snapshot = next;
    notify?.();
  };
  const cancel = () => {
    controller?.abort();
    cancelRead?.();
    exportController?.abort();
  };
  const read = () => {
    if (!query || !notify) return;
    cancel();
    const request = new AbortController();
    controller = request;
    publish({ value: snapshot.value, loading: true, retrying: !!snapshot.failure });
    cancelRead = observeRecords(() => owner.client.dailyRecords(query, request.signal), next => {
      publish(next);
      settled(next);
    });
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
  return {
    snapshot: () => snapshot, read, download, cancel,
    subscribe(this: void, listener: () => void) {
      notify = listener;
      read();
      return () => {
        notify = undefined;
        cancel();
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
