import {
  DailyRecordsExportRequestSchema, DailyRecordsQuerySchema, DailyRecordsWireSchema, DAILY_RECORDS_PAGE_SIZE, matchesDailyRecordFilters,
  type DailyRecordsExportRequest, type DailyRecordsQuery, type DailyRecordsWire,
} from "../../../models/dashboard/daily-records.js";
import { OPERATOR_XLSX_MEDIA_TYPE } from "../../../models/dashboard/xlsx-documents.js";
import { protocolError } from "../errors.js";
import { parseOrThrow } from "./query-parse.js";
import { verifySelectionDownload, type SelectionDownload } from "./selection-download.js";
import type { DashboardTransport } from "../transport.js";

const PATH = "/api/v1/records/daily";
const SEARCH_PATH = "/api/v1/records/daily/search";
export interface DailyRecordsQueries {
  dailyRecords(query: DailyRecordsQuery, signal?: AbortSignal): Promise<DailyRecordsWire>;
  exportDailyRecords(request: DailyRecordsExportRequest, signal?: AbortSignal): Promise<SelectionDownload>;
}

function sameFilterValues(first: readonly string[] | undefined, second: readonly string[] | undefined): boolean {
  return first?.length === second?.length && (first === undefined || first.every((value, index) => value === second?.[index]));
}

function sameDailyRecordsSelection(first: DailyRecordsWire["selection"], second: DailyRecordsWire["selection"]): boolean {
  return first.from === second.from && first.to === second.to && first.workflow === second.workflow && first.outcome === second.outcome
    && first.sort === second.sort && sameFilterValues(first.workflowIds, second.workflowIds) && sameFilterValues(first.outcomes, second.outcomes);
}

function matches(query: DailyRecordsQuery, result: DailyRecordsWire): boolean {
  const { month, offset = 0, selectionDigest, search: _search, ...selection } = query;
  const end = offset + result.rows.length;
  const { records, distinctPeople, identified, unidentified, restricted, olderFormat, notVerified } = result.totals;
  return result.month === month && result.offset === offset
    && sameDailyRecordsSelection(selection, result.selection)
    && (selectionDigest === undefined || result.selectionDigest === selectionDigest)
    && offset <= result.totals.records
    && result.rows.length === Math.min(DAILY_RECORDS_PAGE_SIZE, Math.max(0, result.totals.records - offset))
    && result.nextOffset === (end < result.totals.records ? end : null)
    && distinctPeople <= identified
    && identified + unidentified + restricted + olderFormat + notVerified === records
    && new Set(result.rows.map(row => row.id)).size === result.rows.length
    && result.rows.every(row => row.day >= selection.from && row.day <= selection.to
      && row.link.runId === row.runId
      && matchesDailyRecordFilters(row, selection));
}

export function createDailyRecordsQueries(transport: DashboardTransport): DailyRecordsQueries {
  return Object.freeze({
    async dailyRecords(input: DailyRecordsQuery, signal?: AbortSignal) {
      const query = DailyRecordsQuerySchema.parse(input);
      const answered = (body: unknown) => {
        const result = parseOrThrow(DailyRecordsWireSchema, PATH, body);
        if (!matches(query, result)) throw protocolError("daily-records-selection-mismatch");
        return result;
      };
      if (query.search !== undefined || query.workflowIds !== undefined || query.outcomes !== undefined) {
        return answered(await transport.requestJson(SEARCH_PATH, { method: "POST", body: JSON.stringify(query), signal }, { retry: true }));
      }
      const parameters = new URLSearchParams();
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined) parameters.set(key, String(value));
      }
      return answered(await transport.requestJson(`${PATH}?${parameters}`, { signal }, { retry: true }));
    },
    async exportDailyRecords(input: DailyRecordsExportRequest, signal?: AbortSignal) {
      const request = DailyRecordsExportRequestSchema.parse(input);
      const path = "/api/v1/records/daily/export";
      const mediaType = request.format === "xlsx" ? OPERATOR_XLSX_MEDIA_TYPE : "text/csv; charset=utf-8";
      const response = await transport.requestBinary(path, {
        method: "POST", body: JSON.stringify(request), signal, headers: { accept: mediaType },
      });
      if (response.bytes.byteLength === 0) throw protocolError("daily-records-download-empty");
      return verifySelectionDownload(response, {
        path, filename: `daily-records.${request.format}`, mediaType, token: request.selection.selectionDigest,
      });
    },
  });
}
