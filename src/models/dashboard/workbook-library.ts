import { z } from "zod";
import { ERROR_CATALOG, ErrorCatalogCodeSchema } from "../failures/error-catalog.js";
import { IsoInstantSchema, RunIdSchema, WorkflowIdSchema, DateOnlySchema } from "../../rules/identity/ids.js";
import {
  WorkbookIdSchema, WorkbookRevisionSchema, WorkbookMetadataSchema, WorkbookTypeSchema, EditableWorkbookWireSchema,
  WorkbookLinkSchema, WorkbookImportRequestSchema,
} from "./workbooks.js";
import { WorkbookRowSubjectSchema } from "../processing/workbooks/read-result.js";
import {
  WorkbookSourceSelectionSchema, WorkflowWorkbookSelectionRecordSchema, WorkflowWorkbookRequirementSchema,
  WorkbookMappedFieldSchema, sheetCoverage, WorkbookCompatibilitySchema,
  type WorkbookCompatibility, compatibleSheets,
} from "./workbook-compatibility.js";

export {
  WorkbookSourceSelectionSchema, WorkflowWorkbookSelectionRecordSchema, WorkflowWorkbookSelectionInputSchema,
  type WorkflowWorkbookSelectionRecord, WorkbookFieldRequirementSchema, WorkbookCheckRequirementSchema,
  WorkbookRequirementDeclarationSchema, WorkflowWorkbookRequirementSchema, type WorkflowWorkbookRequirement,
  WorkbookMappedFieldSchema, workbookFieldCoverage, WorkbookCompatibilitySchema, type WorkbookCompatibility,
  WorkbookActiveSelectionSchema, WorkbookActiveSnapshotRequestSchema,
} from "./workbook-compatibility.js";

export interface WorkflowWorkbookRequirementInput {
  readonly id: string;
  readonly label: string;
  readonly requiredWorkbookFields: readonly string[];
  readonly workbookReference?: Readonly<{ id: string; keyFieldId: string; mode: 'keys' | 'all'; writableFields: readonly string[] }>;
}
export interface WorkflowWorkbookSelectionInput {
  readonly workflowId: string;
  readonly revision: number;
  readonly acceptedCommandId: string;
  readonly usedAt: string;
  readonly sources: readonly Readonly<z.infer<typeof WorkbookSourceSelectionSchema>>[];
}
export interface WorkbookCompatibilitySource {
  readonly libraryId: string;
  readonly version: number;
  readonly origin: Readonly<{ kind: "local" | "workflow" | "unavailable" }>;
  readonly removed: boolean;
  readonly sheets: readonly Readonly<{ id: string; name: string; mappings: readonly z.infer<typeof WorkbookMappedFieldSchema>[] }>[];
}
export function projectWorkbookCompatibility(workflowsInput: readonly WorkflowWorkbookRequirementInput[],
  sources: readonly WorkbookCompatibilitySource[], lastUsedInput: readonly WorkflowWorkbookSelectionInput[] = []): WorkbookCompatibility {
  const workflows = workflowsInput.map(workflow => WorkflowWorkbookRequirementSchema.parse({
    id: workflow.id, label: workflow.label, requiredWorkbookFields: workflow.requiredWorkbookFields,
    ...(workflow.workbookReference === undefined ? {} : { workbookReference: workflow.workbookReference }),
  }));
  const lastUsed = lastUsedInput.map(record => WorkflowWorkbookSelectionRecordSchema.parse(record));
  const libraries = sources.filter(source => source.origin.kind === "local" && !source.removed).map(source => ({
    libraryId: source.libraryId, version: source.version,
    sheets: source.sheets.map(sheet => ({ sheetId: sheet.id, sheetName: sheet.name, mappings: sheet.mappings,
      workflows: sheetCoverage(workflows, sheet.mappings) })),
  }));
  return WorkbookCompatibilitySchema.parse({ libraries, workflows: workflows.map(workflow => {
    const saved = lastUsed.find(record => record.workflowId === workflow.id) ?? null;
    const compatible = compatibleSheets(libraries, workflow.id);
    return {
      workflowId: workflow.id, requiredWorkbookFields: workflow.requiredWorkbookFields,
      ...(workflow.workbookReference === undefined ? {} : { workbookReference: workflow.workbookReference }),
      lastUsed: saved,
      selectionState: saved === null ? "none" : saved.sources.every(source => compatible.some(candidate =>
        candidate.libraryId === source.libraryId && candidate.sheetId === source.sheetId)) ? "available" : "stale",
      sources: compatible,
      staleSources: saved?.sources.flatMap(source => {
        if (compatible.some(candidate => candidate.libraryId === source.libraryId && candidate.sheetId === source.sheetId)) return [];
        const prior = sources.find(candidate => candidate.libraryId === source.libraryId);
        const reasonCode = prior === undefined || prior.origin.kind !== "local" ? "SOURCE_MISSING" as const
          : prior.removed ? "SOURCE_REMOVED" as const : "MAPPING_CHANGED" as const;
        return [{ ...source, reasonCode }];
      }) ?? [],
    };
  }) });
}

const NameSchema = z.string().refine(value => value.trim().length > 0);

export const WorkbookLibraryTagsSchema = z.array(z.string().min(1).max(40).refine(tag => tag.trim() === tag, { message: "tags are trimmed" })).max(20)
  .refine(tags => new Set(tags.map(tag => tag.toLowerCase())).size === tags.length, { message: "tags must be unique" });
export const WorkbookCloneRequestSchema = z.strictObject({ name: NameSchema, tags: WorkbookLibraryTagsSchema.optional() });
export const WorkbookLocalImportRequestSchema = WorkbookImportRequestSchema.safeExtend({
  importId: z.uuid().optional(), tags: WorkbookLibraryTagsSchema.optional(),
});
export const workbookLocalImportLibraryId = (importId: string) => `local-import:${importId}`;
export const WorkbookSharePointImportRequestSchema = z.strictObject({ source: z.literal('sharepoint'),
  url: WorkbookLinkSchema.shape.url, name: NameSchema, tags: WorkbookLibraryTagsSchema.optional() });
export const WorkbookLibraryImportRequestSchema = z.union([WorkbookLocalImportRequestSchema, WorkbookSharePointImportRequestSchema]);
export const WorkbookLibraryOriginSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("local") }),
  z.strictObject({ kind: z.literal("workflow"), runId: RunIdSchema, partitionDay: DateOnlySchema, workflowId: WorkflowIdSchema, workflowLabel: NameSchema,
    rowCount: z.number().int().nonnegative(), rowSubject: WorkbookRowSubjectSchema }),
  z.strictObject({ kind: z.literal("unavailable"), code: z.literal("WORKBOOK_OUTPUT_SOURCE_UNAVAILABLE") }),
]);
const PredecessorWorkbookVersionSchema = z.strictObject({
  id: WorkbookIdSchema, name: NameSchema, version: WorkbookRevisionSchema,
  snapshotId: WorkbookIdSchema,
  savedAt: IsoInstantSchema, source: z.enum(["import", "operator", "sharepoint", "retained", "workflow"]),
});
export const PredecessorWorkbookSnapshotSchema = z.strictObject({
  id: WorkbookIdSchema, libraryId: WorkbookIdSchema, workbook: EditableWorkbookWireSchema,
}).refine(snapshot => snapshot.workbook.libraryId === snapshot.libraryId);
export const WorkbookLibraryStateSchema = z.strictObject({
  libraryId: WorkbookIdSchema, revision: WorkbookRevisionSchema,
  origin: WorkbookLibraryOriginSchema,
  removed: z.boolean(), pinned: z.boolean(), tags: WorkbookLibraryTagsSchema,
});
export const PredecessorWorkbookStateSchema = WorkbookLibraryStateSchema.extend({
  selectedVersionId: WorkbookIdSchema, versions: z.array(PredecessorWorkbookVersionSchema).min(1),
}).superRefine((state, context) => {
  if (new Set(state.versions.map(version => version.id)).size !== state.versions.length
    || !state.versions.some(version => version.id === state.selectedVersionId)) {
    context.addIssue({ code: "custom", message: "library versions must have unique identities and retain the version in use" });
  }
});

export const WorkbookLibrarySyncRecordSchema = z.discriminatedUnion("result", [
  z.strictObject({ url: WorkbookLinkSchema.shape.url, finishedAt: IsoInstantSchema, result: z.literal("ok") }),
  z.strictObject({ url: WorkbookLinkSchema.shape.url, finishedAt: IsoInstantSchema, result: z.literal("failed"), code: ErrorCatalogCodeSchema }),
]);

export const WorkbookLibrarySyncStatusSchema = z.strictObject({
  state: z.enum(["idle", "running"]),
  lastFinishedAt: IsoInstantSchema.optional(), lastResult: z.enum(["ok", "failed"]).optional(), lastFailureCode: ErrorCatalogCodeSchema.optional(),
}).refine(sync => (sync.lastFinishedAt === undefined) === (sync.lastResult === undefined)
  && (sync.lastFailureCode !== undefined) === (sync.lastResult === "failed"), { message: "a finished sync carries its result, and only a failure carries a code" });
export const WorkbookLibraryEntrySchema = z.strictObject({
  libraryId: WorkbookIdSchema, version: WorkbookRevisionSchema, name: NameSchema,
  updatedAt: IsoInstantSchema,
  worksheets: z.array(z.strictObject({ id: WorkbookIdSchema, name: z.string().min(1) })).min(1),
  rowCount: z.number().int().nonnegative(), metadata: WorkbookMetadataSchema, type: WorkbookTypeSchema,
  state: WorkbookLibraryStateSchema, sync: WorkbookLibrarySyncStatusSchema.optional(),
}).refine(entry => entry.libraryId === entry.state.libraryId && entry.metadata.typeId === entry.type.id
  && (entry.sync === undefined || entry.metadata.sharePoint !== null));
export const WorkbookLibraryCatalogSchema = z.array(WorkbookLibraryEntrySchema)
  .refine(entries => new Set(entries.map(entry => entry.libraryId)).size === entries.length);
const CurrentWorkbookLibraryChanges = [
  z.strictObject({ kind: z.literal("sync") }),
  z.strictObject({ kind: z.literal("link"), url: WorkbookLinkSchema.shape.url }),
  z.strictObject({ kind: z.literal("unlink") }),
  z.strictObject({ kind: z.literal("rename"), name: NameSchema }),
  z.strictObject({ kind: z.literal("metadata"), metadata: WorkbookMetadataSchema }),
  z.strictObject({ kind: z.literal("remove") }),
  z.strictObject({ kind: z.literal("pin") }),
  z.strictObject({ kind: z.literal("unpin") }),
  z.strictObject({ kind: z.literal("set-tags"), tags: WorkbookLibraryTagsSchema }),
] as const;
export const WorkbookLibraryChangeSchema = z.discriminatedUnion("kind", CurrentWorkbookLibraryChanges);
const RetainedWorkbookLibraryChangeSchema = z.discriminatedUnion("kind", [
  ...CurrentWorkbookLibraryChanges,
  z.strictObject({ kind: z.literal("create-version"), name: NameSchema,
    from: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("version"), versionId: WorkbookIdSchema }),
      z.strictObject({ kind: z.literal("sharepoint") }),
      z.strictObject({ kind: z.literal("values"), workbook: EditableWorkbookWireSchema }),
    ]), useNow: z.boolean() }).refine(change => change.from.kind !== 'values' || !change.useNow,
      { message: 'Values-only versions leave the original version in use' }),
  z.strictObject({ kind: z.literal("rename-version"), versionId: WorkbookIdSchema, name: NameSchema }),
  z.strictObject({ kind: z.literal("delete-version"), versionId: WorkbookIdSchema }),
  z.strictObject({ kind: z.literal("use-version"), versionId: WorkbookIdSchema }),
  z.strictObject({ kind: z.literal("merge"), name: NameSchema, duplicates: z.enum(["keep-newer", "keep-both"]),
    sources: z.array(z.strictObject({ libraryId: WorkbookIdSchema, expectedVersion: WorkbookRevisionSchema, expectedRevision: WorkbookRevisionSchema })).min(1)
      .refine(sources => new Set(sources.map(source => source.libraryId)).size === sources.length) }),
]);
export const WorkbookLibraryActionSchema = z.strictObject({
  operationId: WorkbookIdSchema, expectedRevision: WorkbookRevisionSchema,
  expectedVersion: WorkbookRevisionSchema, change: WorkbookLibraryChangeSchema,
});
const RetainedWorkbookLibraryActionSchema = WorkbookLibraryActionSchema.extend({ change: RetainedWorkbookLibraryChangeSchema });
const ActionRecordFields = { libraryId: WorkbookIdSchema, at: IsoInstantSchema, result: WorkbookLibraryStateSchema };
const actionRecordIdentity = (record: { libraryId: string; action: { expectedRevision: number }; result: { libraryId: string; revision: number } }) =>
  record.libraryId === record.result.libraryId && record.result.revision === record.action.expectedRevision + 1;
export const WorkbookLibraryActionRecordSchema = z.strictObject({
  ...ActionRecordFields, action: RetainedWorkbookLibraryActionSchema,
}).refine(actionRecordIdentity);
export const PredecessorWorkbookActionRecordSchema = WorkbookLibraryActionRecordSchema.safeExtend({
  result: PredecessorWorkbookStateSchema,
});
export const WorkbookLibraryActionResultSchema = z.strictObject({
  ...ActionRecordFields, action: WorkbookLibraryActionSchema,
}).refine(actionRecordIdentity);

export const WorkbookLibraryActionStatusSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("absent") }),
  z.strictObject({ state: z.literal("retired"), code: z.literal("WORKBOOK_ACTION_RETIRED"), message: z.literal(ERROR_CATALOG.WORKBOOK_ACTION_RETIRED.text) }),
  z.strictObject({ state: z.literal("recorded"), record: WorkbookLibraryActionResultSchema }),
]);

export const WorkbookReplayContextSchema = z.strictObject({
  witnesses: z.array(z.strictObject({ sheetId: WorkbookIdSchema, rowId: WorkbookIdSchema, keyFieldId: z.string().min(1), key: z.string().min(1) })),
  captured: z.boolean(),
});
export type WorkbookReplayContext = z.infer<typeof WorkbookReplayContextSchema>;
export type WorkbookLibraryState = z.infer<typeof WorkbookLibraryStateSchema>;
export type WorkbookLibraryEntry = z.infer<typeof WorkbookLibraryEntrySchema>;
export type WorkbookLibrarySyncRecord = z.infer<typeof WorkbookLibrarySyncRecordSchema>;
export type WorkbookLibrarySyncStatus = z.infer<typeof WorkbookLibrarySyncStatusSchema>;
export type WorkbookLibraryAction = z.infer<typeof WorkbookLibraryActionSchema>;
export type WorkbookLibraryActionResult = z.infer<typeof WorkbookLibraryActionResultSchema>;
export type WorkbookLibraryActionRecord = z.infer<typeof WorkbookLibraryActionRecordSchema>;
