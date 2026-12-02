import { z } from "zod";
import { RunIdSchema } from "../../rules/identity/ids.js";
import { RunPanelSchema } from "./subscription.js";

export const RUN_PANEL_BATCH_LIMIT = 12;

export const RunPanelBatchIdsSchema = z.array(RunIdSchema).min(1).max(RUN_PANEL_BATCH_LIMIT)
  .refine(ids => new Set(ids).size === ids.length, "run panel batch IDs must be unique");

export const RunPanelBatchSchema = z.array(RunPanelSchema.options[0]).min(1).max(RUN_PANEL_BATCH_LIMIT);
