import { z } from "zod";
import { RunIdSchema } from "../../rules/identity/ids.js";

export const ActivitySortDirectionSchema = z.enum(["ascending", "descending"]);

export const ActivityMetricSchema = z.enum(["completed", "outstanding", "failed", "timed"]);

export const ActivitySortColumnSchema = z.enum(["name", "duration"]);

export const ActivityPopulationBrowseSchema = z.strictObject({
  metric: ActivityMetricSchema, workflow: z.string().min(1).optional(),
  query: z.string().optional(), sort: z.strictObject({ column: ActivitySortColumnSchema, direction: ActivitySortDirectionSchema }).optional(),
  page: z.number().int().nonnegative(), run: RunIdSchema.optional(),
});
