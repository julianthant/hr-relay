import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import { WorkbookActiveSelectionSchema, type WorkbookLibraryEntry } from "../../../models/dashboard/workbook-library.js";
import type { ReferenceSelection } from "./run-launch-draft-model.js";

export const MISSING_REFERENCE_REASON = "Add a reference spreadsheet first.";
const MISSING_REFERENCE_TEXT = ERROR_CATALOG.WORKBOOK_REFERENCE_MISSING.text;

type ReferenceSource = Readonly<{ libraryId: string; version: number; sheetId: string }>;

interface WorkbookReferenceOptions {
  readonly requiredTypes: readonly string[];
  readonly catalog: readonly WorkbookLibraryEntry[];
  readonly selections: Readonly<Record<string, ReferenceSelection>>;
  readonly submissionCount: number;
  readonly eligibleSources: readonly ReferenceSource[];
  readonly selectedRows?: { typeId: string; rows: readonly { sheetId: string; rowId: string }[] } | undefined;
  readonly checks?: { typeId: string; picks: readonly ReferenceSource[] } | undefined;
}

function invalidWorkbook(): Error {
  return new Error(ERROR_CATALOG.WORKBOOK_INVALID.text);
}

function localEntry(catalog: readonly WorkbookLibraryEntry[], libraryId: string): WorkbookLibraryEntry | undefined {
  const entry = catalog.find(candidate => candidate.libraryId === libraryId);
  return !entry || entry.state.removed || entry.state.origin.kind !== "local" ? undefined : entry;
}

function eligible(sources: readonly ReferenceSource[], libraryId: string, version: number, sheetId: string): boolean {
  return sources.some(source => source.libraryId === libraryId && source.version === version && source.sheetId === sheetId);
}

function checkEntries({ catalog, eligibleSources, checks }: WorkbookReferenceOptions, index: number) {
  return (checks?.picks ?? []).map(pick => {
    const entry = localEntry(catalog, pick.libraryId);
    if (!entry || entry.version !== pick.version || !eligible(eligibleSources, pick.libraryId, entry.version, pick.sheetId)) throw invalidWorkbook();
    return WorkbookActiveSelectionSchema.parse({ typeId: checks?.typeId, entry: index + 1, libraryId: entry.libraryId, sheetId: pick.sheetId, expectedVersion: entry.version });
  });
}

function requiredEntries(options: WorkbookReferenceOptions, typeId: string, index: number) {
  const { catalog, selections, eligibleSources, selectedRows } = options;
  const selection = selections[typeId];
  if (selection === undefined) throw new Error(ERROR_CATALOG.WORKBOOK_REFERENCE_MISSING.text);
  const entry = localEntry(catalog, selection.libraryId);
  if (!entry || selection.version !== undefined && selection.version !== entry.version) throw invalidWorkbook();
  const expectedVersion = selection.version ?? entry.version;
  const row = selectedRows?.typeId === typeId ? selectedRows.rows[index] : undefined;
  if (selection.sheetIds.length === 0 || row !== undefined && !selection.sheetIds.includes(row.sheetId)
    || !selection.sheetIds.every(sheetId => eligible(eligibleSources, selection.libraryId, expectedVersion, sheetId))) throw invalidWorkbook();
  return selection.sheetIds.map(sheetId => WorkbookActiveSelectionSchema.parse({ entry: index + 1, libraryId: entry.libraryId, sheetId, expectedVersion,
    ...(row?.sheetId === sheetId ? { selectedRow: { sheetId, rowId: row.rowId } } : {}) }));
}

export function launchWorkbookReferences(options: WorkbookReferenceOptions) {
  const { requiredTypes, selections, submissionCount, selectedRows } = options;
  if (requiredTypes.some(typeId => selections[typeId] === undefined)) throw new Error(MISSING_REFERENCE_TEXT);
  if (requiredTypes.length > 1 || selectedRows !== undefined && (selectedRows.rows.length !== submissionCount || !requiredTypes.includes(selectedRows.typeId))) throw invalidWorkbook();
  return Array.from({ length: submissionCount }, (_, index) => [...requiredTypes.flatMap(typeId => requiredEntries(options, typeId, index)), ...checkEntries(options, index)]).flat();
}
