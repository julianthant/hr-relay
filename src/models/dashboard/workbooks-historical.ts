import { sha256Hex } from "../../rules/validation/sha256.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { schemaBoundValueSchema, type SchemaBoundCanonicalValue } from "../validation/schema-bound-value.js";
import { z } from "zod";
import { FingerprintSchema, IsoInstantSchema, RunIdSchema } from "../../rules/identity/ids.js";

export const HISTORICAL_WORKBOOK_SCHEMA_HASHES = Object.freeze({
  keyed: FingerprintSchema.parse("bb13aafcb41e28b291bd51f4b9a803f6fabcbd71a6b92cf2a036a3d0c1cc6bac"),
  all: FingerprintSchema.parse("a6278c40db9223757b28b00d0e975a3bf6f58e2d4444b527a4d2b04e5680d419"),
  namedKeyed: FingerprintSchema.parse("64e6bab94d4bcf27c4e5c5328eff093840ede504eac806de297b253b51f37b7f"),
  namedAll: FingerprintSchema.parse("b454cb6d56b75b93c4ae28ff93560b7af4a87b018769f3a3721e39d367fea409"),
  selectedRow: FingerprintSchema.parse("037d180c6cd7962144b5ba0a48991ee6bf00318c6e3b38df0ffe4b54a1e8ea6c"),
  readOutput: FingerprintSchema.parse("b195af91442a51c481d5c5eee9f698d0d63e4f3ab518b081ee86779dce296111"),
  writeSource: FingerprintSchema.parse("591f112e5a0cb8cbecd82d8496d389ba67dc9625ceb385ad7c37299e823f9dcc"),
});
const WorkbookIdSchema = z.string().min(1);
const WorkbookRevisionSchema = z.number().int().positive();
const NameSchema = z.string().refine(value => value.trim().length > 0);
const fieldIds = new Set([
  "eid", "ppsEid", "pid", "ssn", "dob", "fullName",
  "firstName", "lastName", "middleName", "middleInitial", "livedName", "suffix",
  "email", "workEmail", "personalEmail", "cellPhone", "homePhone", "workPhone",
  "address1", "address2", "city", "state", "postalCode", "country",
  "relationship", "deptId", "department", "departmentCode", "jobTitle", "jobCode",
  "jobDescription", "positionNumber", "appointment", "recruitmentNumber", "workLocation", "supervisor",
  "viceChancellor", "viceChancellorCode", "employeeStatus", "effectiveDate", "hireDate", "separationDate",
  "lastDayWorked", "signatureDate", "kualiDocId", "terminationType", "i9ProfileId", "transactionApprovalStatus",
  "transactionNumber",
]);
const FieldSchema = z.string().refine(value => fieldIds.has(value) || /^roster\.[a-zA-Z][a-zA-Z\d]*$/u.test(value));
const PrimitiveCellSchema = z.union([z.string(), z.number().finite(), z.boolean(), z.null()]);
const WorkbookCellValueWireSchema = z.union([PrimitiveCellSchema, z.strictObject({ type: z.literal("date"), value: IsoInstantSchema })]);
const WorkbookReferenceTypeSchema = z.strictObject({
  id: WorkbookIdSchema, name: NameSchema, keyFieldId: FieldSchema.nullable(),
  fields: z.array(FieldSchema), defaultWorkbookId: WorkbookIdSchema.nullable(),
}).superRefine((type, ctx) => {
  if ((type.keyFieldId !== null && !type.fields.includes(type.keyFieldId)) || new Set(type.fields).size !== type.fields.length)
    ctx.addIssue({ code: 'custom', message: 'invalid workbook type fields' });
});
const CapturedWorkbookFieldsSchema = z.array(FieldSchema).min(1)
  .refine(fields => new Set(fields).size === fields.length, { message: 'captured workbook fields must be unique' });
export const HistoricalWorkbookWriteAuthoritySchema = z.strictObject({
  versionId: WorkbookIdSchema, sheetId: WorkbookIdSchema, keyFieldId: FieldSchema,
  requiredFields: CapturedWorkbookFieldsSchema, writableFields: CapturedWorkbookFieldsSchema,
}).superRefine((authority, context) => {
  if (!authority.requiredFields.includes(authority.keyFieldId)
    || authority.writableFields.some(field => !authority.requiredFields.includes(field))) {
    context.addIssue({ code: 'custom', message: 'captured workbook authority must include its key and every writable field in requiredFields' });
  }
});
export const HistoricalCapturedWorkbookWriteSourceSchema = z.strictObject({
  kind: z.literal('run-reference'), runId: RunIdSchema, referenceDigest: FingerprintSchema, authority: HistoricalWorkbookWriteAuthoritySchema,
});
const WorkbookReferenceRequestSchema = z.strictObject({ typeId: WorkbookIdSchema, libraryId: WorkbookIdSchema.optional(),
  keys: z.array(z.string().min(1)), fields: z.array(FieldSchema) });
const WorkbookAllRowsRequestSchema = z.strictObject({ mode: z.literal("all"), typeId: WorkbookIdSchema,
  libraryId: WorkbookIdSchema, expectedVersion: WorkbookRevisionSchema, fields: z.array(FieldSchema) });
const WorkbookNamedReferenceRequestSchema = WorkbookReferenceRequestSchema.extend({ versionId: WorkbookIdSchema.optional() });
const WorkbookNamedAllRowsRequestSchema = WorkbookAllRowsRequestSchema.extend({ versionId: WorkbookIdSchema.optional() });
const WorkbookSelectedRowReferenceRequestBaseSchema = z.strictObject({ typeId: WorkbookIdSchema, libraryId: WorkbookIdSchema.optional(),
  versionId: WorkbookIdSchema.optional(), selectedRow: z.strictObject({ sheetId: WorkbookIdSchema, rowId: WorkbookIdSchema }).optional(),
  keys: z.array(z.string().min(1)), fields: z.array(FieldSchema) });
const WorkbookSelectedRowReferenceRequestSchema = WorkbookSelectedRowReferenceRequestBaseSchema.refine(request => request.selectedRow === undefined
  || (request.libraryId !== undefined && request.versionId !== undefined && request.keys.length >= 1),
{ message: 'selected workbook rows require an explicit library and version' });
const WorkbookReferenceSnapshotSchema = z.strictObject({ libraryId: WorkbookIdSchema, version: z.number().int().positive(),
  worksheets: z.array(z.strictObject({ sheetId: WorkbookIdSchema, name: NameSchema })).min(1),
  type: WorkbookReferenceTypeSchema, rows: z.array(z.strictObject({ key: z.string(), state: z.enum(['matched', 'missing', 'ambiguous']),
    matches: z.array(z.strictObject({ sheetId: WorkbookIdSchema, rowId: WorkbookIdSchema, values: z.record(FieldSchema, WorkbookCellValueWireSchema) })) })) });
type HistoricalKeyed = z.infer<typeof WorkbookReferenceRequestSchema>;
type HistoricalSnapshot = z.infer<typeof WorkbookReferenceSnapshotSchema>;
function historicalKeyedMatches({ request, snapshot }: { request: HistoricalKeyed; snapshot: HistoricalSnapshot }) {
  const sheets = new Set(snapshot.worksheets.map(sheet => sheet.sheetId));
  return !(request.typeId !== snapshot.type.id || request.libraryId !== undefined && request.libraryId !== snapshot.libraryId
    || new Set(request.keys).size !== request.keys.length || new Set(request.fields).size !== request.fields.length
    || sheets.size !== snapshot.worksheets.length || request.keys.length !== snapshot.rows.length
    || snapshot.rows.some((row, index) => row.key !== request.keys[index]
      || row.state !== (row.matches.length === 0 ? 'missing' : row.matches.length === 1 ? 'matched' : 'ambiguous')
      || row.matches.some(match => !sheets.has(match.sheetId)
        || Object.keys(match.values).length !== request.fields.length || request.fields.some(field => !Object.hasOwn(match.values, field)))));
}
const WorkbookSelectedReferenceSnapshotSchema = WorkbookReferenceSnapshotSchema.extend({ versionId: WorkbookIdSchema.optional(), versionName: NameSchema.optional() });
export const RunWorkbookSelectedRowReferenceSchema = z.strictObject({ request: WorkbookSelectedRowReferenceRequestSchema, snapshot: WorkbookSelectedReferenceSnapshotSchema }).superRefine((reference, ctx) => {
  const { request, snapshot } = reference, picked = request.selectedRow;
  if (!historicalKeyedMatches(reference) || request.versionId !== undefined && request.versionId !== snapshot.versionId
    || (snapshot.versionId === undefined) !== (snapshot.versionName === undefined)
    || picked !== undefined && snapshot.rows.flatMap(row => row.matches).filter(match => match.sheetId === picked.sheetId && match.rowId === picked.rowId).length !== 1)
    ctx.addIssue({ code: "custom", message: "run workbook reference must retain its exact requested values and membership" });
});
export const RunWorkbookReferenceSchema = z.strictObject({ request: WorkbookReferenceRequestSchema, snapshot: WorkbookReferenceSnapshotSchema })
  .refine(historicalKeyedMatches);
const hasExactFields = (values: Record<string, unknown>, fields: readonly string[]) =>
  Object.keys(values).length === fields.length && fields.every(field => Object.hasOwn(values, field));
export const RunWorkbookAllRowsReferenceSchema = z.strictObject({ request: WorkbookAllRowsRequestSchema, snapshot: WorkbookReferenceSnapshotSchema }).superRefine(({ request, snapshot }, ctx) => {
  const sheets = new Set(snapshot.worksheets.map(sheet => sheet.sheetId)), rows = new Set<string>();
  if (request.typeId !== snapshot.type.id || request.libraryId !== snapshot.libraryId || request.expectedVersion !== snapshot.version
    || new Set(request.fields).size !== request.fields.length || sheets.size !== snapshot.worksheets.length
    || snapshot.rows.some(row => row.state !== "matched" || row.matches.length !== 1 || row.matches.some(match => {
      const identity = JSON.stringify([match.sheetId, match.rowId]);
      if (rows.has(identity)) return true;
      rows.add(identity);
      return !sheets.has(match.sheetId) || !hasExactFields(match.values, request.fields);
    }))) ctx.addIssue({ code: "custom", message: "Full workbook reference must retain its exact version, fields and row identities" });
});
const WorkbookNamedReferenceSnapshotSchema = WorkbookReferenceSnapshotSchema.extend({ versionId: WorkbookIdSchema, versionName: NameSchema });
export const RunWorkbookNamedReferenceSchema = z.strictObject({ request: WorkbookNamedReferenceRequestSchema, snapshot: WorkbookSelectedReferenceSnapshotSchema })
  .refine(reference => historicalKeyedMatches(reference)
    && (reference.request.versionId === undefined || reference.request.versionId === reference.snapshot.versionId)
    && (reference.snapshot.versionId === undefined) === (reference.snapshot.versionName === undefined));
export const RunWorkbookNamedAllRowsReferenceSchema = z.strictObject({ request: WorkbookNamedAllRowsRequestSchema, snapshot: WorkbookNamedReferenceSnapshotSchema })
  .superRefine(({ request, snapshot }, ctx) => {
    const { versionId: requested, ...masterRequest } = request;
    const { versionId, versionName: _name, ...masterSnapshot } = snapshot;
    if (requested !== undefined && requested !== versionId || !RunWorkbookAllRowsReferenceSchema.safeParse({ request: masterRequest, snapshot: masterSnapshot }).success)
      ctx.addIssue({ code: "custom", message: "Named full workbook reference must retain its exact selected version and membership" });
  });

const referenceSchemas = [
  schemaBoundValueSchema(RunWorkbookReferenceSchema, HISTORICAL_WORKBOOK_SCHEMA_HASHES.keyed),
  schemaBoundValueSchema(RunWorkbookAllRowsReferenceSchema, HISTORICAL_WORKBOOK_SCHEMA_HASHES.all),
  schemaBoundValueSchema(RunWorkbookNamedReferenceSchema, HISTORICAL_WORKBOOK_SCHEMA_HASHES.namedKeyed),
  schemaBoundValueSchema(RunWorkbookNamedAllRowsReferenceSchema, HISTORICAL_WORKBOOK_SCHEMA_HASHES.namedAll),
  schemaBoundValueSchema(RunWorkbookSelectedRowReferenceSchema, HISTORICAL_WORKBOOK_SCHEMA_HASHES.selectedRow),
] as const;

function historicalReference(bound: SchemaBoundCanonicalValue) {
  const schema = referenceSchemas.find(candidate => candidate.shape.schemaHash.value === bound.schemaHash);
  if (schema === undefined) throw new Error("workbook-reference-schema-invalid");
  return schema.parse(bound).value;
}

export const HistoricalWorkbookReferenceProjectionSchema = z.strictObject({ snapshot: WorkbookReferenceSnapshotSchema,
  request: z.union([WorkbookAllRowsRequestSchema, WorkbookSelectedRowReferenceRequestBaseSchema.omit({ versionId: true })]) });
export function parseHistoricalWorkbookReference(bound: SchemaBoundCanonicalValue) {
  const { request, snapshot } = historicalReference(bound);
  const { versionId: _book, versionName: _name, ...content } = WorkbookSelectedReferenceSnapshotSchema.parse(snapshot);
  const { versionId: _requested, ...pick } = "mode" in request ? WorkbookNamedAllRowsRequestSchema.parse(request)
    : WorkbookSelectedRowReferenceRequestBaseSchema.parse(request);
  return { request: pick, snapshot: content };
}
export function historicalWorkbookSelection(bound: SchemaBoundCanonicalValue) {
  const { snapshot } = historicalReference(bound);
  return "versionId" in snapshot && typeof snapshot.versionId === "string" ? snapshot.versionId : undefined;
}
export const HistoricalWorkbookSnapshotRequestSchema = z.union([WorkbookReferenceRequestSchema, WorkbookAllRowsRequestSchema,
  WorkbookNamedReferenceRequestSchema, WorkbookNamedAllRowsRequestSchema, WorkbookSelectedRowReferenceRequestSchema]);
export const HistoricalWorkbookNamedSnapshotSchema = WorkbookNamedReferenceSnapshotSchema;

export function historicalWorkbookWriteMatches(bound: SchemaBoundCanonicalValue, authority: z.output<typeof HistoricalWorkbookWriteAuthoritySchema>) {
  return historicalWorkbookSelection(bound) === authority.versionId;
}

const snapshot = RunWorkbookNamedReferenceSchema.shape.snapshot;
const row = snapshot.shape.rows.element, match = row.shape.matches.element;
const referenceShape = z.strictObject({ ...RunWorkbookNamedReferenceSchema.shape, snapshot: z.strictObject({ ...snapshot.shape,
  versionId: WorkbookIdSchema, versionName: z.string().min(1),
  rows: z.strictObject({ ...row.shape, matches: z.strictObject({ ...match.shape,
    values: z.strictObject({ fieldId: FieldSchema, value: WorkbookCellValueWireSchema }).array()
      .refine(cells => new Set(cells.map(cell => cell.fieldId)).size === cells.length, "reference fields must be unique"),
  }).array() }).array(),
}) });
const retainedReference = referenceShape.superRefine((reference, ctx) => {
  if (!RunWorkbookNamedReferenceSchema.safeParse(referenceRecord(reference)).success) ctx.addIssue({ code: "custom", message: "reference must retain exact keys, fields and row membership" });
});
function referenceRecord(reference: z.input<typeof referenceShape>) {
  return { ...reference, snapshot: { ...reference.snapshot, rows: reference.snapshot.rows.map(row => ({ ...row,
    matches: row.matches.map(match => ({ ...match, values: Object.fromEntries(match.values.map(cell => [cell.fieldId, cell.value])) })),
  })) } };
}
const readSource = z.strictObject({ referenceDigest: FingerprintSchema, reference: referenceShape });
const workbookReferenceReadSchema = z.strictObject({
  state: z.literal("read"), referenceDigest: FingerprintSchema, reference: retainedReference, sources: readSource.array(),
});

export function projectHistoricalWorkbookRead(bound: SchemaBoundCanonicalValue, references: readonly SchemaBoundCanonicalValue[]) {
  const read = schemaBoundValueSchema(workbookReferenceReadSchema, HISTORICAL_WORKBOOK_SCHEMA_HASHES.readOutput).parse(bound).value;
  const project = ({ reference, referenceDigest }: (typeof read.sources)[number]) => {
    retainedReference.parse(reference);
    const original = references.find(value => sha256Hex(canonicalJsonStringify(value)) === referenceDigest);
    if (original === undefined || historicalWorkbookSelection(original) !== reference.snapshot.versionId)
      throw new Error("historical-workbook-read-reference-mismatch");
    const captured = parseHistoricalWorkbookReference(original);
    const { versionId: _id, versionName: _name, ...current } = reference.snapshot;
    const { versionId: _version, ...request } = reference.request;
    const worksheet = current.worksheets[0];
    if (worksheet === undefined || current.worksheets.length !== 1
      || current.libraryId !== captured.snapshot.libraryId || current.version !== captured.snapshot.version
      || canonicalJsonStringify(current.worksheets) !== canonicalJsonStringify(captured.snapshot.worksheets)
      || canonicalJsonStringify(current.type) !== canonicalJsonStringify(captured.snapshot.type)
      || canonicalJsonStringify(request.fields) !== canonicalJsonStringify(captured.request.fields)) {
      throw new Error("historical-workbook-read-reference-mismatch");
    }
    return { referenceDigest, reference: { request: { ...request, libraryId: current.libraryId, expectedVersion: current.version,
      sheetId: worksheet.sheetId }, snapshot: current } };
  };
  return { state: read.state, ...project(read), sources: read.sources.map(project) };
}
