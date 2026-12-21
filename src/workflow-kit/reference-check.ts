import { classifyNameSimilarity, matchesExactPersonName } from "../rules/matching/name-match.js";
import { spreadsheetField, type SpreadsheetFieldType } from "../models/fields/workbook-fields.js";
import type { CompareReferenceFields, ReadReferenceFieldsResultSchema, ReferenceField, ReferenceFieldApproval, ReferenceMatch, ReferenceMismatch, ReferenceSheet } from "../models/processing/workbooks/reference-fields.js";
import { z } from "zod";
import { NodeIdSchema } from "../rules/identity/ids.js";
import { deepFreeze } from "../rules/validation/immutability.js";
import { canonicalJsonStringify } from "../rules/validation/canonical-json.js";
import { REFERENCE_CHECK_ID, ReferenceKeyFieldSchema } from "../models/processing/workbooks/reference-fields.js";
import type { StepOmissionForm, StepOmissionProduceContext } from "../models/workflow/step-omission.js";
import { ReadWorksheetRowChoice } from "../models/processing/workbooks/read-reference.js";
import { WORKSHEET_ROW_CHOICE_GATE, WorksheetRowChoiceSchema } from "../models/processing/workbooks/reference-choice.js";
import type { WorkflowAuthor } from "./workflow-definition.js";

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

export const REFERENCE_RESULT_FORM = deepFreeze({
  fields: [{ key: "referenceResult", label: "Reference spreadsheet result", kind: "enum", values: ["Confirmed", "Unconfirmed", "Not checked"] }],
} satisfies StepOmissionForm);

export function manualReferenceReview({ facts, scope }: StepOmissionProduceContext) {
  return { captured: null, matches: [], mismatches: [], review: scope.dryRun === undefined && facts.referenceResult !== "Confirmed" ? true : null };
}

const SourceFields = z.record(z.string(), z.union([z.string().min(1), z.array(z.string().min(1)).min(2)]));
const ReferenceCheckDefinitionSchema = z.strictObject({
  key: ReferenceKeyFieldSchema,
  input: SourceFields.optional(),
  lookupName: z.string().min(1).optional(),
  manual: z.enum(["values", "review-on-own-start"]).optional(),
  reviewMissing: z.literal(true).optional(),
  writeReview: z.strictObject({ source: NodeIdSchema, before: z.array(NodeIdSchema).min(1) }).optional(),
  outputs: z.record(z.string().refine(id => NodeIdSchema.safeParse(id).success), SourceFields),
});
export type ReferenceCheckDefinition = z.input<typeof ReferenceCheckDefinitionSchema>;

export function defineReferenceCheck(spec: ReferenceCheckDefinition) {
  const definition = ReferenceCheckDefinitionSchema.parse(spec);
  for (const source of [definition.input ?? {}, ...Object.values(definition.outputs)]) {
    for (const field of Object.keys(source)) spreadsheetField(field);
  }
  return deepFreeze({ ...definition, selection: { id: REFERENCE_CHECK_ID, keyFieldId: definition.key } });
}

function valueAt(value: unknown, path: string): string {
  let selected = value;
  for (const key of path.split(".")) {
    const unique = key.endsWith("[]");
    const member = unique ? key.slice(0, -2) : key;
    if (selected === null || typeof selected !== "object" || !Object.hasOwn(selected, member)) return "";
    selected = Reflect.get(selected, member);
    if (unique) {
      if (!Array.isArray(selected) || selected.length !== 1) return "";
      selected = selected[0];
    }
  }
  return typeof selected === "string" || typeof selected === "number" ? String(selected).trim() : "";
}

export function referenceFieldsAt(fields: Readonly<Record<string, string | readonly string[]>>, value: unknown): ReferenceField[] {
  return Object.entries(fields).flatMap(([field, path]) => {
    const parts = typeof path === "string" ? [valueAt(value, path)] : path.map(part => valueAt(value, part));
    const text = parts.every(Boolean) ? parts.join(" ") : "";
    return text.length > 0 ? [{ field, value: text }] : [];
  });
}

function dateKey(value: string): string {
  const us = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/u.exec(value);
  return us === null ? value : `${us[3]}-${us[1].padStart(2, "0")}-${us[2].padStart(2, "0")}`;
}

function comparisonValue(type: SpreadsheetFieldType, value: string): string {
  switch (type) {
    case "email": return value.toLowerCase();
    case "date": return dateKey(value);
    default: return value;
  }
}

export function newReferenceFields(fields: readonly ReferenceField[], compared: readonly ReferenceField[] = []): ReferenceField[] {
  const seen = [...compared];
  return fields.filter(field => {
    const type = spreadsheetField(field.field).type;
    if (seen.some(previous => previous.field === field.field && (type === "name"
      ? matchesExactPersonName(previous.value, field.value)
      : comparisonValue(type, previous.value) === comparisonValue(type, field.value)))) return false;
    seen.push(field);
    return true;
  });
}

export function compareReferenceFields(
  sheets: readonly ReferenceSheet[], fields: readonly ReferenceField[], approved: readonly ReferenceFieldApproval[],
): Readonly<{ matches: ReferenceMatch[]; mismatches: ReferenceMismatch[] }> {
  const matches: ReferenceMatch[] = [], mismatches: ReferenceMismatch[] = [];
  const distinct = newReferenceFields(fields);
  const compareSheet = ({ source, sheet, rows }: ReferenceSheet) => {
    for (const { row, values } of rows) {
      for (const { field, value: actual } of distinct) {
        const expected = values.find(cell => cell.field === field)?.value;
        if (expected === undefined) continue;
        const comparison = { sheet, row, field };
        const type = spreadsheetField(field).type;
        const agrees = type === "name" ? classifyNameSimilarity(expected, actual) !== "different"
          : comparisonValue(type, expected) === comparisonValue(type, actual);
        if (agrees) matches.push(comparison);
        else if (!approved.some(item => item.source === source && item.field === field)) {
          mismatches.push({ source, ...comparison, expected, actual });
        }
      }
    }
  };
  for (const sheet of sheets) compareSheet(sheet);
  return { matches, mismatches };
}

export function compareReferenceCapture(input: z.output<typeof CompareReferenceFields.input>, captured: ReferenceSheet[] | null,
  parentReview?: z.output<typeof ReadReferenceFieldsResultSchema>["parentReview"]) {
  const sheets = captured ?? input.sheets;
  const compared = compareReferenceFields(sheets ?? [], input.fields, input.approved);
  const missing = (captured ?? []).filter(sheet => sheet.rows.length === 0);
  const unavailable = sheets === null && input.last;
  const lines = missing.map(sheet => `Not in ${sheet.sheet}`);
  if (unavailable) lines.push(`Reference not checked: no ${input.keyField === "eid" ? "Employee ID" : "email address"}`);
  for (const match of compared.matches) lines.push(`${match.sheet}, row ${match.row}: ${spreadsheetField(match.field).label} matches`);
  for (const mismatch of compared.mismatches) lines.push(`${mismatch.sheet}, row ${mismatch.row}: ${spreadsheetField(mismatch.field).label} differs`);
  const { review, missingKey, missingRows } = referenceReview(input, compared.mismatches, { missing, unavailable }, parentReview);
  if (parentReview !== undefined && review === null && (compared.mismatches.length > 0 || missing.length > 0)) {
    lines.push("Reference review accepted by the parent run");
  }
  return { output: { captured, ...compared, review,
    ...(missingKey === undefined ? {} : { missingKey }),
    ...(missingRows.length === 0 ? {} : { missingRows: missingRows.map(sheet => sheet.sheet) }),
  }, lines };
}

function referenceReview(
  input: z.output<typeof CompareReferenceFields.input>, mismatches: readonly ReferenceMismatch[],
  { missing, unavailable }: { missing: readonly ReferenceSheet[]; unavailable: boolean },
  parentReview?: z.output<typeof ReadReferenceFieldsResultSchema>["parentReview"],
) {
  const manual = parentReview === "manual";
  const accepted = manual ? undefined : parentReview;
  const approved = new Set(accepted?.mismatches.map(mismatch => canonicalJsonStringify(mismatch)));
  const differencesNeedReview = mismatches.some(mismatch => !approved.has(canonicalJsonStringify(mismatch)));
  const missingKey = input.reviewMissing === true && unavailable ? input.keyField : undefined;
  const missingRows = input.reviewMissing === true && !manual ? missing.filter(sheet => !accepted?.missingSources.includes(sheet.source)) : [];
  const review = differencesNeedReview || missingKey !== undefined || missingRows.length > 0 ? true as const : null;
  return { review, missingKey, missingRows };
}
