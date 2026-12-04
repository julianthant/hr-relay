import {
  EditableWorkbookSchema, SavedWorkbookSchema, EditableWorkbookWireSchema, SavedWorkbookWireSchema,
  WorkbookListWireSchema, WorkbookHistoryWireSchema, WorkbookCreateRequestSchema, WorkbookSaveRequestSchema,
  WorkbookImportResultSchema, WorkbookTypeSchema, WorkbookMetadataSchema, WorkbookOperationSchema,
  WorkbookOperatorOperationRequestSchema, WorkbookOperationReceiptSchema, WorkbookNamedVersionSchema,
  WorkbookSnapshotRequestSchema, WorkbookSnapshotSchema,
} from "../../../../../src/models/dashboard/workbooks.js";
import {
  WorkbookCloneRequestSchema, WorkbookLibraryImportRequestSchema, WorkbookCompatibilitySchema,
  WorkbookLibraryCatalogSchema, WorkbookLibraryVersionViewSchema, WorkbookLibraryActionSchema,
  WorkbookLibraryActionResultSchema, WorkbookLibraryActionStatusSchema, WorkbookLibraryStateSchema,
  WorkbookLibrarySnapshotSchema, WorkbookLibraryActionRecordSchema,
} from "../../../../../src/models/dashboard/workbook-library.js";
import { WorkbookReferenceWriteSchema } from "../../../../../src/models/processing/workbooks/read-result.js";
import { IntakeSessionWireSchema } from "../../../../../src/models/intake/wire.js";
import type { LeafOrigin, RedactionSurface, SurfaceLeafOrigin } from "./surface-contract.js";

const WORKBOOK_VALUE_ORIGINS: readonly Readonly<{ path: string; origin: LeafOrigin }>[] = [
  { path: "libraryId", origin: "captured-hr-value" },
  { path: "name", origin: "captured-hr-value" },
  { path: "sheets[].columnBindings[].fieldId", origin: "captured-hr-value" },
  { path: "sheets[].columnBindings[].id", origin: "captured-hr-value" },
  { path: "sheets[].columnBindings[].sourceHeader", origin: "captured-hr-value" },
  { path: "sheets[].id", origin: "captured-hr-value" },
  { path: "sheets[].name", origin: "captured-hr-value" },
  { path: "sheets[].rows[].cells[].background", origin: "captured-hr-value" },
  { path: "sheets[].rows[].cells[].value", origin: "captured-hr-value" },
  ...["numFmt", "hyperlink", "tooltip", "richText[].text", "richText[].font.name"].map(path => ({ path: `sheets[].rows[].cells[].${path}`, origin: "captured-hr-value" as const })),
  { path: "sheets[].rows[].id", origin: "captured-hr-value" },
  { path: "themes", origin: "captured-hr-value" },
  { path: "themes[]", origin: "captured-hr-value" },
];
const LIBRARY_TYPE_ORIGINS = ['id', 'name', 'keyFieldId', 'fields[]', 'defaultWorkbookId'] as const;
const LIBRARY_MUTABLE_TYPE_ORIGINS = [...LIBRARY_TYPE_ORIGINS, 'fieldLabels', 'requiredFields[]'] as const;
const LIBRARY_METADATA_ORIGINS = ['typeId'] as const;
const LIBRARY_CHANGE_ORIGINS = ['key', 'values', 'sheetId', 'rowId', 'selection.sheetId', 'selection.rowId', 'name', 'metadata.typeId', 'resolves.operationId'] as const;
const LIBRARY_CAPTURED_WRITE_SOURCE_ORIGINS = ['source.authority.versionId', 'source.authority.sheetId', 'source.authority.keyFieldId',
  'source.authority.requiredFields[]', 'source.authority.writableFields[]'] as const;
const LIBRARY_RECEIPT_ORIGINS = ['operationId', 'libraryId', 'key', 'candidates[].sheetId', 'candidates[].rowId',
  'changes[].sheetId', 'changes[].rowId', 'changes[].fieldId', 'changes[].key', 'changes[].oldValue', 'changes[].newValue',
  'source.runId', 'source.syncId', ...LIBRARY_CAPTURED_WRITE_SOURCE_ORIGINS] as const;
const LIBRARY_VERSION_ORIGINS: readonly Readonly<{ path: string; origin: LeafOrigin }>[] = [
  ...['id', 'snapshotId'].map(path => ({ path, origin: 'repository-authored' as const })),
  { path: 'name', origin: 'operator-authored' },
];
const LIBRARY_STATE_ORIGINS: readonly Readonly<{ path: string; origin: LeafOrigin }>[] = [
  ...['libraryId', 'selectedVersionId', 'origin.workflowLabel'].map(path => ({ path, origin: 'repository-authored' as const })),
  ...LIBRARY_VERSION_ORIGINS.map(entry => ({ ...entry, path: `versions[].${entry.path}` })),
  { path: 'tags[]', origin: 'operator-authored' },
];
const LIBRARY_ACTION_ORIGINS: readonly Readonly<{ path: string; origin: LeafOrigin }>[] = [
  ...['operationId', 'change.from.versionId', 'change.versionId'].map(path => ({ path, origin: 'repository-authored' as const })),
  { path: 'change.name', origin: 'operator-authored' }, { path: 'change.tags[]', origin: 'operator-authored' }, { path: 'change.metadata.typeId', origin: 'captured-hr-value' },
  ...WORKBOOK_VALUE_ORIGINS.map(entry => ({ ...entry, path: `change.from.workbook.${entry.path}` })),
];
const LIBRARY_NAME_RETENTION = 'Operator-approved named workbook and version management retains entered names and manual tags in the local library state and its immutable action journal (docs/reference/data-intake-and-edit-data.md, Saved workbook reference data). This permits local authority retention only, with no process or OS notification egress.';

const COMPATIBILITY_LEAF_ORIGINS: readonly (readonly [string, LeafOrigin])[] = [
  ...['workflows[].requiredWorkbookFields[]',
    'workflows[].workbookReference.id', 'workflows[].workbookReference.keyFieldId',
    'workflows[].workbookReference.writableFields[]', 'workflows[].lastUsed.sources[].libraryId',
    'workflows[].staleSources[].libraryId', 'workflows[].sources[].libraryId',
    'workflows[].sources[].versionId', 'libraries[].libraryId', 'libraries[].versionId',
    'libraries[].sheets[].workflows[].missingFields[]',
    'libraries[].sheets[].workflows[].duplicateFields[]'].map(path => [path, 'repository-authored'] as const),
  ...['workflows[].lastUsed.sources[].sheetId', 'workflows[].staleSources[].sheetId',
    'workflows[].sources[].sheetId', 'workflows[].sources[].sheetName',
    'libraries[].sheets[].sheetId', 'libraries[].sheets[].sheetName'].map(path => [path, 'captured-hr-value'] as const),
  ['libraries[].sheets[].mappings[].fieldId', 'operator-authored'],
];

export const workbookIntakeCatalog: {
  readonly surfaces: {
    readonly workbookAndLibrary: readonly RedactionSurface[];
    readonly workbookOperations: readonly RedactionSurface[];
    readonly referenceWrite: readonly RedactionSurface[];
    readonly intakeSession: readonly RedactionSurface[];
  };
  readonly origins: {
    readonly compatibilityAndReferenceWrite: readonly SurfaceLeafOrigin[];
    readonly libraryAndPlanReferences: readonly SurfaceLeafOrigin[];
    readonly runDetailReceipts: readonly SurfaceLeafOrigin[];
    readonly referenceWorksheets: readonly SurfaceLeafOrigin[];
    readonly workbookOperations: readonly SurfaceLeafOrigin[];
    readonly intakeSession: readonly SurfaceLeafOrigin[];
  };
} = {
  surfaces: {
    workbookAndLibrary: [
      { id: "durable/editable-workbook", egress: "durable-authority", module: "src/models/dashboard/workbooks.ts", schema: EditableWorkbookSchema },
      { id: "durable/saved-workbook", egress: "durable-authority", module: "src/models/dashboard/workbooks.ts", schema: SavedWorkbookSchema },
      { id: "wire/editable-workbook", egress: "operator-loopback", module: "src/models/dashboard/workbooks.ts", schema: EditableWorkbookWireSchema },
      { id: "wire/saved-workbook", egress: "operator-loopback", module: "src/models/dashboard/workbooks.ts", schema: SavedWorkbookWireSchema },
      { id: "wire/workbook-list", egress: "operator-loopback", module: "src/models/dashboard/workbooks.ts", schema: WorkbookListWireSchema },
      { id: "request/workbook-clone", egress: "operator-loopback", module: "src/models/dashboard/workbook-library.ts", schema: WorkbookCloneRequestSchema },
      { id: "request/workbook-import", egress: "operator-loopback", module: "src/models/dashboard/workbook-library.ts", schema: WorkbookLibraryImportRequestSchema },
      { id: "wire/workbook-import-result", egress: "operator-loopback", module: "src/models/dashboard/workbooks.ts", schema: WorkbookImportResultSchema },
      { id: "wire/workbook-library-catalog", egress: "operator-loopback", module: "src/models/dashboard/workbook-library.ts", schema: WorkbookLibraryCatalogSchema },
      { id: "wire/workbook-compatibility", egress: "operator-loopback", module: "src/models/dashboard/workbook-library.ts", schema: WorkbookCompatibilitySchema },
      { id: "wire/workbook-library-version", egress: "operator-loopback", module: "src/models/dashboard/workbook-library.ts", schema: WorkbookLibraryVersionViewSchema },
      { id: "request/workbook-library-action", egress: "operator-loopback", module: "src/models/dashboard/workbook-library.ts", schema: WorkbookLibraryActionSchema },
      { id: "wire/workbook-library-action-result", egress: "operator-loopback", module: "src/models/dashboard/workbook-library.ts", schema: WorkbookLibraryActionResultSchema },
      { id: "wire/workbook-library-action-status", egress: "operator-loopback", module: "src/models/dashboard/workbook-library.ts", schema: WorkbookLibraryActionStatusSchema },
      { id: "durable/workbook-library-state", egress: "durable-authority", module: "src/models/dashboard/workbook-library.ts", schema: WorkbookLibraryStateSchema },
      { id: "durable/workbook-library-snapshot", egress: "durable-authority", module: "src/models/dashboard/workbook-library.ts", schema: WorkbookLibrarySnapshotSchema },
      { id: "durable/workbook-library-action", egress: "durable-authority", module: "src/models/dashboard/workbook-library.ts", schema: WorkbookLibraryActionRecordSchema },
    ],
    workbookOperations: [
      { id: "wire/workbook-history", egress: "operator-loopback", module: "src/models/dashboard/workbooks.ts", schema: WorkbookHistoryWireSchema },
      { id: "wire/workbook-type", egress: "operator-loopback", module: "src/models/dashboard/workbooks.ts", schema: WorkbookTypeSchema },
      { id: "wire/workbook-metadata", egress: "operator-loopback", module: "src/models/dashboard/workbooks.ts", schema: WorkbookMetadataSchema },
      { id: "durable/workbook-operation", egress: "durable-authority", module: "src/models/dashboard/workbooks.ts", schema: WorkbookOperationSchema },
      { id: "request/workbook-operation", egress: "operator-loopback", module: "src/models/dashboard/workbooks.ts", schema: WorkbookOperatorOperationRequestSchema },
      { id: "wire/workbook-operation-receipt", egress: "operator-loopback", module: "src/models/dashboard/workbooks.ts", schema: WorkbookOperationReceiptSchema },
      { id: "wire/workbook-named-version", egress: "operator-loopback", module: "src/models/dashboard/workbooks.ts", schema: WorkbookNamedVersionSchema },
      { id: "request/workbook-reference", egress: "operator-loopback", module: "src/models/dashboard/workbooks.ts", schema: WorkbookSnapshotRequestSchema },
      { id: "wire/workbook-reference", egress: "operator-loopback", module: "src/models/dashboard/workbooks.ts", schema: WorkbookSnapshotSchema },
      { id: "request/workbook-create", egress: "operator-loopback", module: "src/models/dashboard/workbooks.ts", schema: WorkbookCreateRequestSchema },
      { id: "request/workbook-save", egress: "operator-loopback", module: "src/models/dashboard/workbooks.ts", schema: WorkbookSaveRequestSchema },
    ],
    referenceWrite: [
      { id: "request/workbook-reference-write", egress: "operator-loopback", module: "src/models/processing/workbooks/read-result.ts", schema: WorkbookReferenceWriteSchema },
    ],
    intakeSession: [
      { id: "wire/intake-session", egress: "operator-loopback", module: "src/models/intake/wire.ts", schema: IntakeSessionWireSchema },
    ],
  },
  origins: {
    compatibilityAndReferenceWrite: [
      ...COMPATIBILITY_LEAF_ORIGINS.map(([path, origin]) => ({ surface: 'wire/workbook-compatibility', path, origin })),
      { surface: 'request/workbook-reference-write', path: 'typeId', origin: 'repository-authored' },
      { surface: 'request/workbook-reference-write', path: 'key', origin: 'captured-hr-value' },
      { surface: 'request/workbook-reference-write', path: 'values[].fieldId', origin: 'repository-authored' },
      { surface: 'request/workbook-reference-write', path: 'values[].value', origin: 'captured-hr-value' },
    ],
    libraryAndPlanReferences: [
      ...([
        ['wire/workbook-library-catalog', '[].state.', LIBRARY_STATE_ORIGINS],
        ['wire/workbook-library-version', 'version.', LIBRARY_VERSION_ORIGINS],
        ['request/workbook-library-action', '', LIBRARY_ACTION_ORIGINS],
        ['wire/workbook-library-action-result', 'action.', LIBRARY_ACTION_ORIGINS],
        ['wire/workbook-library-action-result', 'result.', LIBRARY_STATE_ORIGINS],
        ['wire/workbook-library-action-status', 'record.action.', LIBRARY_ACTION_ORIGINS],
        ['wire/workbook-library-action-status', 'record.result.', LIBRARY_STATE_ORIGINS],
        ['durable/workbook-library-state', '', LIBRARY_STATE_ORIGINS],
        ['durable/workbook-library-action', 'action.', LIBRARY_ACTION_ORIGINS],
        ['durable/workbook-library-action', 'result.', LIBRARY_STATE_ORIGINS],
      ] as const).flatMap(([surface, prefix, entries]) => entries.map(entry => ({ surface, path: `${prefix}${entry.path}`, origin: entry.origin,
        ...(surface.startsWith('durable/') && entry.origin === 'operator-authored' ? { exception: LIBRARY_NAME_RETENTION } : {}) }))),
      ...['wire/workbook-library-version', 'durable/workbook-library-snapshot'].flatMap(surface => [
        { surface, path: 'libraryId', origin: 'repository-authored' as const },
        ...WORKBOOK_VALUE_ORIGINS.map(entry => ({ ...entry, surface, path: `workbook.${entry.path}`, origin: entry.path === 'libraryId' ? 'repository-authored' as const : entry.origin })),
      ]),
      { surface: 'durable/workbook-library-snapshot', path: 'id', origin: 'repository-authored' },
      { surface: 'durable/workbook-library-action', path: 'libraryId', origin: 'repository-authored' },
      { surface: 'durable/workbook-library-action', path: 'action.change.sources[].libraryId', origin: 'repository-authored' },
      { surface: 'wire/workbook-library-action-status', path: 'record.libraryId', origin: 'repository-authored' },
      { surface: 'wire/workbook-library-action-result', path: 'libraryId', origin: 'repository-authored' },
      { surface: 'wire/workbook-library-catalog', path: '[].libraryId', origin: 'repository-authored' },
      { surface: 'wire/workbook-library-catalog', path: '[].heldVersionIds[]', origin: 'repository-authored' },
      ...['name', 'worksheets[].id', 'worksheets[].name', 'metadata.typeId'].map(path => ({ surface: 'wire/workbook-library-catalog', path: `[].${path}`, origin: 'captured-hr-value' as const })),
      ...LIBRARY_MUTABLE_TYPE_ORIGINS.map(path => ({ surface: 'wire/workbook-library-catalog', path: `[].type.${path}`, origin: 'captured-hr-value' as const })),
      ...['versionId', 'versionName'].map(path => ({ surface: 'wire/workbook-reference', path, origin: path === 'versionId' ? 'repository-authored' as const : 'operator-authored' as const })),
      { surface: 'request/workbook-reference', path: 'versionId', origin: 'repository-authored' },
      { surface: 'request/workbook-reference', path: 'selectedRow.sheetId', origin: 'captured-hr-value' },
      { surface: 'request/workbook-reference', path: 'selectedRow.rowId', origin: 'captured-hr-value' },
      ...['libraryId', 'versionId'].map(path => ({ surface: 'wire/start-plan', path: `planned[].workbookReferences[].${path}`, origin: 'repository-authored' as const })),
      { surface: 'wire/start-plan', path: 'planned[].workbookReferences[].versionName', origin: 'operator-authored' },
      { surface: 'wire/start-plan', path: 'planned[].workbookReferences[].selectedRow.sheetId', origin: 'captured-hr-value' },
      { surface: 'wire/start-plan', path: 'planned[].workbookReferences[].selectedRow.rowId', origin: 'captured-hr-value' },
      ...['worksheets[].sheetId', 'worksheets[].name', ...LIBRARY_TYPE_ORIGINS.map(path => `type.${path}`)].map(path => ({ surface: 'wire/start-plan', path: `planned[].workbookReferences[].${path}`, origin: 'captured-hr-value' as const })),
    ],
    runDetailReceipts: [
      ...LIBRARY_RECEIPT_ORIGINS.map(path => ({ surface: 'wire/run-detail-section', path: `payload.operations[].receipt.${path}`, origin: 'captured-hr-value' as const })),
    ],
    referenceWorksheets: [
      ...['name', 'sheetId'].map(path => ({ surface: 'wire/workbook-reference', path: `worksheets[].${path}`, origin: 'captured-hr-value' as const })),
    ],
    workbookOperations: [
      ...["durable/editable-workbook", "wire/editable-workbook"].flatMap(surface => WORKBOOK_VALUE_ORIGINS.map(entry => ({ ...entry, surface }))),
      ...['request/workbook-clone', 'request/workbook-import'].flatMap(surface => ['name', 'tags[]'].map(path => ({ surface, path, origin: 'captured-hr-value' as const }))),
      ...["durable/saved-workbook", "wire/saved-workbook", "request/workbook-create", "request/workbook-save", "request/workbook-import"].flatMap(surface => [
        ...(surface.startsWith("request/") ? [] : [{ surface, path: "libraryId", origin: "repository-authored" as const }]),
        ...WORKBOOK_VALUE_ORIGINS.map(entry => ({ ...entry, surface, path: `workbook.${entry.path}`, origin: entry.path === "libraryId" && !surface.startsWith("request/") ? "repository-authored" as const : entry.origin })),
      ]),
      { surface: 'wire/workbook-import-result', path: 'workbook.libraryId', origin: 'repository-authored' },
      ...WORKBOOK_VALUE_ORIGINS.map(entry => ({ ...entry, surface: 'wire/workbook-import-result', path: `workbook.workbook.${entry.path}`,
        origin: entry.path === 'libraryId' ? 'repository-authored' as const : entry.origin })),
      { surface: "wire/workbook-list", path: "[].libraryId", origin: "repository-authored" },
      ...["name", "typeId", "sheets[].name", "sheets[].columns[]", "sheets[].columnBindings[].id", "sheets[].columnBindings[].sourceHeader",
        "sheets[].columnBindings[].fieldId"].map(path => ({ surface: "wire/workbook-list", path: `[].${path}`, origin: "captured-hr-value" as const })),
      { surface: "wire/workbook-history", path: "[].libraryId", origin: "repository-authored" },
      ...WORKBOOK_VALUE_ORIGINS.map(entry => ({ ...entry, surface: "wire/workbook-history", path: `[].workbook.${entry.path}`,
        origin: entry.path === "libraryId" ? "repository-authored" as const : entry.origin })),
      ...LIBRARY_MUTABLE_TYPE_ORIGINS.map(path => ({ surface: 'wire/workbook-type', path, origin: 'captured-hr-value' as const })),
      ...LIBRARY_METADATA_ORIGINS.map(path => ({ surface: 'wire/workbook-metadata', path, origin: 'captured-hr-value' as const })),
      ...LIBRARY_CHANGE_ORIGINS.flatMap(path => ['request/workbook-operation', 'durable/workbook-operation'].map(surface => ({ surface,
        path: surface.startsWith('durable/') ? `change.${path}` : path, origin: path === 'name' ? 'operator-authored' as const : 'captured-hr-value' as const,
        ...(surface === 'durable/workbook-operation' && path === 'name' ? { exception: 'Operator-approved manual named-version retention (docs/reference/data-intake-and-edit-data.md, Saved workbook reference data) preserves the operator-entered name in local durable workbook authority and its operation journal only; it does not authorize process or OS notification egress.' } : {}) }))),
      ...WORKBOOK_VALUE_ORIGINS.flatMap(entry => ['request/workbook-operation', 'durable/workbook-operation'].map(surface => ({ surface,
        path: `${surface.startsWith('durable/') ? 'change.' : ''}workbook.${entry.path}`, origin: entry.origin }))),
      ...['operationId', 'source.runId', 'source.syncId', ...LIBRARY_CAPTURED_WRITE_SOURCE_ORIGINS].map(path => ({ surface: 'durable/workbook-operation', path, origin: 'captured-hr-value' as const })),
      ...LIBRARY_RECEIPT_ORIGINS.map(path => ({ surface: 'wire/workbook-operation-receipt', path, origin: 'captured-hr-value' as const })),
      { surface: 'wire/workbook-named-version', path: 'name', origin: 'operator-authored' },
      { surface: 'wire/workbook-named-version', path: 'snapshot.libraryId', origin: 'repository-authored' },
      ...WORKBOOK_VALUE_ORIGINS.map(entry => ({ surface: 'wire/workbook-named-version', path: `snapshot.workbook.${entry.path}`, origin: entry.path === 'libraryId' ? 'repository-authored' as const : entry.origin })),
      ...['typeId', 'libraryId', 'keys[]', 'fields[]'].map(path => ({ surface: 'request/workbook-reference', path, origin: 'captured-hr-value' as const })),
      { surface: 'wire/workbook-reference', path: 'libraryId', origin: 'repository-authored' },
      ...LIBRARY_TYPE_ORIGINS.map(path => ({ surface: 'wire/workbook-reference', path: `type.${path}`, origin: 'captured-hr-value' as const })),
      ...['rows[].key', 'rows[].matches[].sheetId', 'rows[].matches[].rowId', 'rows[].matches[].values'].map(path => ({ surface: 'wire/workbook-reference', path, origin: 'captured-hr-value' as const })),
    ],
    intakeSession: [
      { surface: "wire/intake-session", path: "columns[].header", origin: "captured-hr-value" },
      { surface: "wire/intake-session", path: "columns[].normalizedHeader", origin: "captured-hr-value" },
      { surface: "wire/intake-session", path: "columns[].samples[]", origin: "captured-hr-value" },
      { surface: "wire/intake-session", path: "constants[].value", origin: "captured-hr-value" },
      { surface: "wire/intake-session", path: "corrections[].correctedValue", origin: "captured-hr-value" },
      { surface: "wire/intake-session", path: "exclusions[].reason", origin: "operator-authored" },
      { surface: "wire/intake-session", path: "headerCandidates[].cells[]", origin: "captured-hr-value" },

      { surface: "wire/intake-session", path: "manifest.validRows[].parsedInput", origin: "captured-hr-value" },
      { surface: "wire/intake-session", path: "rerun.diff.added[].parsedInput", origin: "captured-hr-value" },
      { surface: "wire/intake-session", path: "rerun.diff.changes[].now", origin: "captured-hr-value" },
      { surface: "wire/intake-session", path: "rerun.diff.changes[].was", origin: "captured-hr-value" },
      { surface: "wire/intake-session", path: "rerun.diff.removed[].parsedInput", origin: "captured-hr-value" },
      { surface: "wire/intake-session", path: "sheet", origin: "captured-hr-value" },
      { surface: "wire/intake-session", path: "sheets[]", origin: "captured-hr-value" },
      { surface: "wire/intake-session", path: "sourceName", origin: "captured-hr-value" },
      { surface: "wire/intake-session", path: "workbookSource.libraryId", origin: "repository-authored" },
      { surface: "wire/intake-session", path: "targets[].label", origin: "repository-authored" },
      { surface: "wire/intake-session", path: "validation.rejected[].column.header", origin: "captured-hr-value" },
      { surface: "wire/intake-session", path: "validation.rejected[].issues[].code", origin: "repository-authored" },
      { surface: "wire/intake-session", path: "validation.rejected[].issues[].message", origin: "repository-authored" },
      { surface: "wire/intake-session", path: "validation.rejected[].issues[].path[]", origin: "repository-authored" },
      { surface: "wire/intake-session", path: "validation.rejected[].path[]", origin: "repository-authored" },
      { surface: "wire/intake-session", path: "validation.rejected[].reason", origin: "repository-authored" },
    ],
  },
};
