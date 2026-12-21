import { WorkbookCompatibilitySchema } from "../../../../src/models/dashboard/workbook-library.js";
import { vi } from "vitest";
import { createSpreadsheetWiringAdapter } from "../../../../src/dashboard/state/spreadsheet-wiring-adapter.js";
import { newEditableWorkbook } from "../../../../src/dashboard/surfaces/spreadsheets/spreadsheet-editor-model.js";
import type { WorkbookLibraryQueries } from "../../../../src/dashboard/client/queries/workbook-library-queries.js";
import { EditableWorkbookSchema, SavedWorkbookSchema, WorkbookSaveStateSchema, type SavedWorkbook, type WorkbookSummary } from "../../../../src/models/dashboard/workbooks.js";
import type { EditableWorkbook } from "../../../../src/rules/spreadsheets/workbook-io.js";

export const book = () => ({ ...newEditableWorkbook(), libraryId: 'saved' });
export const saved = (version = 3, workbook: EditableWorkbook & { libraryId: string } = book()): SavedWorkbook => SavedWorkbookSchema.parse({
  libraryId: workbook.libraryId, version, createdAt: '2026-10-01T00:00:00Z', savedAt: '2026-10-15T00:00:00Z', workbook
});

export function savedFromPayload(version: number, payload: unknown): SavedWorkbook {
  const workbook = EditableWorkbookSchema.parse(payload);
  const { libraryId } = workbook;
  if (libraryId === undefined) throw new Error('Saved workbook fixture requires libraryId');
  return saved(version, { ...workbook, libraryId });
}
export const summaryOf = (record: SavedWorkbook): WorkbookSummary => ({ libraryId: record.libraryId, name: record.workbook.name, typeId: 'general', version: record.version, createdAt: record.createdAt, savedAt: record.savedAt,
  rowCount: record.workbook.sheets.reduce((count, sheet) => count + sheet.rows.length - (sheet.headerRow ?? 1), 0),
  sheets: record.workbook.sheets.map(sheet => ({ name: sheet.name, headerRow: sheet.sourceHeaderRow ?? sheet.headerRow ?? 1, columns: sheet.rows[(sheet.headerRow ?? 1) - 1].cells.map(cell => String(cell.value ?? '')),
    ...(sheet.columnBindings === undefined ? {} : { columnBindings: sheet.columnBindings }) })) });
export function setup() {
  const client = {
    workbookClone: vi.fn<WorkbookLibraryQueries['workbookClone']>(async () => { throw new Error('Unexpected workbookClone call'); }),
    workbookImport: vi.fn<WorkbookLibraryQueries['workbookImport']>(async () => { throw new Error('Unexpected workbookImport call'); }),
    workbookCompatibility: vi.fn<WorkbookLibraryQueries['workbookCompatibility']>(async () => WorkbookCompatibilitySchema.parse({ workflows: [], libraries: [
      { libraryId: 'saved', version: 3, sheets: [{ sheetId: 'sheet', sheetName: 'People', mappings: [], workflows: [] }] },
    ] })),
    workbookList: vi.fn(async () => [summaryOf(saved())]),
    workbookOpen: vi.fn(async () => saved()),
    workbookSaveState: vi.fn<WorkbookLibraryQueries['workbookSaveState']>(async requestedId => {
      const { libraryId, version, createdAt } = saved();
      if (requestedId !== libraryId) throw new Error('Workbook not found');
      return WorkbookSaveStateSchema.parse({ libraryId, version, createdAt, hasQueuedOperation: false });
    }),
    workbookCreate: vi.fn(async (workbook: unknown) => saved(1, { ...EditableWorkbookSchema.parse(workbook), libraryId: 'generated' })),
    workbookSave: vi.fn<WorkbookLibraryQueries['workbookSave']>(async (_id, version, workbook) => savedFromPayload(version + 1, workbook)),
    workbookCatalog: vi.fn<WorkbookLibraryQueries['workbookCatalog']>(async () => []),
    workbookTypes: vi.fn<WorkbookLibraryQueries['workbookTypes']>(async () => []),
    workbookPutType: vi.fn<WorkbookLibraryQueries['workbookPutType']>(),
    workbookLibraryAction: vi.fn<WorkbookLibraryQueries['workbookLibraryAction']>(),
    workbookLibraryActionStatus: vi.fn<WorkbookLibraryQueries['workbookLibraryActionStatus']>(),
    workbookCopyMapping: vi.fn<WorkbookLibraryQueries['workbookCopyMapping']>(),
  } satisfies WorkbookLibraryQueries;
  return { client, adapter: createSpreadsheetWiringAdapter(client) };
}
