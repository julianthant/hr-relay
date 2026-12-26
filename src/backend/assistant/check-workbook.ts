import type { WorkbookLibraryEntry } from "../../models/dashboard/workbook-library.js";
import { collapseWhitespace } from "../../models/fields/cell-coercion.js";

export const WORKBOOK_CHANGED = "The workbook changed while I was preparing the cross-check. Ask again to check the current content.";
export const WORKBOOK_NOT_FOUND = "I could not find that workbook in the Spreadsheets library.";
export const normalizeCheckText = (value: string) => collapseWhitespace(value).toLowerCase();
export const worksheetRowPosition = (sheet: number, row: number) => `worksheet ${String(sheet)} data row ${String(row)}`;

export function selectCheckWorkbook(catalog: readonly WorkbookLibraryEntry[], title: string): WorkbookLibraryEntry | string {
  const matches = catalog.filter(entry => !entry.state.removed && normalizeCheckText(entry.name) === title);
  if (matches.length !== 1) return matches.length === 0
    ? WORKBOOK_NOT_FOUND
    : "More than one library workbook has that name. Use a unique workbook name to check it.";
  return matches[0];
}

export function currentCheckWorkbook(entry: WorkbookLibraryEntry | undefined, selected: WorkbookLibraryEntry) {
  return entry === undefined || entry.state.removed || entry.version !== selected.version || entry.state.revision !== selected.state.revision ? undefined : entry;
}
