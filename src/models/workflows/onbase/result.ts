import { z } from "zod";
import { OnbaseSavedDocumentSchema } from "../../systems/onbase/import-document.js";

export const OnbaseResultSchema = z.strictObject({
  disposition: z.enum(["committed", "already-present", "omitted"]),
  savedDocument: OnbaseSavedDocumentSchema.optional(),
}).refine(({ disposition, savedDocument }) => (disposition === "omitted") === (savedDocument === undefined), {
  path: ["savedDocument"], message: "A saved document is required only for a committed or already-present import.",
});
