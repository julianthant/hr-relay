import { DAILY_RECORDS_EXPORT_EMPTY, DailyRecordsExportRequestSchema } from "../../../../models/dashboard/daily-records.js";
import { SectionUnavailableError } from "../../../runs/commands/refusals.js";
import type { DailyRecordsReader } from "../../../runs/queries/daily-records.js";
import { downloadDailyRecords } from "../../../runs/exports/daily-records-download.js";
import { readBoundedUpload } from "./bounded-upload.js";
import { wireError } from "./failure-status.js";
import { operatorMutationIngressGuard } from "./operator-mutation-ingress.js";
import type { DashboardApp } from "./api-types.js";
import { registerDailyRecordsReadRoute } from "./daily-records-reads.js";

export function registerDailyRecordsRoute(app: DashboardApp, records: DailyRecordsReader | undefined): void {
  registerDailyRecordsReadRoute(app, records);
  app.post("/api/v1/records/daily/export", operatorMutationIngressGuard, async c => {
    if (records?.readExport === undefined) throw new SectionUnavailableError("Daily records export authority is unavailable.");
    const bytes = await readBoundedUpload(c.req.raw.body, 4 * 1024);
    if (bytes === undefined) return c.json(wireError("SCHEMA_INVALID", "The daily records export request exceeds 4 KiB.", false), 400);
    let body: unknown;
    try { body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
    catch { return c.json(wireError("SCHEMA_INVALID", "The daily records export request must be valid JSON.", false), 400); }
    const request = DailyRecordsExportRequestSchema.safeParse(body);
    if (!request.success) return c.json(wireError("SCHEMA_INVALID", "Select a workflow, valid dates and the current selection digest.", false), 400);
    const rows = await records.readExport(request.data, c.req.raw.signal);
    if (rows.length === 0) throw new SectionUnavailableError(DAILY_RECORDS_EXPORT_EMPTY);
    return downloadDailyRecords(rows, request.data);
  });
}
