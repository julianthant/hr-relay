import { z } from "zod";
import { OcrParentInputSchema } from "../ocr/parent-input.js";

export const StandaloneOcrInput = OcrParentInputSchema.pick({
  document: true, fileName: true, readingId: true, formType: true, roster: true, rosterChoice: true,
}).extend({
  fileName: OcrParentInputSchema.shape.fileName.unwrap(),
  rosterMode: z.enum(["saved", "none"]),
  roster: OcrParentInputSchema.shape.roster.default(null),
  reading: z.strictObject({ kind: z.literal("subscription") }),
});

export const StandaloneOcrCanonicalValue = StandaloneOcrInput.extend({
  roster: StandaloneOcrInput.shape.roster.removeDefault(),
  rosterChoice: StandaloneOcrInput.shape.rosterChoice.removeDefault(),
});
