import { z } from "zod";
import { createOnbaseInputSchema, OnbaseInputSchema } from "../../systems/onbase/import-document.js";

export const ONBASE_FILING_WORKFLOW_ID = "onbase";
export const OnbaseWorkflowInputSchema = OnbaseInputSchema.extend({
  referenceName: z.string().trim().min(1).optional(),
});

const savedText = z.string().min(1).refine(value => value === value.trim());
export const OnbaseWorkflowCanonicalInputSchema = createOnbaseInputSchema(savedText).extend({
  referenceName: savedText.optional(),
});
