import type { z } from "zod";
import type { WorksheetRowChoice } from "../../../../models/processing/workbooks/reference-choice.js";
import type { OcrInputSchema } from "../../../../models/workflows/ocr/input.js";
import type { OcrPageOutcome, OcrPageReading } from "../../../../models/workflows/ocr/page-accounting.js";
import { hydrateOcrReviewSeed, type OcrReviewCheckpoint } from "../../../../models/workflows/ocr/review-seed.js";
import { chooseOcrRoster } from "../../../../rules/spreadsheets/ocr-roster.js";

export function reviewSeed(input: z.output<typeof OcrInputSchema>,
  outputs: Readonly<{ "build-review": OcrReviewCheckpoint; "read-pages": readonly OcrPageOutcome[]; "read-roster-choice": { choice: WorksheetRowChoice | null } }>) {
  const readings = new Map<string, OcrPageReading>(outputs["read-pages"].flatMap(page => page.state === "done" ? [[page.output.extractionId, page.output] as const] : []));
  return hydrateOcrReviewSeed(outputs["build-review"], extractionId => readings.get(extractionId), chooseOcrRoster(input, outputs["read-roster-choice"].choice ?? undefined));
}
