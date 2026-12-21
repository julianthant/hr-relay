import type { z } from "zod";
import { defineCanonicalInput } from "../../workflow/canonical-input.js";
import { OCR_INPUT_EXAMPLE } from "../ocr/input.js";
import { StandaloneOcrCanonicalValue, StandaloneOcrInput } from "./canonical-value.js";

export { StandaloneOcrCanonicalValue, StandaloneOcrInput };

export const StandaloneOcrCanonicalInput = defineCanonicalInput(StandaloneOcrInput, StandaloneOcrCanonicalValue, [{
  document: OCR_INPUT_EXAMPLE.document, readingId: OCR_INPUT_EXAMPLE.readingId, formType: "oath",
  fileName: "sample.pdf", rosterMode: "none", reading: { kind: "subscription" },
}]);

export function standaloneOcrChild({ document, fileName, readingId, formType, reading }: z.output<typeof StandaloneOcrInput>) {
  return { document, fileName, readingId, formType, reading, approval: "review-only", roster: null } as const;
}
