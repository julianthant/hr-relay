import { HistoricalWorkbookWriteAuthoritySchema, parseHistoricalWorkbookReference, HistoricalWorkbookReferenceProjectionSchema } from "./workbooks-historical.js";
import { deriveSchemaHash, schemaBoundValueSchema, type SchemaBoundCanonicalValue } from "../validation/schema-bound-value.js";
import { JsonValueSchema } from "../../rules/validation/canonical-json.js";
import { z } from "zod";
import { CANONICAL_FIELD_IDS } from "../fields/registry.js";
import { IsoInstantSchema, RunIdSchema, LOCAL_OPERATOR_ACTOR_ID, FingerprintSchema } from "../../rules/identity/ids.js";
import { deepFreeze } from "../../rules/validation/immutability.js";
import { IntakeCommandRequestSchema, CommandResultSchema } from "../../rules/commands/commands.js";
import { populatedSpreadsheetValue, workbookSizeIssue } from "../../rules/spreadsheets/workbook-size.js";

export const WorkbookIdSchema = z.string().min(1);
export const WorkbookRevisionSchema = z.number().int().positive();
const NameSchema = z.string().refine(value => value.trim().length > 0);
const IndexSchema = z.number().int().nonnegative();
const ColorSchema = z.strictObject({ argb: z.string().regex(/^(?:[a-f\d]{6}|[a-f\d]{8})$/iu).optional(), theme: IndexSchema.optional(), indexed: IndexSchema.optional(), tint: z.number().min(-1).max(1).optional() });
const FontSchema = z.strictObject({ name: z.string().optional(), size: z.number().finite().optional(), family: z.number().finite().optional(), scheme: z.enum(['minor', 'major', 'none']).optional(), charset: z.number().finite().optional(), color: ColorSchema.optional(), bold: z.boolean().optional(), italic: z.boolean().optional(), underline: z.union([z.boolean(), z.enum(['none', 'single', 'double', 'singleAccounting', 'doubleAccounting'])]).optional(), vertAlign: z.enum(['superscript', 'subscript']).optional(), strike: z.boolean().optional(), outline: z.boolean().optional() });
const RichTextSchema = z.array(z.strictObject({ text: z.string(), font: FontSchema.optional() }));
const StopsSchema = z.array(z.strictObject({ position: z.number().min(0).max(1), color: ColorSchema })).min(2);
const FillSchema = z.union([
  z.strictObject({ type: z.literal("pattern"), pattern: z.enum(["none", "solid", "darkVertical", "darkHorizontal", "darkGrid", "darkTrellis", "darkDown", "darkUp", "lightVertical", "lightHorizontal", "lightGrid", "lightTrellis", "lightDown", "lightUp", "darkGray", "mediumGray", "lightGray", "gray125", "gray0625"]), fgColor: ColorSchema.optional(), bgColor: ColorSchema.optional() }),
  z.strictObject({ type: z.literal("gradient"), gradient: z.literal("angle"), degree: z.number().finite(), stops: StopsSchema }),
  z.strictObject({ type: z.literal("gradient"), gradient: z.literal("path"), center: z.strictObject({ left: z.number().min(0).max(1), top: z.number().min(0).max(1) }), stops: StopsSchema }),
]);
export const CustomRosterFieldIdSchema = z.string().regex(/^roster\.[a-zA-Z][a-zA-Z\d]*$/u);
const FieldSchema = z.string().refine(value => CANONICAL_FIELD_IDS.some(id => id === value) || CustomRosterFieldIdSchema.safeParse(value).success);
const BindingSchema = z.strictObject({ id: WorkbookIdSchema, sourceColumn: IndexSchema.nullable(), sourceHeader: z.string(), fieldId: FieldSchema.nullable(), basis: z.enum(["header", "values", "manual", "unmapped"]) });
const PrimitiveCellSchema = z.union([z.string(), z.number().finite(), z.boolean(), z.null()]);
const DateCellWireSchema = z.strictObject({ type: z.literal("date"), value: IsoInstantSchema });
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
      for (const row of sheet.rows) for (const cell of row.cells) if (populatedSpreadsheetValue(Reflect.get(cell, 'value'))) populatedCells++;
      if (!unique(sheet.rows.map(row => row.id)) || sheet.rows.some(row => row.cells.length !== sheet.width)
        || !unique(sheet.hidden) || sheet.hidden.some(column => column >= sheet.width)
        || (sheet.headerRow !== undefined && sheet.headerRow > sheet.rows.length)) ctx.addIssue({ code: "custom", message: "invalid sheet dimensions or identity" });
      if (sheet.columnBindings !== undefined && (sheet.columnBindings.length !== sheet.width
        || !unique(sheet.columnBindings.map(binding => binding.id))
        || !unique(sheet.columnBindings.flatMap(binding => binding.fieldId === null || binding.basis === "unmapped" ? [] : [binding.fieldId])))) ctx.addIssue({ code: "custom", message: "invalid column bindings" });
    }
    const sizeIssue = workbookSizeIssue(populatedCells, cells);
    if (sizeIssue) ctx.addIssue({ code: "custom", message: sizeIssue });
  });
}
export const EditableWorkbookSchema = workbookSchema(z.union([PrimitiveCellSchema, z.date()]));
export const EditableWorkbookWireSchema = workbookSchema(z.union([PrimitiveCellSchema, DateCellWireSchema]));
export type EditableWorkbook = z.infer<typeof EditableWorkbookSchema>;
export type EditableWorkbookWire = z.infer<typeof EditableWorkbookWireSchema>;
export const SavedWorkbookSchema = z.strictObject({ libraryId: WorkbookIdSchema, version: z.number().int().positive(), createdAt: IsoInstantSchema, savedAt: IsoInstantSchema, workbook: EditableWorkbookSchema }).refine(record => record.workbook.libraryId === record.libraryId && Date.parse(record.savedAt) >= Date.parse(record.createdAt));
export type SavedWorkbook = z.infer<typeof SavedWorkbookSchema>;
export const SavedWorkbookWireSchema = z.strictObject({ libraryId: WorkbookIdSchema, version: z.number().int().positive(), createdAt: IsoInstantSchema, savedAt: IsoInstantSchema, workbook: EditableWorkbookWireSchema }).refine(record => record.workbook.libraryId === record.libraryId && Date.parse(record.savedAt) >= Date.parse(record.createdAt));
export type SavedWorkbookWire = z.infer<typeof SavedWorkbookWireSchema>;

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
    const bindings = sheet.columnBindings;
    if (bindings !== undefined && (bindings.length !== sheet.columns.length
      || new Set(bindings.map(binding => binding.id)).size !== bindings.length
      || new Set(bindings.flatMap(binding => binding.fieldId === null || binding.basis === 'unmapped' ? [] : [binding.fieldId])).size
        !== bindings.filter(binding => binding.fieldId !== null && binding.basis !== 'unmapped').length))
      ctx.addIssue({ code: 'custom', message: 'invalid column bindings' });
  })).min(1),
}).refine(record => Date.parse(record.savedAt) >= Date.parse(record.createdAt)
  && new Set(record.sheets.map(sheet => sheet.name.toLowerCase())).size === record.sheets.length);
export type WorkbookSummary = z.infer<typeof WorkbookSummarySchema>;
export const WorkbookListWireSchema = z.array(WorkbookSummarySchema);
export const WorkbookHistoryWireSchema = z.array(SavedWorkbookWireSchema);
export const WorkbookCreateRequestSchema = z.strictObject({ workbook: EditableWorkbookWireSchema });
export const WorkbookImportRequestSchema = z.strictObject({ workbook: EditableWorkbookWireSchema });
export const WorkbookImportResultSchema = z.strictObject({ workbook: SavedWorkbookWireSchema });
export const WorkbookSaveRequestSchema = z.strictObject({ expectedVersion: z.number().int().positive(), workbook: EditableWorkbookWireSchema });
export const WorkbookCopyMappingRequestSchema = z.strictObject({ expectedVersion: z.number().int().positive(), worksheetId: WorkbookIdSchema });
export const IntakeCommandResultWireSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("unavailable") }),
  z.strictObject({ state: z.literal("recorded"), request: IntakeCommandRequestSchema, result: CommandResultSchema }).superRefine((record, context) => {
    if (record.request.commandId !== record.result.commandId || record.request.requestedBy !== LOCAL_OPERATOR_ACTOR_ID
      || record.result.state === "pending"
      || ((record.result.state === "applied" || record.result.state === "already-applied") && (record.result.affectedTargets.filter(target => target.family === "intake").length !== 1 || record.result.affectedTargets.some(target => target.family === "intake" && target.intakeSessionId !== record.request.target.intakeSessionId)))) context.addIssue({ code: "custom", message: "intake command result identity mismatch" });
  }),
]);
export type IntakeCommandResultWire = z.infer<typeof IntakeCommandResultWireSchema>;

const WorkbookReferenceTypeSchema = z.strictObject({
  id: WorkbookIdSchema, name: NameSchema, keyFieldId: FieldSchema.nullable(),
  fields: z.array(FieldSchema), defaultWorkbookId: WorkbookIdSchema.nullable(),
}).superRefine((type, ctx) => {
  if ((type.keyFieldId !== null && !type.fields.includes(type.keyFieldId)) || new Set(type.fields).size !== type.fields.length)
    ctx.addIssue({ code: 'custom', message: 'invalid workbook type fields' });
});
export const WorkbookTypeSchema = WorkbookReferenceTypeSchema.safeExtend({
  fieldLabels: z.record(FieldSchema, NameSchema).optional(), requiredFields: z.array(FieldSchema).optional(),
}).superRefine((type, ctx) => {
  const labels = type.fields.map(field => (type.fieldLabels?.[field] ?? field).trim().toLowerCase());
  if (Object.keys(type.fieldLabels ?? {}).some(field => !type.fields.includes(field)) || new Set(labels).size !== labels.length
    || new Set(type.requiredFields).size !== (type.requiredFields?.length ?? 0)
    || type.requiredFields?.some(field => !type.fields.includes(field))) ctx.addIssue({ code: 'custom', message: 'invalid workbook type column names or required fields' });
});
export const WorkbookLinkSchema = z.strictObject({ url: z.url().refine(value => {
  const url = new URL(value);
  return url.protocol === 'https:' && !url.username && !url.password && !url.hash
    && (url.hostname.endsWith('.sharepoint.com') || url.hostname === 'sharepoint.com');
}), verifiedAt: IsoInstantSchema });
export const WorkbookMetadataSchema = z.strictObject({ typeId: WorkbookIdSchema, sharePoint: WorkbookLinkSchema.nullable() });
const WorkbookCellValueWireSchema = z.union([PrimitiveCellSchema, DateCellWireSchema]);
export const WorkbookCellValuesSchema = z.record(FieldSchema, WorkbookCellValueWireSchema);
const CapturedWorkbookFieldsSchema = z.array(FieldSchema).min(1)
  .refine(fields => new Set(fields).size === fields.length, { message: 'captured workbook fields must be unique' });
export const WorkbookReferenceWriteAuthoritySchema = z.strictObject({
  contentRevision: WorkbookRevisionSchema, sheetId: WorkbookIdSchema, keyFieldId: FieldSchema,
  requiredFields: CapturedWorkbookFieldsSchema, writableFields: CapturedWorkbookFieldsSchema,
}).superRefine((authority, context) => {
  if (!authority.requiredFields.includes(authority.keyFieldId)
    || authority.writableFields.some(field => !authority.requiredFields.includes(field))) {
    context.addIssue({ code: 'custom', message: 'captured workbook authority must include its key and every writable field in requiredFields' });
  }
});
export const CapturedWorkbookWriteSourceSchema = z.strictObject({
  kind: z.literal('run-reference'), runId: RunIdSchema, referenceDigest: FingerprintSchema, authority: WorkbookReferenceWriteAuthoritySchema,
});
export const WorkbookWriteSourceSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('operator') }),
  z.strictObject({ kind: z.literal('run'), runId: z.string().min(1), referenceDigest: FingerprintSchema.optional() }),
  z.strictObject({ kind: z.literal('sync'), syncId: z.string().min(1) }),
  CapturedWorkbookWriteSourceSchema.extend({
    authority: z.union([WorkbookReferenceWriteAuthoritySchema, HistoricalWorkbookWriteAuthoritySchema]),
  }),
]);
export const WorkbookOperationSchema = z.strictObject({
  operationId: WorkbookIdSchema, source: WorkbookWriteSourceSchema, at: IsoInstantSchema,
  change: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('save'), expectedVersion: z.number().int().positive(), workbook: EditableWorkbookWireSchema }),
    z.strictObject({ kind: z.literal('patch'), key: z.string().min(1), values: WorkbookCellValuesSchema,
      expectedVersion: WorkbookRevisionSchema.optional(),
      resolves: z.strictObject({ operationId: WorkbookIdSchema, receiptDigest: z.string().regex(/^[a-f\d]{64}$/u) }).optional(),
      selection: z.strictObject({ sheetId: WorkbookIdSchema, rowId: WorkbookIdSchema, expectedVersion: z.number().int().positive() }).optional() }),
    z.strictObject({ kind: z.literal('add'), sheetId: WorkbookIdSchema, rowId: WorkbookIdSchema, key: z.string().min(1), values: z.record(FieldSchema, WorkbookCellValueWireSchema) }),
    z.strictObject({ kind: z.literal('sync'), expectedVersion: z.number().int().positive(), workbook: EditableWorkbookWireSchema }),
    z.strictObject({ kind: z.literal('version'), expectedVersion: z.number().int().positive(), name: NameSchema }),
    z.strictObject({ kind: z.literal('metadata'), expectedVersion: z.number().int().positive(), metadata: WorkbookMetadataSchema }),
  ]),
}).superRefine((op, ctx) => {
  if (op.source.kind === 'run-reference') {
    const change = op.change, authority = op.source.authority;
    if (change.kind !== 'patch' || change.expectedVersion === undefined || change.selection === undefined
      || change.selection.expectedVersion !== change.expectedVersion || change.selection.sheetId !== authority.sheetId
      || Object.keys(change.values).length === 0 || Object.keys(change.values).some(field => !authority.writableFields.includes(field))) {
      ctx.addIssue({ code: 'custom', message: 'captured workbook writes require an exact worksheet selection, version and writable fields' });
    }
    return;
  }
  if ((['save', 'version', 'metadata'].includes(op.change.kind) && op.source.kind !== 'operator')
    || (op.change.kind === 'sync' && op.source.kind !== 'sync')
    || (['patch', 'add'].includes(op.change.kind) && op.source.kind !== 'run'))
    ctx.addIssue({ code: 'custom', message: 'workbook operation source mismatch' });
});
export const WorkbookCellChangeSchema = z.strictObject({ sheetId: WorkbookIdSchema, rowId: WorkbookIdSchema,
  fieldId: z.string(), key: z.string().optional(), oldValue: WorkbookCellValueWireSchema, newValue: WorkbookCellValueWireSchema });
export const WorkbookOperationReceiptSchema = z.strictObject({
  operationId: WorkbookIdSchema, sequence: z.number().int().positive(), libraryId: WorkbookIdSchema,
  key: z.string().optional(), state: z.enum(['applied', 'resolve-required', 'refused']), version: z.number().int().positive(),
  reason: z.enum(['missing-key', 'duplicate-key', 'operator-edited', 'stale-selection', 'version-conflict', 'invalid', 'sync-ambiguous', 'metadata-unsupported']).optional(),
  candidates: z.array(z.strictObject({ sheetId: WorkbookIdSchema, rowId: WorkbookIdSchema })),
  changes: z.array(WorkbookCellChangeSchema), source: WorkbookWriteSourceSchema, at: IsoInstantSchema,
}).superRefine((receipt, ctx) => {
  if ((receipt.state === 'applied') !== (receipt.reason === undefined) || (receipt.state !== 'applied' && receipt.changes.length !== 0))
    ctx.addIssue({ code: 'custom', message: 'invalid workbook receipt state' });
});
export const WorkbookOperatorOperationRequestSchema = WorkbookOperationSchema.shape.change;
export const WorkbookOperationRecordSchema = z.strictObject({ libraryId: WorkbookIdSchema, operation: WorkbookOperationSchema, receipt: WorkbookOperationReceiptSchema });
export type WorkbookOperationRecord = z.infer<typeof WorkbookOperationRecordSchema>;
export const WorkbookNamedVersionSchema = z.strictObject({ name: NameSchema, provenance: z.enum(['operator', 'migration']), snapshot: SavedWorkbookWireSchema });
const WorkbookReferenceSelectionSchema = z.strictObject({ typeId: WorkbookIdSchema, libraryId: WorkbookIdSchema,
  sheetId: WorkbookIdSchema, expectedVersion: WorkbookRevisionSchema, fields: z.array(FieldSchema) });
export const WorkbookReferenceRequestSchema = WorkbookReferenceSelectionSchema.extend({
  keys: z.array(z.string().min(1)),
  selectedRow: z.strictObject({ sheetId: WorkbookIdSchema, rowId: WorkbookIdSchema }).optional(),
});
export const WorkbookAllRowsRequestSchema = WorkbookReferenceSelectionSchema.extend({ mode: z.literal("all") });
export const WorkbookReferenceLookupSchema = z.union([WorkbookReferenceRequestSchema.pick({ typeId: true, keys: true, fields: true }),
  WorkbookAllRowsRequestSchema.pick({ mode: true, typeId: true, fields: true })]);
export type WorkbookReferenceLookup = z.infer<typeof WorkbookReferenceLookupSchema>;
export const WorkbookReferenceSnapshotSchema = z.strictObject({ libraryId: WorkbookIdSchema, version: WorkbookRevisionSchema,
  worksheets: z.array(z.strictObject({ sheetId: WorkbookIdSchema, name: NameSchema })).min(1),
  type: WorkbookReferenceTypeSchema, rows: z.array(z.strictObject({ key: z.string(), state: z.enum(['matched', 'missing', 'ambiguous']),
    matches: z.array(z.strictObject({ sheetId: WorkbookIdSchema, rowId: WorkbookIdSchema, values: WorkbookCellValuesSchema })) })) });
type ReferenceSelection = z.infer<typeof WorkbookReferenceSelectionSchema>;
type ReferenceSnapshot = z.infer<typeof WorkbookReferenceSnapshotSchema>;

function referenceMembershipMatches(request: ReferenceSelection, snapshot: ReferenceSnapshot) {
  return request.typeId === snapshot.type.id && request.libraryId === snapshot.libraryId && request.expectedVersion === snapshot.version
    && snapshot.worksheets.length === 1 && snapshot.worksheets[0]?.sheetId === request.sheetId
    && new Set(request.fields).size === request.fields.length
    && snapshot.rows.every(row => row.matches.every(match => match.sheetId === request.sheetId
      && Object.keys(match.values).length === request.fields.length && request.fields.every(field => Object.hasOwn(match.values, field))));
}

export const RunWorkbookReferenceSchema = z.strictObject({ request: WorkbookReferenceRequestSchema, snapshot: WorkbookReferenceSnapshotSchema })
  .superRefine(({ request, snapshot }, ctx) => {
    const picked = request.selectedRow;
    if (!referenceMembershipMatches(request, snapshot) || new Set(request.keys).size !== request.keys.length
      || request.keys.length !== snapshot.rows.length || snapshot.rows.some((row, index) => row.key !== request.keys[index]
        || row.state !== (row.matches.length === 0 ? 'missing' : row.matches.length === 1 ? 'matched' : 'ambiguous'))
      || picked !== undefined && (picked.sheetId !== request.sheetId
        || snapshot.rows.flatMap(row => row.matches).filter(match => match.rowId === picked.rowId).length !== 1)) {
      ctx.addIssue({ code: 'custom', message: 'run workbook reference must retain its exact revision, values and membership' });
    }
  });
export const RunWorkbookAllRowsReferenceSchema = z.strictObject({ request: WorkbookAllRowsRequestSchema, snapshot: WorkbookReferenceSnapshotSchema })
  .superRefine(({ request, snapshot }, ctx) => {
    const ids = snapshot.rows.flatMap(row => row.matches.map(match => match.rowId));
    if (!referenceMembershipMatches(request, snapshot) || new Set(ids).size !== ids.length
      || snapshot.rows.some(row => row.state !== 'matched' || row.matches.length !== 1)) {
      ctx.addIssue({ code: 'custom', message: 'full workbook reference must retain its exact revision, values and row identities' });
    }
  });

const keyedReferenceHash = deriveSchemaHash(RunWorkbookReferenceSchema, "output");
const allRowsReferenceHash = deriveSchemaHash(RunWorkbookAllRowsReferenceSchema, "output");
const boundKeyedReference = schemaBoundValueSchema(RunWorkbookReferenceSchema, keyedReferenceHash);
const boundAllRowsReference = schemaBoundValueSchema(RunWorkbookAllRowsReferenceSchema, allRowsReferenceHash);

export function parseCurrentRunWorkbookReference(bound: SchemaBoundCanonicalValue) {
  if (bound.schemaHash === keyedReferenceHash) return boundKeyedReference.parse(bound).value;
  if (bound.schemaHash === allRowsReferenceHash) return boundAllRowsReference.parse(bound).value;
  return undefined;
}

export function parseRunWorkbookReference(bound: SchemaBoundCanonicalValue) {
  return parseCurrentRunWorkbookReference(bound) ?? HistoricalWorkbookReferenceProjectionSchema.parse(parseHistoricalWorkbookReference(bound));
}

export function runWorkbookReferenceTypeIds(references: readonly SchemaBoundCanonicalValue[] | undefined): readonly string[] {
  return [...new Set((references ?? []).map(bound => parseRunWorkbookReference(bound).request.typeId))];
}

export function bindRunWorkbookReference(request: unknown, snapshot: unknown) {
  const value = { request, snapshot };
  const parsed = WorkbookAllRowsRequestSchema.safeParse(request);
  return parsed.success
    ? { schemaHash: allRowsReferenceHash, value: JsonValueSchema.parse(RunWorkbookAllRowsReferenceSchema.parse(value)) }
    : { schemaHash: keyedReferenceHash, value: JsonValueSchema.parse(RunWorkbookReferenceSchema.parse(value)) };
}
export type WorkbookType = z.infer<typeof WorkbookTypeSchema>;
export type WorkbookMetadata = z.infer<typeof WorkbookMetadataSchema>;
export type WorkbookOperation = z.infer<typeof WorkbookOperationSchema>;
export type WorkbookOperationReceipt = z.infer<typeof WorkbookOperationReceiptSchema>;

export type RunWorkbookReference = z.infer<typeof RunWorkbookReferenceSchema | typeof RunWorkbookAllRowsReferenceSchema | typeof HistoricalWorkbookReferenceProjectionSchema>;
