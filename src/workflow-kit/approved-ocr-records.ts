import type { z } from "zod";
import { ReadApprovedOcrSnapshot } from "../models/processing/ocr/read-approved-snapshot.js";
import type { WorksheetRowChoice } from "../models/processing/workbooks/reference-choice.js";
import { ApprovedOcrRecordInputSchema } from "../models/workflows/ocr/approved-record.js";
import type { OcrApprovedSnapshot } from "../models/ocr/review.js";
import type { WorkflowRef } from "../models/workflow/graph.js";
import { EidSchema, WorkflowIdSchema, type BrowserSystemId } from "../rules/identity/ids.js";
import { TaskError } from "./errors.js";
import { ERROR_CATALOG } from "../models/failures/error-catalog.js";
import { OcrInputSchema } from "../models/workflows/ocr/input.js";
import { OcrReviewedResultSchema, OcrWorkflowResultSchema } from "../models/workflows/ocr/result.js";
import type { WorkflowAuthor } from "./workflow-definition.js";
import { WORKSHEET_ROW_CHOICE_GATE, WorksheetRowChoiceSchema } from "../models/processing/workbooks/reference-choice.js";
import { ReadWorksheetRowChoice } from "../models/processing/workbooks/read-reference.js";

export function buildApprovedOcrRecords<Input extends z.ZodType, MemberInput extends z.ZodType, MemberResult extends z.ZodType>(
  { delegate, gate, task }: WorkflowAuthor<Input>, options: Readonly<{
    roster?: "none";
    ocrInput(input: z.output<Input>, choice: WorksheetRowChoice | undefined): z.input<typeof OcrInputSchema>;
    target: WorkflowRef<MemberInput, MemberResult>;
    memberSystem: BrowserSystemId;
    memberLabel: string;
    filter(record: OcrApprovedSnapshot["records"][number]): boolean;
    validate(records: readonly OcrApprovedSnapshot["records"][number][]): void;
    memberInput(input: z.output<Input>, approved: z.output<typeof ApprovedOcrRecordInputSchema>, ocr: z.output<typeof OcrReviewedResultSchema>,
      records: readonly OcrApprovedSnapshot["records"][number][]): z.input<MemberInput>;
  }>,
) {
  const roster = options.roster === "none" ? undefined : buildRosterChoice<Input>({ gate, task });
  const ocr = delegate({ id: "read-document", label: "Read and approve PDF",
    target: { id: WorkflowIdSchema.parse("ocr"), input: OcrInputSchema, result: OcrWorkflowResultSchema },
    edgeId: "document-ocr", cardinality: "one", await: "terminal", join: "one",
    policy: { onChildFailed: "fail-parent", cascadeCancel: "cascade", afterChildRetry: "manual-parent-resume", visibility: "hidden-unless-failed" },
  }, roster === undefined ? [] : [roster.bound], {
    bind: ({ input, outputs }) => ({ ...options.ocrInput(input, roster === undefined ? undefined : outputs["read-roster-choice"].choice ?? undefined), approval: "release" as const }),
    deriveChildItemId: (_input, context) => context.canonicalItemId });
  const approved = task({ id: "approved-records", label: "Read approved records", contract: ReadApprovedOcrSnapshot, replay: "always-rerun" }, [ocr], ({ outputs }) => {
    const child = outputs["read-document"];
    if (child.state !== "done" || child.output.approvedSnapshot === null) throw new TaskError(ReadApprovedOcrSnapshot.id, "OCR_REVIEW_REFUSED", ERROR_CATALOG.OCR_REVIEW_REFUSED.text);
    return child.output.approvedSnapshot;
  });
  const members = delegate({ id: "members", label: options.memberLabel, target: options.target,
    edgeId: "approved-records", cardinality: "many", await: "terminal", join: "all-settled",
    policy: { onChildFailed: "allow-partial", cascadeCancel: "cascade", afterChildRetry: "manual-parent-resume", visibility: "inline" },
  }, [ocr, approved], { bind: ({ input, outputs }) => {
    const reference = outputs["read-document"];
    if (reference.state !== "done" || reference.output.approvedSnapshot === null) throw new TaskError(ReadApprovedOcrSnapshot.id, "OCR_REVIEW_REFUSED", ERROR_CATALOG.OCR_REVIEW_REFUSED.text);
    const reviewed = OcrReviewedResultSchema.parse(reference.output);
    const records = outputs["approved-records"].snapshot.records.filter(options.filter);
    options.validate(records);
    return records.map(record =>
      options.memberInput(input, ApprovedOcrRecordInputSchema.parse({ approval: reference.output.approvedSnapshot, record }), reviewed, records));
  }, sourceRecordIds: ({ outputs }) => outputs["approved-records"].snapshot.records.filter(options.filter).map(record => [record.recordId]),
  deriveChildItemId: (_input, context) => context.canonicalItemId });
  return { ocr, approved, members, steps: [
    [{ key: "read-document", label: "Read and approve PDF", system: "local" }, [...(roster === undefined ? [] : [roster.choice, roster.bound]), ocr, approved]],
    [{ key: "members", label: options.memberLabel, system: options.memberSystem }, [members]],
  ] as const };
}

export function approvedRecordHasEid(record: OcrApprovedSnapshot["records"][number]): boolean {
  return EidSchema.safeParse(record.assertedEid).success;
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
