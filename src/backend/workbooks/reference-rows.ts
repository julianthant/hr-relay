import type { z } from "zod";
import { encodeWorkbookCellValue, RunWorkbookReferenceSchema, type RunWorkbookReference, type SavedWorkbook, type WorkbookReferenceRequestSchema, type WorkbookReferenceSnapshotSchema } from "../../models/dashboard/workbooks.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { workbookKey } from "./master-changes.js";
import { WorkbookLibraryError } from "./workbook-library-error.js";
import type { WorkbookLibraryRepository } from "./workbook-library-service.js";

type Sheet = SavedWorkbook["workbook"]["sheets"][number];
type Match = { sheet: Sheet; row: Sheet["rows"][number]; rowNumber: number };
type Snapshot = z.infer<typeof WorkbookReferenceSnapshotSchema>;
type SnapshotRow = Snapshot["rows"][number];

export type ReferenceRowsOptions = Readonly<{
  workbook: SavedWorkbook["workbook"];
  request: Pick<z.infer<typeof WorkbookReferenceRequestSchema>, "sheetId" | "keys" | "fields">;
  snapshot: Snapshot;
  mode: "current" | "retained";
  normalizeKey: (key: string) => string;
  lookupKeyField?: string;
}>;

function corrupt(): never {
  throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
}

export function projectCarriedKeyedReference({ request, snapshot }: RunWorkbookReference) {
  const worksheet = snapshot.worksheets[0];
  if ("mode" in request || worksheet === undefined || snapshot.worksheets.length !== 1)
    throw new WorkbookLibraryError("WORKBOOK_VERSION_CONFLICT");
  const { typeId, keys, fields, selectedRow } = request;
  if (fields.some(field => !snapshot.type.fields.includes(field))) corrupt();
  const reference = RunWorkbookReferenceSchema.safeParse({ snapshot, request: { typeId, libraryId: snapshot.libraryId, sheetId: worksheet.sheetId,
    expectedVersion: snapshot.version, keys, fields, ...selectedRow === undefined ? {} : { selectedRow } } });
  if (!reference.success) throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT", { cause: reference.error });
  return reference.data;
}

function fieldColumns(sheet: Sheet) {
  const columns = new Map<string, number[]>();
  sheet.columnBindings?.forEach(({ fieldId, basis }, index) => {
    if (fieldId === null || basis === "unmapped") return;
    columns.set(fieldId, [...columns.get(fieldId) ?? [], index]);
  });
  return columns;
}

function indexRows(sheet: Sheet, keyColumns: readonly number[], normalizeKey: (key: string) => string) {
  const byKey = new Map<string, Match[]>(), byId = new Map<string, Match>();
  for (let index = sheet.headerRow ?? 1; index < sheet.rows.length; index++) {
    const row = sheet.rows[index], match = { sheet, row, rowNumber: index + 1 };
    byId.set(row.id, match);
    for (const key of new Set(keyColumns.map(column => workbookKey(row.cells[column]?.value)))) {
      if (key === undefined) continue;
      const matches = byKey.get(normalizeKey(key)) ?? [];
      if (!matches.includes(match)) byKey.set(normalizeKey(key), [...matches, match]);
    }
  }
  return { byKey, byId };
}

function assertRetainedMatches(snapshot: Snapshot, byId: ReadonlyMap<string, Match>, keyed: boolean, project: (match: Match) => SnapshotRow["matches"][number]) {
  for (const row of snapshot.rows) {
    const seen = new Set<Match>();
    for (const saved of row.matches) {
      const match = byId.get(saved.rowId);
      if (match === undefined || match.sheet.id !== saved.sheetId || !keyed || seen.has(match)
        || canonicalJsonStringify(project(match)) !== canonicalJsonStringify(saved)) corrupt();
      seen.add(match);
    }
  }
}

export function readReferenceRows({ workbook, request, snapshot, mode, normalizeKey, lookupKeyField }: ReferenceRowsOptions) {
  const keyField = snapshot.type.keyFieldId;
  if (keyField === null) throw new WorkbookLibraryError("WORKBOOK_VERSION_CONFLICT");
  const sheet = workbook.sheets.find(item => item.id === request.sheetId);
  if (sheet === undefined || sheet.name !== snapshot.worksheets[0]?.name) corrupt();
  const columns = fieldColumns(sheet);
  const { byKey, byId } = indexRows(sheet, columns.get(lookupKeyField ?? keyField) ?? [], normalizeKey);
  const projectMatch = ({ row }: Match): SnapshotRow["matches"][number] => ({
    sheetId: sheet.id, rowId: row.id, values: Object.fromEntries(request.fields.map(field => {
      const indexes = columns.get(field);
      const cell = indexes?.length === 1 ? row.cells[indexes[0]] : undefined;
      return [field, cell === undefined ? corrupt() : encodeWorkbookCellValue(cell.value)];
    })),
  });
  const matchesFor = (key: string): readonly Match[] => byKey.get(normalizeKey(key)) ?? [];
  const captured = new Map<string, SnapshotRow>(mode === "retained" ? snapshot.rows.map(row => [row.key, row]) : []);
  const readRows = (keys: readonly string[]): SnapshotRow[] => keys.map(key => {
    const saved = captured.get(key);
    if (saved !== undefined) return saved;
    const matches = matchesFor(key).map(projectMatch);
    return { key, state: matches.length === 0 ? "missing" : matches.length === 1 ? "matched" : "ambiguous", matches };
  });
  if (mode === "retained") assertRetainedMatches(snapshot, byId, columns.has(keyField), projectMatch);
  else if (canonicalJsonStringify(readRows(request.keys)) !== canonicalJsonStringify(snapshot.rows)) corrupt();
  return { readRows, matchesFor };
}

export function readWorkbookAtRevision(repository: WorkbookLibraryRepository, libraryId: string, revision: number) {
  const current = repository.read(libraryId);
  if (current === undefined || repository.libraryState(libraryId).removed) throw new WorkbookLibraryError("WORKBOOK_NOT_FOUND");
  if (current.version < revision) throw new WorkbookLibraryError("WORKBOOK_VERSION_CONFLICT");
  return { current, changed: current.version > revision };
}
