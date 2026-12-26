import { randomUUID } from "node:crypto";
import { z } from "zod";
import { CalendarQuerySchema } from "../../../../models/dashboard/calendar.js";
import { DateOnlySchema, PositiveIntSchema, ProjectionCursorSchema, RunIdSchema } from "../../../../rules/identity/ids.js";
import { emitOptionalDiagnostic } from "../../../logs/debug-events.js";
import { SectionUnavailableError } from "../../../runs/commands/refusals.js";
import { buildBootstrap } from "../../../runs/queries/bootstrap.js";
import { dashboardEventStreamBody } from "../subscriptions/sse-response.js";
import type { DashboardApp } from "./api-types.js";
import { PositiveIntegerTextSchema, rawRouteQuery } from "./request-parameters.js";
import { parseCrossDateSearchRouteQuery } from "./search-schema.js";
import type { ShellRouteDeps } from "./shell-types.js";

const StreamQuerySchema = z.strictObject({
  topics: z.string().regex(/^dashboard-day:\d{4}-\d{2}-\d{2}(?:,run:[^,]+)?$/u, "events-topics-invalid")
    .transform(topics => {
      const [day, run] = topics.split(",run:");
      return { day: day?.slice("dashboard-day:".length), ...(run === undefined ? {} : { run }) };
    }).pipe(z.strictObject({ day: DateOnlySchema, run: RunIdSchema.optional() })),
  cursor: ProjectionCursorSchema.optional(),
  projectionGeneration: PositiveIntegerTextSchema.pipe(PositiveIntSchema).optional(),
  deferMonthCounts: z.literal("true").optional(),
});

const StreamResumeSchema = z.strictObject({
  lastEventId: ProjectionCursorSchema.optional(),
  lastProjectionGeneration: PositiveIntSchema.optional(),
}).superRefine((resume, context) => {
  if (resume.lastProjectionGeneration !== undefined && resume.lastEventId === undefined) {
    context.addIssue({
      code: "custom",
      path: ["lastProjectionGeneration"],
      message: "a projection generation can resume only the cursor it qualifies",
    });
  }
});

function laneJson(body: string): Response {
  return new Response(body, { headers: { "content-type": "application/json" } });
}

export function registerShellReadRoutes(app: DashboardApp, deps: Pick<ShellRouteDeps, "bootstrap" | "calendar" | "search" | "searchPage">): void {
  app.get("/api/v1/bootstrap", async (c) => c.json(await buildBootstrap(deps.bootstrap)));

  app.get("/api/v1/calendar", async (c) => {
    const entries = [...new URL(c.req.url).searchParams];
    if (new Set(entries.map(([key]) => key)).size !== entries.length) throw new Error("calendar-duplicate-query");
    const query = CalendarQuerySchema.parse(Object.fromEntries(entries));
    if (deps.calendar === undefined) throw new SectionUnavailableError("calendar authority is unavailable");
    const result = await deps.calendar.read(query, c.req.raw.signal);
    return typeof result === "string" ? laneJson(result) : c.json(result);
  });

  app.get("/api/v1/search", async (c) => {
    const query = parseCrossDateSearchRouteQuery(c.req.url);
    return deps.searchPage === undefined ? c.json(deps.search.search(query)) : laneJson(await deps.searchPage(query, c.req.raw.signal));
  });
}

export function registerShellEventRoute(app: DashboardApp, deps: Pick<ShellRouteDeps, "hub" | "debugEvents">): void {
  app.get("/events/v1", async (c) => {
    const query = StreamQuerySchema.parse(rawRouteQuery(c.req.url));
    const connectionId = randomUUID();
    const lifecycle = (phase: "started" | "settled" | "failed" | "reset", durationMs: number) =>
      emitOptionalDiagnostic(() => deps.debugEvents?.emit({ category: "sse", phase, correlationId: connectionId, durationMs },
        { kind: "transport", connectionId }));
    const rawGeneration = c.req.header("Dashboard-Projection-Generation");
    const resume = StreamResumeSchema.parse({
      lastEventId: c.req.header("Last-Event-ID") ?? query.cursor,
      lastProjectionGeneration: rawGeneration === undefined ? query.projectionGeneration : Number(rawGeneration),
    });
    const connection = await deps.hub.connect({ ...query.topics, ...resume,
      ...(c.req.header("Dashboard-Logs-Through") === "1" && { coveredLogs: true }),
      ...(query.deferMonthCounts === undefined ? {} : { deferMonthCounts: true }) }, c.req.raw.signal);
    const stream = dashboardEventStreamBody(connection, lifecycle);
    return new Response(stream, {
      status: 200,
      headers: {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      },
    });
  });
}
