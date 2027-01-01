import { z } from "zod";
import { DailyRecordsQuerySchema, type DailyRecordsQuery } from "../../../../models/dashboard/daily-records.js";
import { SectionUnavailableError } from "../../../runs/commands/refusals.js";
import type { DailyRecordsReader } from "../../../runs/queries/daily-records.js";
import type { DashboardApp } from "./api-types.js";
import { readBoundedUpload } from "./bounded-upload.js";
import { wireError } from "./failure-status.js";
import { operatorMutationIngressGuard } from "./operator-mutation-ingress.js";
import { rawRouteQuery } from "./request-parameters.js";

const offsetText = z.string().regex(/^(?:0|[1-9]\d*)$/u).transform(Number).optional();
const addressedQuery = DailyRecordsQuerySchema.refine(({ search, workflowIds, outcomes }) =>
  search === undefined && workflowIds === undefined && outcomes === undefined, {
  message: "Send a records search or multiple filters in the request body.",
});
const searchRefusal = "Use valid dates and a search of at most 200 characters.";

export function registerDailyRecordsReadRoute(app: DashboardApp, records: Pick<DailyRecordsReader, "read"> | undefined): void {
  const answer = async (query: DailyRecordsQuery, signal: AbortSignal) => {
    if (records === undefined) throw new SectionUnavailableError("Daily records authority is unavailable.");
    const wire = await records.read(query, signal);
    return new Response(typeof wire === "string" ? wire : JSON.stringify(wire), {
      headers: { "content-type": "application/json", "cache-control": "no-store" },
    });
  };
  app.get("/api/v1/records/daily", c => {
    const raw = rawRouteQuery(c.req.url);
    const offset = offsetText.parse(raw.offset);
    return answer(addressedQuery.parse({ ...raw, ...(offset === undefined ? {} : { offset }) }), c.req.raw.signal);
  });
  app.post("/api/v1/records/daily/search", operatorMutationIngressGuard, async c => {
    const refusal = wireError("SCHEMA_INVALID", searchRefusal, false);
    const bytes = await readBoundedUpload(c.req.raw.body, 4 * 1024);
    if (bytes === undefined) return c.json(refusal, 400);
    let body: unknown;
    try { body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
    catch { return c.json(wireError("SCHEMA_INVALID", searchRefusal, false), 400); }
    const query = DailyRecordsQuerySchema.safeParse(body);
    return query.success ? answer(query.data, c.req.raw.signal) : c.json(refusal, 400);
  });
}
