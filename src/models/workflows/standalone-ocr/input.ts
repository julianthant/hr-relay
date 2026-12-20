import { z } from "zod";
import { defineCanonicalInput } from "../../workflow/canonical-input.js";
import { OCR_INPUT_EXAMPLE, OcrParentInputSchema } from "../ocr/input.js";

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

export const StandaloneOcrCanonicalInput = defineCanonicalInput(StandaloneOcrInput, StandaloneOcrCanonicalValue, [{
  document: OCR_INPUT_EXAMPLE.document, readingId: OCR_INPUT_EXAMPLE.readingId, formType: "oath",
  fileName: "sample.pdf", rosterMode: "none", reading: { kind: "subscription" },
}]);

export function standaloneOcrChild({ document, fileName, readingId, formType, reading }: z.output<typeof StandaloneOcrInput>) {
  return { document, fileName, readingId, formType, reading, approval: "review-only", roster: null } as const;
}
