import { WorkbookReferenceSnapshotSchema, encodeWorkbookCellValue, type SavedWorkbook } from "../../models/dashboard/workbooks.js";
import { workbookFieldCoverage, type WorkbookActiveSnapshotRequestSchema } from "../../models/dashboard/workbook-library.js";
import type { z } from "zod";
import { deepFreeze } from "../../rules/validation/immutability.js";
import { WorkbookLibraryError } from "./workbook-library-error.js";
import { workbookKey } from "./master-changes.js";
import { MAX_SELECTED_WORKBOOK_SOURCES, MAX_WORKBOOK_GRID_CELLS, MAX_WORKBOOK_POPULATED_CELLS, populatedSpreadsheetValue } from "../../rules/spreadsheets/workbook-size.js";
import type { WorkbookLibraryRepository } from "./workbook-library-service.js";

type Request = z.infer<typeof WorkbookActiveSnapshotRequestSchema>;
type SelectedSheet = SavedWorkbook["workbook"]["sheets"][number];
type Source = {
  name: string;
  currentVersion: number;
  sheet: SelectedSheet;
  indexes: Map<string, Map<string, SelectedSheet["rows"][number][]>>;
};

function populatedCount(sheet: SelectedSheet) {
  let count = 0;
  for (const row of sheet.rows) for (const cell of row.cells) if (populatedSpreadsheetValue(cell.value)) count++;
  return count;
}

export function referenceCapture(repository: WorkbookLibraryRepository) {
  const sources = new Map<string, Source>();
  const readEntry = (libraryId: string) => {
    const entry = repository.catalog().find(candidate => candidate.libraryId === libraryId);
    if (entry === undefined || entry.state.origin.kind !== "local" || entry.state.removed) throw new WorkbookLibraryError("WORKBOOK_NOT_FOUND");
    return entry;
  };
  let populatedCells = 0, gridCells = 0;
  return (request: Request) => {
    const identity = JSON.stringify([request.libraryId, request.sheetId]);
    let source = sources.get(identity);
    let selectedPopulatedCells = 0, selectedGridCells = 0;
    if (source === undefined) {
      const entry = readEntry(request.libraryId);
      const current = repository.read(request.libraryId);
      if (current === undefined) throw new WorkbookLibraryError("WORKBOOK_NOT_FOUND");
      if (current.version !== request.expectedVersion || entry.version !== current.version)
        throw new WorkbookLibraryError("WORKBOOK_VERSION_CONFLICT");
      const sheet = current.workbook.sheets.find(candidate => candidate.id === request.sheetId);
      if (sheet === undefined) throw new WorkbookLibraryError("WORKBOOK_INVALID");
      selectedPopulatedCells = populatedCount(sheet);
      selectedGridCells = sheet.rows.length * sheet.width;
      if (sources.size >= MAX_SELECTED_WORKBOOK_SOURCES || populatedCells + selectedPopulatedCells > MAX_WORKBOOK_POPULATED_CELLS
        || gridCells + selectedGridCells > MAX_WORKBOOK_GRID_CELLS) throw new WorkbookLibraryError("WORKBOOK_CAPTURE_LIMIT_EXCEEDED");
      source = { name: entry.name, currentVersion: current.version, sheet, indexes: new Map() };
    }
    const snapshot = snapshotOf(source, request);
    if (!sources.has(identity)) {
      sources.set(identity, source);
      populatedCells += selectedPopulatedCells;
      gridCells += selectedGridCells;
    }
    return snapshot;
  };
}

function rowsByKey(source: Source, keyFieldId: string) {
  const { sheet } = source;
  let keyIndex = source.indexes.get(keyFieldId);
  if (keyIndex === undefined) {
    keyIndex = new Map();
    const keyColumns = sheet.columnBindings?.flatMap((binding, index) =>
      binding.fieldId === keyFieldId && binding.basis !== "unmapped" ? [index] : []) ?? [];
    for (let index = sheet.headerRow ?? 1; index < sheet.rows.length; index++) {
      const row = sheet.rows[index];
      for (const key of new Set(keyColumns.map(column => workbookKey(row.cells[column]?.value)).filter((key): key is string => key !== undefined))) {
        const matches = keyIndex.get(key);
        const group = matches ?? [];
        group.push(row);
        keyIndex.set(key, group);
      }
    }
    source.indexes.set(keyFieldId, keyIndex);
  }
  return keyIndex;
}

function mappedFieldIds(sheet: SelectedSheet) {
  return (sheet.columnBindings ?? []).flatMap(binding =>
    binding.fieldId !== null && binding.basis !== "unmapped" ? [binding.fieldId] : []);
}

function snapshotOf(source: Source, request: Request) {
  const { sheet } = source;
  if (source.currentVersion !== request.expectedVersion) throw new WorkbookLibraryError("WORKBOOK_VERSION_CONFLICT");
  const mapped = mappedFieldIds(sheet), coverage = workbookFieldCoverage(request.fields, mapped);
  const keyColumns = mapped.filter(field => field === request.keyFieldId).length;
  if (coverage.reasonCode === "WORKBOOK_FIELDS_MISSING" || keyColumns === 0) throw new WorkbookLibraryError("WORKBOOK_FIELDS_MISSING");
  if (coverage.reasonCode === "WORKBOOK_FIELDS_DUPLICATE" || keyColumns > 1) throw new WorkbookLibraryError("WORKBOOK_FIELDS_DUPLICATE");
  const optional = (request.optionalFields ?? []).filter(field => !request.fields.includes(field));
  if (optional.some(field => mapped.filter(value => value === field).length > 1)) throw new WorkbookLibraryError("WORKBOOK_FIELDS_DUPLICATE");
  const fields = [...request.fields, ...optional.filter(field => mapped.includes(field))];
  const columns = fields.map(field => ({ field,
    column: sheet.columnBindings?.findIndex(binding => binding.fieldId === field && binding.basis !== "unmapped") ?? -1 }));
  const values = (row: typeof sheet.rows[number]) => Object.fromEntries(columns.map(({ field, column }) => {
    const cell = row.cells[column];
    if (cell === undefined) throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
    return [field, encodeWorkbookCellValue(cell.value)];
  }));
  let rows: z.infer<typeof WorkbookReferenceSnapshotSchema>["rows"];
  if (request.mode === "all") {
    rows = sheet.rows.slice(sheet.headerRow ?? 1).map(row => ({ key: `${sheet.id}#${row.id}`, state: "matched",
      matches: [{ sheetId: sheet.id, rowId: row.id, values: values(row) }] }));
  } else {
    const indexedRows = rowsByKey(source, request.keyFieldId);
    rows = request.keys.map(key => {
      const found = (indexedRows.get(key) ?? []).map(row => ({ sheetId: sheet.id, rowId: row.id, values: values(row) }));
      return { key, state: found.length === 0 ? "missing" : found.length === 1 ? "matched" : "ambiguous", matches: found };
    });
  }
  if (request.selectedRow !== undefined && rows.flatMap(row => row.matches).filter(match =>
    match.sheetId === request.selectedRow?.sheetId && match.rowId === request.selectedRow?.rowId).length !== 1)
    throw new WorkbookLibraryError("WORKBOOK_INVALID");
  return deepFreeze(WorkbookReferenceSnapshotSchema.parse({ libraryId: request.libraryId, version: source.currentVersion,
    worksheets: [{ sheetId: sheet.id, name: sheet.name }],
    type: { id: request.typeId, name: source.name, keyFieldId: request.keyFieldId,
      fields, defaultWorkbookId: null }, rows }));
}
