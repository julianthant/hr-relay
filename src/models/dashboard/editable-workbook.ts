import { z } from "zod";
import { CANONICAL_FIELD_IDS } from "../fields/registry.js";
import { IsoInstantSchema, LOCAL_OPERATOR_ACTOR_ID } from "../../rules/identity/ids.js";
import { deepFreeze } from "../../rules/validation/immutability.js";
import { IntakeCommandRequestSchema, CommandResultSchema } from "../../rules/commands/commands.js";
import { populatedSpreadsheetValue, workbookSizeIssue } from "../../rules/spreadsheets/workbook-size.js";
import {
  WorkbookIdSchema, WorkbookRevisionSchema, NameSchema, IndexSchema, WorkbookMappedBasisSchema,
  CustomRosterFieldIdSchema,
} from "./workbook-vocabulary.js";

const ColorSchema = z.strictObject({ argb: z.string().regex(/^(?:[a-f\d]{6}|[a-f\d]{8})$/iu).optional(), theme: IndexSchema.optional(), indexed: IndexSchema.optional(), tint: z.number().min(-1).max(1).optional() });
const FontSchema = z.strictObject({ name: z.string().optional(), size: z.number().finite().optional(), family: z.number().finite().optional(), scheme: z.enum(['minor', 'major', 'none']).optional(), charset: z.number().finite().optional(), color: ColorSchema.optional(), bold: z.boolean().optional(), italic: z.boolean().optional(), underline: z.union([z.boolean(), z.enum(['none', 'single', 'double', 'singleAccounting', 'doubleAccounting'])]).optional(), vertAlign: z.enum(['superscript', 'subscript']).optional(), strike: z.boolean().optional(), outline: z.boolean().optional() });
const RichTextSchema = z.array(z.strictObject({ text: z.string(), font: FontSchema.optional() }));
const StopsSchema = z.array(z.strictObject({ position: z.number().min(0).max(1), color: ColorSchema })).min(2);
const FillSchema = z.union([
  z.strictObject({ type: z.literal("pattern"), pattern: z.enum(["none", "solid", "darkVertical", "darkHorizontal", "darkGrid", "darkTrellis", "darkDown", "darkUp", "lightVertical", "lightHorizontal", "lightGrid", "lightTrellis", "lightDown", "lightUp", "darkGray", "mediumGray", "lightGray", "gray125", "gray0625"]), fgColor: ColorSchema.optional(), bgColor: ColorSchema.optional() }),
  z.strictObject({ type: z.literal("gradient"), gradient: z.literal("angle"), degree: z.number().finite(), stops: StopsSchema }),
  z.strictObject({ type: z.literal("gradient"), gradient: z.literal("path"), center: z.strictObject({ left: z.number().min(0).max(1), top: z.number().min(0).max(1) }), stops: StopsSchema }),
]);
export const FieldSchema = z.string().refine(value => CANONICAL_FIELD_IDS.some(id => id === value) || CustomRosterFieldIdSchema.safeParse(value).success);
const BindingSchema = z.strictObject({ id: WorkbookIdSchema, sourceColumn: IndexSchema.nullable(), sourceHeader: z.string(), fieldId: FieldSchema.nullable(), basis: WorkbookMappedBasisSchema });
const PrimitiveCellSchema = z.union([z.string(), z.number().finite(), z.boolean(), z.null()]);
const DateCellWireSchema = z.strictObject({ type: z.literal("date"), value: IsoInstantSchema });
export const WorkbookCellValueWireSchema = z.union([PrimitiveCellSchema, DateCellWireSchema]);
function populatedCount(rows: readonly { cells: readonly object[] }[]) {
  let count = 0;
  for (const row of rows) for (const cell of row.cells) {
    if (populatedSpreadsheetValue(Reflect.get(cell, "value"))) count++;
  }
  return count;
}

function workbookSchema<Value extends z.ZodType>(value: Value) {
  const CellSchema = z.strictObject({ value, fill: FillSchema.optional(), background: z.string().optional(), numFmt: z.string().optional(), richText: RichTextSchema.optional(), hyperlink: z.string().optional(), tooltip: z.string().optional() }).superRefine((cell, ctx) => {
    const original = Reflect.get(cell, 'value');
    if ((cell.richText !== undefined && (cell.richText.map(run => run.text).join('') !== original || cell.hyperlink !== undefined))
      || (cell.hyperlink !== undefined && typeof original !== 'string')
      || (cell.tooltip !== undefined && cell.hyperlink === undefined)) ctx.addIssue({ code: 'custom', message: 'invalid original cell metadata' });
  });
  const SheetSchema = z.strictObject({ id: WorkbookIdSchema, name: NameSchema, rows: z.array(z.strictObject({ id: WorkbookIdSchema, sourceRow: z.number().int().positive().optional(), cells: z.array(CellSchema) })).min(1), width: z.number().int().positive(), hidden: z.array(IndexSchema), headerRow: z.number().int().positive().optional(), sourceHeaderRow: z.number().int().positive().optional(), columnBindings: z.array(BindingSchema).optional() });
  const ThemesSchema = z.union([z.array(z.string()), z.record(z.string().regex(/^[a-zA-Z0-9]+$/u), z.string())]);
  function unique(values: readonly (string | number)[]): boolean { return new Set(values).size === values.length; }
  return z.strictObject({ name: NameSchema, libraryId: WorkbookIdSchema.optional(), sheets: z.array(SheetSchema).min(1), themes: ThemesSchema, hasFormulas: z.boolean(), unsupportedMetadata: z.boolean().optional() }).superRefine((workbook, ctx) => {
    let cells = 0, populatedCells = 0;
    if (!unique(workbook.sheets.map(sheet => sheet.id)) || !unique(workbook.sheets.map(sheet => sheet.name.toLowerCase()))) ctx.addIssue({ code: "custom", message: "duplicate sheets" });
    for (const sheet of workbook.sheets) {
      cells += sheet.rows.length * sheet.width;
      populatedCells += populatedCount(sheet.rows);
      if (!unique(sheet.rows.map(row => row.id)) || sheet.rows.some(row => row.cells.length !== sheet.width)
        || !unique(sheet.hidden) || sheet.hidden.some(column => column >= sheet.width)
        || (sheet.headerRow !== undefined && sheet.headerRow > sheet.rows.length)) ctx.addIssue({ code: "custom", message: "invalid sheet dimensions or identity" });
      validateBindings(sheet.columnBindings, sheet.width, ctx);
    }
    const sizeIssue = workbookSizeIssue(populatedCells, cells);
    if (sizeIssue) ctx.addIssue({ code: "custom", message: sizeIssue });
  });
}

function validateBindings(bindings: z.infer<typeof BindingSchema>[] | undefined, width: number, ctx: z.RefinementCtx) {
  if (bindings === undefined) return;
  const mapped = bindings.flatMap(binding => binding.fieldId === null || binding.basis === "unmapped" ? [] : [binding.fieldId]);
  if (bindings.length !== width || new Set(bindings.map(binding => binding.id)).size !== bindings.length
    || new Set(mapped).size !== mapped.length) ctx.addIssue({ code: "custom", message: "invalid column bindings" });
}
export const EditableWorkbookSchema = workbookSchema(z.union([PrimitiveCellSchema, z.date()]));
export const EditableWorkbookWireSchema = workbookSchema(z.union([PrimitiveCellSchema, DateCellWireSchema]));
export type EditableWorkbook = z.infer<typeof EditableWorkbookSchema>;
export type EditableWorkbookWire = z.infer<typeof EditableWorkbookWireSchema>;
export const SavedWorkbookSchema = z.strictObject({ libraryId: WorkbookIdSchema, version: z.number().int().positive(), createdAt: IsoInstantSchema, savedAt: IsoInstantSchema, workbook: EditableWorkbookSchema }).refine(record => record.workbook.libraryId === record.libraryId && Date.parse(record.savedAt) >= Date.parse(record.createdAt));
export type SavedWorkbook = z.infer<typeof SavedWorkbookSchema>;
export const SavedWorkbookWireSchema = z.strictObject({ libraryId: WorkbookIdSchema, version: z.number().int().positive(), createdAt: IsoInstantSchema, savedAt: IsoInstantSchema, workbook: EditableWorkbookWireSchema }).refine(record => record.workbook.libraryId === record.libraryId && Date.parse(record.savedAt) >= Date.parse(record.createdAt));
type SavedWorkbookWire = z.infer<typeof SavedWorkbookWireSchema>;
export function encodeWorkbookCellValue(value: EditableWorkbook["sheets"][number]["rows"][number]["cells"][number]["value"]): z.infer<typeof WorkbookCellValueWireSchema> {
  return value instanceof Date ? { type: "date", value: IsoInstantSchema.parse(value.toISOString()) } : value;
}
function workbookToWire(workbook: EditableWorkbook) {
  return { ...workbook, sheets: workbook.sheets.map(sheet => ({
    ...sheet, rows: sheet.rows.map(row => ({
      ...row, cells: row.cells.map(cell => ({
        ...cell, value: encodeWorkbookCellValue(cell.value),
      })),
    })),
  })) };
}
function workbookFromWire(workbook: EditableWorkbookWire) {
  return { ...workbook, sheets: workbook.sheets.map(sheet => ({
    ...sheet, rows: sheet.rows.map(row => ({
      ...row, cells: row.cells.map(cell => ({
        ...cell, value: typeof cell.value === "object" && cell.value !== null ? new Date(cell.value.value) : cell.value,
      })),
    })),
  })) };
}
export function encodeEditableWorkbook(value: unknown): EditableWorkbookWire {
  return EditableWorkbookWireSchema.parse(workbookToWire(EditableWorkbookSchema.parse(value)));
}
export function decodeEditableWorkbook(value: unknown): EditableWorkbook {
  return deepFreeze(EditableWorkbookSchema.parse(workbookFromWire(EditableWorkbookWireSchema.parse(value))));
}
export function encodeSavedWorkbook(value: unknown): SavedWorkbookWire {
  const record = SavedWorkbookSchema.parse(value);
  return SavedWorkbookWireSchema.parse({ ...record, workbook: workbookToWire(record.workbook) });
}
export function decodeSavedWorkbook(value: unknown): SavedWorkbook {
  const record = SavedWorkbookWireSchema.parse(value);
  return deepFreeze(SavedWorkbookSchema.parse({ ...record, workbook: workbookFromWire(record.workbook) }));
}
export const WorkbookSummarySchema = z.strictObject({
  libraryId: WorkbookIdSchema, name: NameSchema, typeId: WorkbookIdSchema, version: WorkbookRevisionSchema,
  createdAt: IsoInstantSchema, savedAt: IsoInstantSchema, rowCount: IndexSchema,
  sheets: z.array(z.strictObject({ name: NameSchema, headerRow: z.number().int().positive(),
    columns: z.array(z.string()).min(1), columnBindings: z.array(BindingSchema).optional(),
  }).superRefine((sheet, ctx) => {
    validateBindings(sheet.columnBindings, sheet.columns.length, ctx);
})).min(1),
}).refine(record => Date.parse(record.savedAt) >= Date.parse(record.createdAt)
  && new Set(record.sheets.map(sheet => sheet.name.toLowerCase())).size === record.sheets.length);
export type WorkbookSummary = z.infer<typeof WorkbookSummarySchema>;
export const WorkbookListWireSchema = z.array(WorkbookSummarySchema);
export const WorkbookCreateRequestSchema = z.strictObject({ workbook: EditableWorkbookWireSchema });
export const WorkbookImportRequestSchema = z.strictObject({ workbook: EditableWorkbookWireSchema });
export const WorkbookImportResultSchema = z.strictObject({ workbook: SavedWorkbookWireSchema });
export const WorkbookSaveRequestSchema = z.strictObject({ expectedVersion: z.number().int().positive(), workbook: EditableWorkbookWireSchema });
export const WorkbookCopyMappingRequestSchema = z.strictObject({ expectedVersion: z.number().int().positive(), worksheetId: WorkbookIdSchema });
const RecordedIntakeResultSchema = z.strictObject({
  state: z.literal("recorded"), request: IntakeCommandRequestSchema, result: CommandResultSchema,
  appliedVersion: z.number().int().positive().nullable(), noOpVersion: z.number().int().positive().optional(),
});

function explicitIntakeComparison(request: z.infer<typeof IntakeCommandRequestSchema>): boolean {
  return request.type === "inspect-intake" && request.payload.comparisonManifestId !== undefined;
}

function intakeConflictVersionHolds(request: z.infer<typeof IntakeCommandRequestSchema>, currentVersion: number): boolean {
  return currentVersion > 0 && currentVersion !== request.target.expectedVersion
    && (request.type === "enqueue-intake-manifest" || explicitIntakeComparison(request));
}

function intakeResultTargetsHold({ request, result }: z.infer<typeof RecordedIntakeResultSchema>): boolean {
  if (result.state !== "applied" && result.state !== "already-applied") return true;
  const { affectedTargets } = result;
  const hasRequestedIntake = affectedTargets.some(target =>
    target.family === "intake" && target.intakeSessionId === request.target.intakeSessionId);
  if (!hasRequestedIntake) return false;
  if (request.type !== "enqueue-intake-manifest") return affectedTargets.length === 1;
  const runIds = new Set(affectedTargets.flatMap(target => target.family === "run" ? [target.runId] : []));
  return runIds.size > 0 && affectedTargets.length === runIds.size + 1;
}

function refusalVersionHolds({ request, result, appliedVersion, noOpVersion }: z.infer<typeof RecordedIntakeResultSchema>): boolean {
  return appliedVersion === null && noOpVersion === undefined
    && (result.state !== "conflict" || intakeConflictVersionHolds(request, result.currentVersion));
}

function intakeResultVersionHolds(record: z.infer<typeof RecordedIntakeResultSchema>): boolean {
  const { request, result, appliedVersion, noOpVersion } = record;
  if (result.state !== "applied" && result.state !== "already-applied") return refusalVersionHolds(record);
  const comparison = explicitIntakeComparison(request);
  if (request.type === "enqueue-intake-manifest" || comparison && appliedVersion !== null) {
    return noOpVersion === undefined && appliedVersion === request.target.expectedVersion + 1;
  }
  if (request.type === "validate-intake") return noOpVersion === undefined && appliedVersion !== null;
  return noOpVersion === undefined || appliedVersion === null && result.affectedTargets.length === 1
    && (!comparison || noOpVersion === request.target.expectedVersion);
}
export const IntakeCommandResultWireSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("unavailable") }),
  RecordedIntakeResultSchema.superRefine((record, context) => {
    if (!intakeResultVersionHolds(record)) {
      context.addIssue({ code: "custom", path: ["appliedVersion"], message: "intake command result version mismatch" });
    }
    if (record.request.commandId !== record.result.commandId || record.request.requestedBy !== LOCAL_OPERATOR_ACTOR_ID
      || record.result.state === "pending" || !intakeResultTargetsHold(record)) {
      context.addIssue({ code: "custom", message: "intake command result identity mismatch" });
    }
  }),
]);
export type IntakeCommandResultWire = z.infer<typeof IntakeCommandResultWireSchema>;
