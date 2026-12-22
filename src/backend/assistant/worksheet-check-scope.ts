import type { z } from "zod";
import { ASSISTANT_WORKSHEET_ROWS_MAX, type AssistantM1RequestSchema, type AssistantWorksheetScope } from "../../models/dashboard/assistant.js";
import type { WorkbookLibraryEntry } from "../../models/dashboard/workbook-library.js";
import { EidSchema } from "../../rules/identity/ids.js";
import { WorkbookLibraryError } from "../workbooks/workbook-library-error.js";
import type { WorkbookLibraryService } from "../workbooks/workbook-library-service.js";
import { normalizeCheckText, selectCheckWorkbook, WORKBOOK_NOT_FOUND, worksheetRowPosition } from "./check-workbook.js";
import { describesRows, namedCheckIntent, UNCLEAR_CHECK, type NamedCheckIntent } from "./worksheet-check-intent.js";

export const CHECK_SCOPE_CHANGED = "The workbook or this request changed after you pressed Send, so I checked nothing. Ask again to check the current content.";
const UNREADABLE = "I couldn't read a mapped Employee ID column in that worksheet.";

export type CheckLibrary = Pick<WorkbookLibraryService, "catalog" | "createReferenceCapture" | "read" | "create">;
type Sheet = ReturnType<CheckLibrary["read"]>["workbook"]["sheets"][number];
type Cell = ReturnType<ReturnType<CheckLibrary["createReferenceCapture"]>>["rows"][number]["matches"][number]["values"][string];

export type WorksheetSourceRow = Readonly<{ position: string; sheetId: string; rowId: string }>;
export type CheckSubject = Readonly<{ eid: string; rows: readonly WorksheetSourceRow[] }>;
export type CheckSubjects = Readonly<{ subjects: readonly CheckSubject[]; invalid: readonly WorksheetSourceRow[];
  sourceRows: number; worksheet: number; worksheetName: string; workbookName: string }>;

function selectWorksheet(workbook: WorkbookLibraryEntry, requested: number | undefined) {
  const count = workbook.worksheets.length, index = (requested ?? 1) - 1;
  if (requested === undefined && count > 1) return `This workbook has ${String(count)} worksheets. Ask again with the worksheet number, such as "worksheet 2".`;
  if (index < 0 || index >= count) return `This workbook has ${String(count)} worksheets and no worksheet ${String(index + 1)}.`;
  return { id: workbook.worksheets[index].id };
}

function cellText(value: Cell | undefined): string {
  if (value === null || value === undefined) return "";
  return typeof value === "object" ? value.value.slice(0, 10) : normalizeCheckText(String(value));
}

function filterField(sheet: Sheet, header: string): string | undefined {
  const fields = (sheet.columnBindings ?? []).flatMap(binding => binding.fieldId !== null && binding.basis !== "unmapped"
    && normalizeCheckText(binding.sourceHeader) === header ? [binding.fieldId] : []);
  return fields.length === 1 ? fields[0] : undefined;
}

function worksheetRows(library: CheckLibrary, entry: WorkbookLibraryEntry, sheetId: string, field?: string) {
  return library.createReferenceCapture()({ kind: "selected-source", typeId: entry.type.id, keyFieldId: "eid",
    fields: [...new Set(["eid", ...(field === undefined ? [] : [field])])], writableFields: [], mode: "all", keys: [],
    libraryId: entry.libraryId, sheetId, expectedVersion: entry.version }).rows.map(row => row.matches[0]);
}

function namedRowIds(library: CheckLibrary, workbook: WorkbookLibraryEntry, sheetId: string, filter: NamedCheckIntent["filter"]): readonly string[] | string {
  const sheet = library.read(workbook.libraryId).workbook.sheets.find(candidate => candidate.id === sheetId);
  if (sheet === undefined) return CHECK_SCOPE_CHANGED;
  const field = filter === undefined ? undefined : filterField(sheet, filter.header);
  if (filter !== undefined && field === undefined) return "I couldn't find one mapped column with that header in the worksheet. Ask again with a mapped column header.";
  return worksheetRows(library, workbook, sheetId, field)
    .filter(row => filter === undefined || field === undefined || cellText(row.values[field]) === filter.value).map(row => row.rowId);
}

export function namedCheckScope(library: CheckLibrary, intent: NamedCheckIntent): AssistantWorksheetScope | string {
  const workbook = selectCheckWorkbook(library.catalog(), intent.title);
  if (typeof workbook === "string") return workbook === WORKBOOK_NOT_FOUND && describesRows(intent) ? UNCLEAR_CHECK : workbook;
  const sheet = selectWorksheet(workbook, intent.worksheet);
  if (typeof sheet === "string") return sheet;
  try {
    const rowIds = namedRowIds(library, workbook, sheet.id, intent.filter);
    if (typeof rowIds === "string") return rowIds;
    if (rowIds.length === 0) return "No rows in that worksheet match, so there is nothing to check.";
    if (rowIds.length > ASSISTANT_WORKSHEET_ROWS_MAX) return `That names ${String(rowIds.length)} rows and a check can read up to ${String(ASSISTANT_WORKSHEET_ROWS_MAX)}.`;
    return { kind: intent.filter === undefined ? "sheet" : "filtered", libraryId: workbook.libraryId, sheetId: sheet.id, version: workbook.version, rowIds: [...rowIds] };
  } catch (error) {
    if (error instanceof WorkbookLibraryError) return UNREADABLE;
    throw error;
  }
}

type CheckRequest = z.output<typeof AssistantM1RequestSchema>;
export function captureNamedCheck(library: (() => CheckLibrary) | undefined, request: CheckRequest): CheckRequest {
  const intent = library === undefined ? undefined : namedCheckIntent(request.message);
  if (library === undefined || intent === undefined || intent === "unclear") return request;
  const { worksheet: _displayed, ...named } = request, scope = namedCheckScope(library(), intent);
  return { ...named, ...(typeof scope === "string" ? {} : { worksheet: scope }) };
}

export function currentCheckScope(library: CheckLibrary, scope: AssistantWorksheetScope): WorkbookLibraryEntry | undefined {
  const entry = library.catalog().find(candidate => candidate.libraryId === scope.libraryId);
  return entry === undefined || entry.state.removed || entry.version !== scope.version ? undefined : entry;
}

export function readCheckScope(library: CheckLibrary, scope: AssistantWorksheetScope): CheckSubjects | string {
  const entry = currentCheckScope(library, scope);
  const index = entry?.worksheets.findIndex(sheet => sheet.id === scope.sheetId) ?? -1;
  if (entry === undefined || index === -1) return CHECK_SCOPE_CHANGED;
  const selected = new Set(scope.rowIds), byEid = new Map<string, WorksheetSourceRow[]>(), invalid: WorksheetSourceRow[] = [];
  try {
    for (const [offset, match] of worksheetRows(library, entry, scope.sheetId).entries()) {
      if (!selected.delete(match.rowId)) continue;
      const row = { position: worksheetRowPosition(index + 1, offset + 1), sheetId: match.sheetId, rowId: match.rowId };
      const eid = EidSchema.safeParse(cellText(match.values.eid));
      if (!eid.success) invalid.push(row);
      else byEid.set(eid.data, [...byEid.get(eid.data) ?? [], row]);
    }
  } catch (error) {
    if (error instanceof WorkbookLibraryError) return error.code === "WORKBOOK_VERSION_CONFLICT" ? CHECK_SCOPE_CHANGED : UNREADABLE;
    throw error;
  }
  if (selected.size > 0) return CHECK_SCOPE_CHANGED;
  return { subjects: [...byEid].map(([eid, rows]) => ({ eid, rows })), invalid, sourceRows: scope.rowIds.length,
    worksheet: index + 1, worksheetName: entry.worksheets[index].name, workbookName: entry.name };
}
