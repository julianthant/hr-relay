import { z } from "zod";
import { ActivityPopulationRangeSchema, ActivityPopulationTokenSchema, ActivityPopulationBrowseSchema, ActivityPopulationSelectedRequestSchema, ActivityPopulationSelectionSchema, ActivityPopulationSelectedReadSchema } from "../../../../models/dashboard/activity-population.js";
import { ActivityPopulationError } from "../../../runs/queries/activity-population.js";
import { ActivitySnapshotError } from "../../../runs/queries/activity-selection.js";
import { DashboardReadFailedError } from "../../../runs/commands/refusals.js";
import { AuthoritySnapshotChangedError } from "../../../storage/sqlite/authority-errors.js";
import { selectionDownload } from "../../../runs/exports/selection-download.js";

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

  app.get("/api/v1/reports/activity/population/selected", async (c) => {
    try {
      const parameters = populationParameters(c.req.url);
      const range = ActivityPopulationRangeSchema.safeParse({ from: parameters.from, to: parameters.to });
      if (!range.success) throw new ActivityPopulationError("ACTIVITY_POPULATION_RANGE_INVALID");
      const token = ActivityPopulationTokenSchema.safeParse(parameters.snapshot);
      if (!token.success) throw new ActivitySnapshotError("ACTIVITY_SNAPSHOT_INVALID_OR_EXPIRED");
      let browse: unknown;
      if (parameters.browse !== undefined) {
        try { browse = JSON.parse(parameters.browse); }
        catch { throw new ActivityPopulationError("ACTIVITY_POPULATION_BROWSE_INVALID"); }
        if (!ActivityPopulationBrowseSchema.safeParse(browse).success) throw new ActivityPopulationError("ACTIVITY_POPULATION_BROWSE_INVALID");
      }
      const parsed = z.strictObject({ from: z.string(), to: z.string(), snapshot: z.string(), browse: z.string().optional() }).safeParse(parameters);
      if (!parsed.success) throw new ActivityPopulationError("ACTIVITY_POPULATION_BROWSE_INVALID");
      const request = ActivityPopulationSelectedRequestSchema.parse({ ...range.data, snapshot: token.data, ...(browse === undefined ? {} : { browse }) });
      const read = await deps.activityPopulation.readSelected(range.data, request.snapshot, request.browse);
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
