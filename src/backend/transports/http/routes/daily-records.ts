import { z } from "zod";
import { DailyRecordsExportRequestSchema, DailyRecordsQuerySchema } from "../../../../models/dashboard/daily-records.js";
import { SectionUnavailableError } from "../../../runs/commands/refusals.js";
import type { DailyRecordsReader } from "../../../runs/queries/daily-records.js";
import { downloadDailyRecords } from "../../../runs/exports/daily-records-download.js";
import { readBoundedUpload } from "./bounded-upload.js";
import { wireError } from "./failure-status.js";
import { operatorMutationIngressGuard } from "./operator-mutation-ingress.js";
import type { DashboardApp } from "./api-types.js";
import { rawRouteQuery } from "./request-parameters.js";

const offsetText = z.string().regex(/^(?:0|[1-9]\d*)$/u).transform(Number).optional();

export function registerDailyRecordsRoute(app: DashboardApp, records: DailyRecordsReader | undefined): void {
  app.get("/api/v1/records/daily", async c => {
    const raw = rawRouteQuery(c.req.url);
    const offset = offsetText.parse(raw.offset);
    const query = DailyRecordsQuerySchema.parse({ ...raw, ...(offset === undefined ? {} : { offset }) });
    if (records === undefined) throw new SectionUnavailableError("Daily records authority is unavailable.");
    const wire = await records.read(query, c.req.raw.signal);
    c.header("cache-control", "no-store");
    return typeof wire === "string" ? c.body(wire, 200, { "content-type": "application/json" }) : c.json(wire);
  });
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
    if (rows.length === 0) throw new SectionUnavailableError("No retained daily records match this selection.");
    return downloadDailyRecords(rows, request.data);
  });
}
