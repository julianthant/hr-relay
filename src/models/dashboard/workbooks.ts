import {
  HistoricalWorkbookWriteAuthoritySchema, parseHistoricalWorkbookReference,
  HistoricalWorkbookReferenceProjectionSchema,
} from "./workbooks-historical.js";
import { deriveSchemaHash, schemaBoundValueSchema, type SchemaBoundCanonicalValue } from "../validation/schema-bound-value.js";
import { JsonValueSchema } from "../../rules/validation/canonical-json.js";
import { z } from "zod";
import { IsoInstantSchema, RunIdSchema, FingerprintSchema } from "../../rules/identity/ids.js";
import { WorkbookReceiptStateSchema, WorkbookIdSchema, WorkbookRevisionSchema, NameSchema, WorkbookReferenceRowStateSchema } from "./workbook-vocabulary.js";
import { FieldSchema, WorkbookCellValueWireSchema, EditableWorkbookWireSchema } from "./editable-workbook.js";

export {
  EditableWorkbookSchema, EditableWorkbookWireSchema, type EditableWorkbook, type EditableWorkbookWire,
  SavedWorkbookSchema, type SavedWorkbook, SavedWorkbookWireSchema,
  encodeWorkbookCellValue, encodeEditableWorkbook, decodeEditableWorkbook, encodeSavedWorkbook,
  decodeSavedWorkbook, WorkbookSummarySchema, type WorkbookSummary, WorkbookListWireSchema,
  WorkbookCreateRequestSchema, WorkbookImportRequestSchema, WorkbookImportResultSchema, WorkbookSaveRequestSchema,
  WorkbookCopyMappingRequestSchema, IntakeCommandResultWireSchema, type IntakeCommandResultWire,
} from "./editable-workbook.js";

export {
  CustomRosterFieldIdSchema, WorkbookReceiptStateSchema, WorkbookIdSchema, WorkbookRevisionSchema,
  WorkbookMappedBasisSchema,
} from "./workbook-vocabulary.js";
export const WorkbookSaveStateSchema = z.strictObject({
  libraryId: WorkbookIdSchema, version: WorkbookRevisionSchema, createdAt: IsoInstantSchema, hasQueuedOperation: z.boolean(),
});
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
const WorkbookContentChanges = [
  z.strictObject({ kind: z.literal('save'), expectedVersion: z.number().int().positive(), workbook: EditableWorkbookWireSchema }),
  z.strictObject({ kind: z.literal('patch'), key: z.string().min(1), values: WorkbookCellValuesSchema,
    expectedVersion: WorkbookRevisionSchema.optional(),
    resolves: z.strictObject({ operationId: WorkbookIdSchema, receiptDigest: z.string().regex(/^[a-f\d]{64}$/u) }).optional(),
    selection: z.strictObject({ sheetId: WorkbookIdSchema, rowId: WorkbookIdSchema, expectedVersion: z.number().int().positive() }).optional() }),
  z.strictObject({ kind: z.literal('add'), sheetId: WorkbookIdSchema, rowId: WorkbookIdSchema, key: z.string().min(1), values: z.record(FieldSchema, WorkbookCellValueWireSchema) }),
  z.strictObject({ kind: z.literal('sync'), expectedVersion: z.number().int().positive(), workbook: EditableWorkbookWireSchema }),
] as const;
const WorkbookMetadataChange = z.strictObject({ kind: z.literal('metadata'), expectedVersion: z.number().int().positive(), metadata: WorkbookMetadataSchema });
export const WorkbookOperationSchema = z.strictObject({
  operationId: WorkbookIdSchema, source: WorkbookWriteSourceSchema, at: IsoInstantSchema,
  change: z.discriminatedUnion('kind', [...WorkbookContentChanges,
    z.strictObject({ kind: z.literal('version'), expectedVersion: z.number().int().positive(), name: NameSchema }), WorkbookMetadataChange]),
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
  key: z.string().optional(), state: WorkbookReceiptStateSchema, version: z.number().int().positive(),
  reason: z.enum(['missing-key', 'duplicate-key', 'operator-edited', 'stale-selection', 'version-conflict', 'invalid', 'sync-ambiguous', 'metadata-unsupported']).optional(),
  candidates: z.array(z.strictObject({ sheetId: WorkbookIdSchema, rowId: WorkbookIdSchema })),
  changes: z.array(WorkbookCellChangeSchema), source: WorkbookWriteSourceSchema, at: IsoInstantSchema,
}).superRefine((receipt, ctx) => {
  if ((receipt.state === 'applied') !== (receipt.reason === undefined) || (receipt.state !== 'applied' && receipt.changes.length !== 0))
    ctx.addIssue({ code: 'custom', message: 'invalid workbook receipt state' });
});
export const WorkbookOperatorOperationRequestSchema = z.discriminatedUnion('kind', [...WorkbookContentChanges, WorkbookMetadataChange]);
export const WorkbookOperationRecordSchema = z.strictObject({ libraryId: WorkbookIdSchema, operation: WorkbookOperationSchema, receipt: WorkbookOperationReceiptSchema });
export type WorkbookOperationRecord = z.infer<typeof WorkbookOperationRecordSchema>;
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
  type: WorkbookReferenceTypeSchema, rows: z.array(z.strictObject({ key: z.string(), state: WorkbookReferenceRowStateSchema,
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
