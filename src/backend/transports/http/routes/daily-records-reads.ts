import { z } from "zod";
import { DailyRecordsQuerySchema } from "../../../../models/dashboard/daily-records.js";
import { SectionUnavailableError } from "../../../runs/commands/refusals.js";
import type { DailyRecordsReader } from "../../../runs/queries/daily-records.js";
import type { DashboardApp } from "./api-types.js";
import { rawRouteQuery } from "./request-parameters.js";

const offsetText = z.string().regex(/^(?:0|[1-9]\d*)$/u).transform(Number).optional();

export function registerDailyRecordsReadRoute(app: DashboardApp, records: Pick<DailyRecordsReader, "read"> | undefined): void {
  app.get("/api/v1/records/daily", async c => {
    const raw = rawRouteQuery(c.req.url);
    const offset = offsetText.parse(raw.offset);
    const query = DailyRecordsQuerySchema.parse({ ...raw, ...(offset === undefined ? {} : { offset }) });
    if (records === undefined) throw new SectionUnavailableError("Daily records authority is unavailable.");
    const wire = await records.read(query, c.req.raw.signal);
    c.header("cache-control", "no-store");
    return typeof wire === "string" ? c.body(wire, 200, { "content-type": "application/json" }) : c.json(wire);
  });
}
