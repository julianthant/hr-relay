import { z } from "zod";
import { ActivityPopulationRangeSchema, ActivityPopulationTokenSchema, ActivityPopulationSelectedRequestSchema,
  ActivityPopulationSelectionSchema, ActivityPopulationSelectedReadSchema } from "../../../../models/dashboard/activity.js";
import { ActivityPopulationError } from "../../../runs/queries/activity-population.js";
import { ActivitySnapshotError } from "../../../runs/queries/activity-selection.js";
import { DashboardReadFailedError } from "../../../runs/commands/refusals.js";
import { AuthoritySnapshotChangedError } from "../../../storage/sqlite/authority-errors.js";
import { selectionDownload } from "../../../runs/exports/selection-download.js";

import { operatorMutationIngressGuard } from "./operator-mutation-ingress.js";
import { readBoundedUpload } from "./bounded-upload.js";
import type { DashboardApp } from "./api-types.js";
import type { ActivityRouteDeps } from "./activity-types.js";

const reportBound = z.iso.date({ error: (issue) => issue.input === undefined ? "an activity report requires both from= and to= as YYYY-MM-DD" : undefined });
const reportRange = { from: reportBound, to: reportBound };

function populationParameters(url: string): Record<string, string> {
  const parameters = [...new URL(url).searchParams];
  if (new Set(parameters.map(([key]) => key)).size !== parameters.length) throw new ActivityPopulationError("ACTIVITY_POPULATION_RANGE_INVALID");
  return Object.fromEntries(parameters);
}

function populationFailure(error: unknown): never {
  if (error instanceof ActivityPopulationError || error instanceof ActivitySnapshotError || error instanceof AuthoritySnapshotChangedError) throw error;
  throw new DashboardReadFailedError(error);
}

const laneJson = (body: string) => new Response(body, { headers: { "content-type": "application/json" } });

async function selectedRequest(request: Request) {
  const invalid = new ActivityPopulationError("ACTIVITY_POPULATION_BROWSE_INVALID");
  if (new URL(request.url).search) throw invalid;
  const bytes = await readBoundedUpload(request.body, 16 * 1024);
  if (!bytes) throw invalid;
  let body: unknown;
  try { body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { throw invalid; }
  const parsed = ActivityPopulationSelectedRequestSchema.safeParse(body);
  if (parsed.success) return parsed.data;
  const issues = parsed.error.issues;
  if (issues.some(({ path, code }) => path[0] === "from" || path[0] === "to" || (!path.length && code === "custom")))
    throw new ActivityPopulationError("ACTIVITY_POPULATION_RANGE_INVALID");
  if (issues.some(({ path }) => path[0] === "snapshot")) throw new ActivitySnapshotError("ACTIVITY_SNAPSHOT_INVALID_OR_EXPIRED");
  throw invalid;
}

export function registerActivityRoutes(app: DashboardApp, deps: ActivityRouteDeps): void {
  app.get("/api/v1/reports/activity", async (c) => {
    const parameters=[...new URL(c.req.url).searchParams];
    if(new Set(parameters.map(([key])=>key)).size!==parameters.length)throw new Error("activity-report-duplicate-query");
    const {from,to}=z.strictObject(reportRange).parse(Object.fromEntries(parameters));
    const report = await deps.activity.read(from, to);
    return typeof report === "string" ? laneJson(report) : c.json(report);
  });

  app.get("/api/v1/reports/activity/population", async (c) => {
    try {
      const range = ActivityPopulationRangeSchema.safeParse(populationParameters(c.req.url));
      if (!range.success) throw new ActivityPopulationError("ACTIVITY_POPULATION_RANGE_INVALID");
      const selection = await deps.activityPopulation.read(range.data);
      return typeof selection === "string" ? laneJson(selection) : c.json(ActivityPopulationSelectionSchema.parse(selection));
    } catch (error) { populationFailure(error); }
  });

  app.post("/api/v1/reports/activity/population/selected", operatorMutationIngressGuard, async c => {
    try {
      const { from, to, snapshot, browse } = await selectedRequest(c.req.raw);
      const read = await deps.activityPopulation.readSelected({ from, to }, snapshot, browse);
      return typeof read === "string" ? laneJson(read) : c.json(ActivityPopulationSelectedReadSchema.parse(read));
    } catch (error) { populationFailure(error); }
  });

  app.get("/api/v1/reports/activity/population.csv", async (c) => {
    try {
      const parameters = populationParameters(c.req.url);
      const range = ActivityPopulationRangeSchema.safeParse({ from: parameters.from, to: parameters.to });
      if (!range.success) throw new ActivityPopulationError("ACTIVITY_POPULATION_RANGE_INVALID");
      const token = ActivityPopulationTokenSchema.safeParse(parameters.snapshot);
      if (!token.success) throw new ActivitySnapshotError("ACTIVITY_SNAPSHOT_INVALID_OR_EXPIRED");
      if (!z.strictObject({ from: z.string(), to: z.string(), snapshot: z.string() }).safeParse(parameters).success) throw new ActivityPopulationError("ACTIVITY_POPULATION_RANGE_INVALID");
      const exported = await deps.activityPopulation.exportSelected(range.data, token.data);
      return selectionDownload(exported.csv, exported.filename, exported.mediaType, token.data);
    } catch (error) { populationFailure(error); }
  });

}
