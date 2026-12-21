import { DailyRecordsExportRequestSchema, DailyRecordsQuerySchema, DailyRecordsWireSchema, DAILY_RECORDS_PAGE_SIZE, type DailyRecordsExportRequest, type DailyRecordsQuery, type DailyRecordsSelection, type DailyRecordsWire } from "../../../models/dashboard/daily-records.js";
import { OPERATOR_XLSX_MEDIA_TYPE } from "../../../models/dashboard/xlsx-documents.js";
import { protocolError } from "../errors.js";
import { parseOrThrow } from "./query-parse.js";
import type { SelectionDownload } from "./selection-download.js";
import type { DashboardTransport } from "../transport.js";

const PATH = "/api/v1/records/daily";
export interface DailyRecordsQueries {
  dailyRecords(query: DailyRecordsQuery, signal?: AbortSignal): Promise<DailyRecordsWire>;
  exportDailyRecords(request: DailyRecordsExportRequest, signal?: AbortSignal): Promise<SelectionDownload>;
}

export function sameDailyRecordsSelection(first: DailyRecordsSelection, second: DailyRecordsSelection): boolean {
  return first.from === second.from && first.to === second.to && first.workflow === second.workflow && first.outcome === second.outcome;
}

function matches(query: DailyRecordsQuery, result: DailyRecordsWire): boolean {
  const { month, offset = 0, selectionDigest, ...selection } = query;
  const end = offset + result.rows.length;
  return result.month === month && result.offset === offset
    && sameDailyRecordsSelection(selection, result.selection)
    && (selectionDigest === undefined || result.selectionDigest === selectionDigest)
    && offset <= result.totals.records
    && result.rows.length === Math.min(DAILY_RECORDS_PAGE_SIZE, Math.max(0, result.totals.records - offset))
    && result.nextOffset === (end < result.totals.records ? end : null)
    && result.totals.distinctPeople + result.totals.unidentified <= result.totals.records
    && new Set(result.rows.map(row => row.id)).size === result.rows.length
    && result.rows.every(row => row.day >= selection.from && row.day <= selection.to
      && row.link.runId === row.runId
      && (selection.workflow === undefined || row.workflowId === selection.workflow)
      && (selection.outcome === undefined || row.outcome === selection.outcome));
}

export function createDailyRecordsQueries(transport: DashboardTransport): DailyRecordsQueries {
  return Object.freeze({
    async dailyRecords(input: DailyRecordsQuery, signal?: AbortSignal) {
      const query = DailyRecordsQuerySchema.parse(input);
      const parameters = new URLSearchParams();
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined) parameters.set(key, String(value));
      }
      const result = parseOrThrow(DailyRecordsWireSchema, PATH, await transport.requestJson(`${PATH}?${parameters}`, { signal }, { retry: true }));
      if (!matches(query, result)) throw protocolError("daily-records-selection-mismatch");
      return result;
    },
    async exportDailyRecords(input: DailyRecordsExportRequest, signal?: AbortSignal) {
      const request = DailyRecordsExportRequestSchema.parse(input);
      const accept = request.format === "xlsx" ? OPERATOR_XLSX_MEDIA_TYPE : "text/csv";
      const response = await transport.requestBinary(`${PATH}/export`, { method: "POST", body: JSON.stringify(request), signal, headers: { accept } });
      const filename = /^attachment; filename="([a-zA-Z0-9][a-zA-Z0-9._-]*)"$/u.exec(response.headers.get("content-disposition") ?? "")?.[1];
      const mediaType = response.headers.get("content-type");
      const validMedia = request.format === "xlsx" ? mediaType === OPERATOR_XLSX_MEDIA_TYPE
        : mediaType === "text/csv" || mediaType === "text/csv; charset=utf-8";
      if (!filename?.endsWith(`.${request.format}`) || !validMedia || mediaType === null || response.bytes.byteLength === 0)
        throw protocolError("daily-records-download-mismatch");
      return { filename, mediaType, bytes: response.bytes };
    },
  });
}
