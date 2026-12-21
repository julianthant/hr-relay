import type { UploadRunSurface } from "../../../models/workflow/ingress.js";
import type { useRunStartSpreadsheets } from "./run-start-spreadsheets-model.js";

export const PDF_ROSTER_FIELD = "rosterMode";
type PdfRosterMode = "saved" | "none";
type Picks = Readonly<Record<string, string | boolean>>;
type Spreadsheets = ReturnType<typeof useRunStartSpreadsheets>;

export const PDF_ROSTER_OPTIONS: readonly Readonly<{ value: PdfRosterMode; label: string }>[] = Object.freeze([
  Object.freeze({ value: "saved", label: "Saved roster" }),
  Object.freeze({ value: "none", label: "No roster" }),
]);

export const PDF_ROSTER_DESCRIPTIONS: Readonly<Record<PdfRosterMode, string>> = Object.freeze({
  saved: "Match names to the roster spreadsheet you add below.",
  none: "Keep names as read. No spreadsheet is used.",
});

function rosterOffered(surface: UploadRunSurface | undefined): boolean {
  const input = surface?.pdfInput;
  return input !== undefined && "documentField" in input && input.fixed[PDF_ROSTER_FIELD] === "saved";
}

export function pdfRosterMode(surface: UploadRunSurface | undefined, picks: Picks): PdfRosterMode | null {
  if (!rosterOffered(surface)) return null;
  return picks[PDF_ROSTER_FIELD] === "none" ? "none" : "saved";
}

export function pdfRosterValues(surface: UploadRunSurface, picks: Picks): Readonly<Record<string, PdfRosterMode>> {
  const mode = pdfRosterMode(surface, picks);
  return mode === null ? {} : { [PDF_ROSTER_FIELD]: mode };
}

export function restoredRosterPick(surface: UploadRunSurface, record: Readonly<Record<string, unknown>>): Readonly<Record<string, PdfRosterMode>> | null {
  if (!rosterOffered(surface)) return {};
  const value = record[PDF_ROSTER_FIELD];
  return value === "saved" || value === "none" ? { [PDF_ROSTER_FIELD]: value } : null;
}

export function rosterlessSpreadsheets(spreadsheets: Spreadsheets): Spreadsheets {
  const requiredTypes: string[] = [];
  return { ...spreadsheets, workbookReference: undefined, requiredTypes, referenceId: undefined, compatibilityMissing: false,
    referenceSources: [], worksheetSources: [] };
}
