import { z } from "zod";
import { IsoInstantSchema, WorkflowIdSchema, CommandIdSchema } from "../../rules/identity/ids.js";
import { WorkbookIdSchema, WorkbookRevisionSchema, WorkbookMappedBasisSchema } from "./workbooks.js";
import { SPREADSHEET_FIELDS } from "../fields/workbook-fields.js";
import { WorkbookCoverageReasonSchema } from "./workbook-vocabulary.js";

export const WorkbookSourceSelectionSchema = z.strictObject({
  libraryId: WorkbookIdSchema, sheetId: WorkbookIdSchema,
});
const WorkbookSourceSelectionsSchema = z.array(WorkbookSourceSelectionSchema).min(1)
  .refine(sources => new Set(sources.map(source => JSON.stringify([source.libraryId, source.sheetId]))).size === sources.length,
    { message: "workbook source selections must have unique library/sheet pairs" });
export const WorkflowWorkbookSelectionRecordSchema = z.strictObject({
  workflowId: WorkflowIdSchema, revision: z.number().int().positive(),
  acceptedCommandId: CommandIdSchema, usedAt: IsoInstantSchema, sources: WorkbookSourceSelectionsSchema,
});
export const WorkflowWorkbookSelectionInputSchema = WorkflowWorkbookSelectionRecordSchema.omit({ revision: true });
export type WorkflowWorkbookSelectionRecord = z.infer<typeof WorkflowWorkbookSelectionRecordSchema>;
const KnownWorkbookFieldSchema = z.string().refine(value => SPREADSHEET_FIELDS.some(field => field.id === value),
  { message: "unknown workbook field" });
export const WorkbookFieldRequirementSchema = z.strictObject({
  id: WorkbookIdSchema, keyFieldId: KnownWorkbookFieldSchema, mode: z.enum(["keys", "all"]),
  writableFields: z.array(KnownWorkbookFieldSchema).refine(fields => new Set(fields).size === fields.length),
  optionalFields: z.array(KnownWorkbookFieldSchema).refine(fields => new Set(fields).size === fields.length).optional(),
});

export const WorkbookCheckRequirementSchema = z.strictObject({ id: WorkbookIdSchema, keyFieldId: KnownWorkbookFieldSchema });
export const WorkbookRequirementDeclarationSchema = z.strictObject({
  requiredWorkbookFields: z.array(KnownWorkbookFieldSchema).refine(fields => new Set(fields).size === fields.length),
  workbookReference: WorkbookFieldRequirementSchema.optional(),
  workbookCheck: WorkbookCheckRequirementSchema.optional(),
}).superRefine((workflow, context) => {
  if (workflow.workbookCheck !== undefined && workflow.workbookCheck.id === workflow.workbookReference?.id) {
    context.addIssue({ code: "custom", message: "workbook check and workbook reference need distinct ids" });
  }
  const reference = workflow.workbookReference;
  if (workflow.requiredWorkbookFields.length === 0 ? reference !== undefined : reference === undefined
    || reference !== undefined && (!workflow.requiredWorkbookFields.includes(reference.keyFieldId)
      || reference.writableFields.some(field => !workflow.requiredWorkbookFields.includes(field)))) {
    context.addIssue({ code: "custom", message: "workbook reference key and writable fields must belong to required fields" });
  }
});
export const WorkflowWorkbookRequirementSchema = WorkbookRequirementDeclarationSchema.safeExtend({
  id: WorkflowIdSchema, label: z.string().min(1),
});
export type WorkflowWorkbookRequirement = z.infer<typeof WorkflowWorkbookRequirementSchema>;
const WorkbookCoverageSchema = z.strictObject({
  workflowId: WorkflowIdSchema, status: z.enum(["compatible", "missing-fields", "duplicate-fields"]),
  reasonCode: WorkbookCoverageReasonSchema.nullable(),
  missingFields: z.array(KnownWorkbookFieldSchema), duplicateFields: z.array(KnownWorkbookFieldSchema),
});
export const WorkbookMappedFieldSchema = z.strictObject({ fieldId: z.string().min(1),
  column: z.number().int().nonnegative(), basis: WorkbookMappedBasisSchema.exclude(["unmapped"]) });
export function workbookFieldCoverage(requiredFields: readonly string[], mappedFields: readonly string[]) {
  const missingFields = requiredFields.filter(field => !mappedFields.includes(field));
  const duplicateFields = requiredFields.filter(field => mappedFields.filter(mapped => mapped === field).length > 1);
  return { status: missingFields.length > 0 ? "missing-fields" as const
    : duplicateFields.length > 0 ? "duplicate-fields" as const : "compatible" as const,
    reasonCode: missingFields.length > 0 ? "WORKBOOK_FIELDS_MISSING" as const
      : duplicateFields.length > 0 ? "WORKBOOK_FIELDS_DUPLICATE" as const : null,
    missingFields, duplicateFields };
}
export const WorkbookCompatibilitySchema = z.strictObject({
  workflows: z.array(z.strictObject({ workflowId: WorkflowIdSchema, requiredWorkbookFields: z.array(KnownWorkbookFieldSchema),
    workbookReference: WorkbookFieldRequirementSchema.optional(),
    lastUsed: WorkflowWorkbookSelectionRecordSchema.nullable(),
    selectionState: z.enum(["none", "available", "stale"]),
    staleSources: z.array(WorkbookSourceSelectionSchema.extend({
      reasonCode: z.enum(["SOURCE_MISSING", "SOURCE_REMOVED", "MAPPING_CHANGED"]),
    })),
    sources: z.array(z.strictObject({ libraryId: WorkbookIdSchema, version: WorkbookRevisionSchema,
      sheetId: WorkbookIdSchema, sheetName: z.string().min(1) })),
  })),
  libraries: z.array(z.strictObject({ libraryId: WorkbookIdSchema, version: WorkbookRevisionSchema,
    sheets: z.array(z.strictObject({ sheetId: WorkbookIdSchema, sheetName: z.string().min(1),
      mappings: z.array(WorkbookMappedFieldSchema),
      workflows: z.array(WorkbookCoverageSchema) })),
  })),
}).superRefine((report, context) => {
  const unique = (values: readonly string[]) => new Set(values).size === values.length;
  if (!unique(report.workflows.map(workflow => workflow.workflowId))
    || !unique(report.libraries.map(library => library.libraryId))
    || report.libraries.some(library => !unique(library.sheets.map(sheet => sheet.sheetId)))) {
    context.addIssue({ code: "custom", message: "duplicate workbook compatibility identity" });
  }
  report.workflows.forEach(workflow => {
    const eligible = new Set(workflow.sources.map(source => JSON.stringify([source.libraryId, source.sheetId])));
    const expectedStale = workflow.lastUsed?.sources.filter(source => !eligible.has(JSON.stringify([source.libraryId, source.sheetId]))) ?? [];
    const expectedState = workflow.lastUsed === null ? "none" : expectedStale.length === 0 ? "available" : "stale";
    if (workflow.lastUsed !== null && workflow.lastUsed.workflowId !== workflow.workflowId
      || !unique(workflow.sources.map(source => JSON.stringify([source.libraryId, source.sheetId])))
      || !unique(workflow.staleSources.map(source => JSON.stringify([source.libraryId, source.sheetId])))
      || workflow.selectionState !== expectedState
      || JSON.stringify(workflow.staleSources.map(source => [source.libraryId, source.sheetId]))
        !== JSON.stringify(expectedStale.map(source => [source.libraryId, source.sheetId]))) {
      context.addIssue({ code: "custom", message: "workbook compatibility selection identity mismatch" });
    }
    const compatible = compatibleSheets(report.libraries, workflow.workflowId)
      .map(source => JSON.stringify([source.libraryId, source.version, source.sheetId, source.sheetName]));
    if (!unique(compatible) || workflow.sources.length !== compatible.length
      || workflow.sources.some(source => !compatible.includes(JSON.stringify([source.libraryId, source.version, source.sheetId, source.sheetName])))) {
      context.addIssue({ code: "custom", message: "workbook compatibility directions disagree" });
    }
  });
}).superRefine((report, context) => {
  for (const library of report.libraries) for (const sheet of library.sheets) {
    validateCoverage(sheet, report.workflows, context);
  }
});

function validateCoverage(sheet: WorkbookCompatibility["libraries"][number]["sheets"][number],
  workflows: WorkbookCompatibility["workflows"], context: z.RefinementCtx): void {
  for (const coverage of sheet.workflows) {
    const workflow = workflows.find(candidate => candidate.workflowId === coverage.workflowId);
    const expected = workflow === undefined ? undefined : workbookFieldCoverage(workflow.requiredWorkbookFields,
      sheet.mappings.map(mapping => mapping.fieldId));
    if (workflow === undefined || expected === undefined || coverage.status !== expected.status
      || coverage.reasonCode !== expected.reasonCode
      || JSON.stringify(coverage.missingFields) !== JSON.stringify(expected.missingFields)
      || JSON.stringify(coverage.duplicateFields) !== JSON.stringify(expected.duplicateFields)) {
      context.addIssue({ code: "custom", message: "workbook coverage facts disagree with worksheet mappings" });
    }
  }
}
export type WorkbookCompatibility = z.infer<typeof WorkbookCompatibilitySchema>;
export const WorkbookActiveSelectionSchema = z.strictObject({
  typeId: WorkbookIdSchema.optional(),
  entry: z.number().int().positive(), libraryId: WorkbookIdSchema,
  sheetId: WorkbookIdSchema, expectedVersion: WorkbookRevisionSchema,
  selectedRow: z.strictObject({ sheetId: WorkbookIdSchema, rowId: WorkbookIdSchema }).optional(),
}).superRefine((selection, context) => {
  if (selection.selectedRow !== undefined && selection.selectedRow.sheetId !== selection.sheetId) {
    context.addIssue({ code: "custom", message: "selected row must belong to selected worksheet" });
  }
});
export const WorkbookActiveSnapshotRequestSchema = z.strictObject({
  kind: z.literal("selected-source"), typeId: WorkbookIdSchema, keyFieldId: KnownWorkbookFieldSchema,
  fields: z.array(KnownWorkbookFieldSchema).min(1),
  writableFields: z.array(KnownWorkbookFieldSchema),
  optionalFields: z.array(KnownWorkbookFieldSchema).refine(fields => new Set(fields).size === fields.length).optional(),
  mode: z.enum(["keys", "all"]), keys: z.array(z.string().min(1)),
  libraryId: WorkbookIdSchema, sheetId: WorkbookIdSchema,
  expectedVersion: WorkbookRevisionSchema,
  selectedRow: z.strictObject({ sheetId: WorkbookIdSchema, rowId: WorkbookIdSchema }).optional(),
}).superRefine((request, context) => {
  if (new Set(request.fields).size !== request.fields.length || !request.fields.includes(request.keyFieldId)
    || new Set(request.writableFields).size !== request.writableFields.length
    || request.writableFields.some(field => !request.fields.includes(field))
    || request.mode === "all" && request.keys.length !== 0
    || request.selectedRow !== undefined && (request.mode !== "keys" || request.selectedRow.sheetId !== request.sheetId)) {
    context.addIssue({ code: "custom", message: "invalid selected workbook source request" });
  }
});
export function compatibleSheets(libraries: readonly { libraryId: string; version: number; sheets: readonly {
  sheetId: string; sheetName: string; workflows: readonly { workflowId: string; status: string }[];
}[] }[], workflowId: string) {
  return libraries.flatMap(library => library.sheets.flatMap(sheet =>
    sheet.workflows.some(coverage => coverage.workflowId === workflowId && coverage.status === "compatible")
      ? [{ libraryId: library.libraryId, version: library.version, sheetId: sheet.sheetId, sheetName: sheet.sheetName }] : []));
}

export function sheetCoverage(workflows: WorkflowWorkbookRequirement[], mappings: readonly z.infer<typeof WorkbookMappedFieldSchema>[]) {
  return workflows.filter(workflow => workflow.workbookReference !== undefined).map(workflow => ({
    workflowId: workflow.id, ...workbookFieldCoverage(workflow.requiredWorkbookFields, mappings.map(mapping => mapping.fieldId)),
  }));
}
