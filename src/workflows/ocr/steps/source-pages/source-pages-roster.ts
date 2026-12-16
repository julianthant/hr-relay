import type { z } from "zod";
import { WORKSHEET_ROW_CHOICE_GATE, WorksheetRowChoiceSchema, type WorksheetRowChoice } from "../../../../models/processing/workbooks/reference-choice.js";
import { ReadWorksheetRowChoice } from "../../../../models/processing/workbooks/read-reference.js";
import type { OcrInputSchema } from "../../../../models/workflows/ocr/input.js";
import type { OcrPageOutcome, OcrPageReading } from "../../../../models/workflows/ocr/page-accounting.js";
import { hydrateOcrReviewSeed, type OcrReviewCheckpoint } from "../../../../models/workflows/ocr/review-seed.js";
import { chooseOcrRoster } from "../../../../rules/spreadsheets/ocr-roster.js";
import type { WorkflowAuthor } from "../../../../workflow-kit/workflow-definition.js";

export function reviewSeed(input: z.output<typeof OcrInputSchema>,
  outputs: Readonly<{ "build-review": OcrReviewCheckpoint; "read-pages": readonly OcrPageOutcome[]; "read-roster-choice": { choice: WorksheetRowChoice | null } }>) {
  const readings = new Map<string, OcrPageReading>(outputs["read-pages"].flatMap(page => page.state === "done" ? [[page.output.extractionId, page.output] as const] : []));
  return hydrateOcrReviewSeed(outputs["build-review"], extractionId => readings.get(extractionId), chooseOcrRoster(input, outputs["read-roster-choice"].choice ?? undefined));
}
const rosterChoiceGate = {
  id: WORKSHEET_ROW_CHOICE_GATE, label: "Choose roster rows", resolvedBy: "operator", result: WorksheetRowChoiceSchema,
  when: { kind: "equals", of: { from: "input", path: "rosterChoice" }, value: "required" },
} as const;
export function buildRosterChoice<Input extends z.ZodType>({ gate, task }: Pick<WorkflowAuthor<Input>, "gate" | "task">) {
  const choice = gate(rosterChoiceGate, []);
  const bound = task({ id: "read-roster-choice", contract: ReadWorksheetRowChoice, replay: "checkpoint" }, [choice],
    ({ outputs }) => ({ choice: outputs[WORKSHEET_ROW_CHOICE_GATE] ?? null }));
  return { choice, bound };
}
