import { z } from "zod";
import { OnbaseInputSchema } from "../../systems/onbase/import-document.js";

export const OnbaseWorkflowInputSchema = OnbaseInputSchema.extend({
  referenceName: z.string().trim().min(1).optional(),
});
