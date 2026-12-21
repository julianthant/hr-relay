import type { UploadRunSurface } from "../../../models/workflow/ingress.js";
import type { RerunValuesSnapshot } from "../../../models/dashboard/rerun-values.js";
import { WorkbookActiveSelectionSchema } from "../../../models/dashboard/workbook-library.js";
import { StandaloneOcrCanonicalValue } from "../../../models/workflows/standalone-ocr/canonical-value.js";
import type { LaunchDraft, ReferenceSelection } from "./run-launch-draft-model.js";
import { localLibraries, type useRunStartSpreadsheets } from "./run-start-spreadsheets-model.js";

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

export function hasPdfRosterChoice(surface: UploadRunSurface | undefined): boolean {
  const input = surface?.pdfInput;
  return input !== undefined && "documentField" in input && input.fixed[PDF_ROSTER_FIELD] === "saved";
}

export function pdfRosterMode(surface: UploadRunSurface | undefined, picks: Picks): PdfRosterMode | null {
  if (!hasPdfRosterChoice(surface)) return null;
  return picks[PDF_ROSTER_FIELD] === "none" ? "none" : "saved";
}

export function pdfRosterValues(surface: UploadRunSurface, picks: Picks): Readonly<Record<string, PdfRosterMode>> {
  const mode = pdfRosterMode(surface, picks);
  return mode === null ? {} : { [PDF_ROSTER_FIELD]: mode };
}

function isObjectRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function restoredRosterPick(surface: UploadRunSurface, record: Readonly<Record<string, unknown>>): Readonly<Record<string, PdfRosterMode>> | null {
  if (!hasPdfRosterChoice(surface)) return {};
  const value = record[PDF_ROSTER_FIELD];
  return value === "saved" || value === "none" ? { [PDF_ROSTER_FIELD]: value } : null;
}

export function rerunRosterMode(surface: UploadRunSurface | undefined, snapshot: RerunValuesSnapshot | null): PdfRosterMode | null {
  if (snapshot === null || snapshot.sourceInput.state === "unavailable" || surface === undefined) return null;
  const input = snapshot.sourceInput.value;
  return isObjectRecord(input) ? restoredRosterPick(surface, input)?.[PDF_ROSTER_FIELD] ?? null : null;
}

export function hasCompletedOcrSource(snapshot: RerunValuesSnapshot): boolean {
  if (snapshot.sourceInput.state !== "available" || snapshot.retainedSteps !== undefined) return false;
  const source = StandaloneOcrCanonicalValue.safeParse(snapshot.sourceInput.value).data;
  return source !== undefined && source.roster === null && source.rosterChoice === "not-required";
}

type SourcePicks = NonNullable<RerunValuesSnapshot["spreadsheets"]>;

function activeRosterVersion({ library }: Spreadsheets, libraryId: string): number | undefined {
  if (library.catalogLoading || library.catalogRefreshing || library.catalogError || library.compatibility === undefined) return undefined;
  return localLibraries(library.catalog).find(entry => entry.libraryId === libraryId)?.version;
}

export function pickSavedRoster(spreadsheets: Spreadsheets, libraryId: string, sheetIds: readonly string[]): ReferenceSelection | undefined {
  const version = activeRosterVersion(spreadsheets, libraryId);
  if (version === undefined || spreadsheets.compatibilityMissing || sheetIds.length === 0) return undefined;
  const eligibleIds = spreadsheets.worksheetSources.filter(source =>
    source.libraryId === libraryId && source.version === version && sheetIds.includes(source.sheetId)).map(source => source.sheetId);
  if (eligibleIds.length !== sheetIds.length) return undefined;
  return { libraryId, sheetIds: eligibleIds, version };
}

export function currentSavedRoster(spreadsheets: Spreadsheets, selection: ReferenceSelection | undefined): boolean {
  return selection?.version !== undefined && pickSavedRoster(spreadsheets, selection.libraryId, selection.sheetIds)?.version === selection.version;
}

function savedRosterReferences(picks: SourcePicks, selection: ReferenceSelection, spreadsheets: Spreadsheets) {
  if (picks.length === 0 || picks.length !== selection.sheetIds.length || new Set(selection.sheetIds).size !== picks.length) return null;
  const version = activeRosterVersion(spreadsheets, selection.libraryId);
  if (version === undefined) return null;
  const { referenceId, worksheetSources } = spreadsheets;
  const references = [];
  for (const [index, pick] of picks.entries()) {
    if (pick.typeId !== referenceId || pick.libraryId !== selection.libraryId || pick.sheetId !== selection.sheetIds[index]
      || !("version" in pick) || pick.version !== version
      || !worksheetSources.some(source => source.libraryId === pick.libraryId && source.version === version && source.sheetId === pick.sheetId)) return null;
    const parsed = WorkbookActiveSelectionSchema.safeParse({
      entry: 1, typeId: pick.typeId, libraryId: pick.libraryId, sheetId: pick.sheetId, expectedVersion: pick.version,
    });
    if (!parsed.success) return null;
    references.push(parsed.data);
  }
  return references;
}

export function rerunRosterReferences(
  snapshot: RerunValuesSnapshot | null, mode: PdfRosterMode | null, spreadsheets: Spreadsheets, selections: LaunchDraft["referenceSelections"],
) {
  if (snapshot?.source.outcome !== "done" || snapshot.retainedSteps !== undefined || mode === null) return undefined;
  const picks = snapshot.spreadsheets ?? [];
  if (mode === "none") return picks.length === 0 ? [] : null;
  const { referenceId } = spreadsheets;
  const selection = referenceId === undefined ? undefined : selections[referenceId];
  return selection === undefined ? null : savedRosterReferences(picks, selection, spreadsheets);
}

export function rosterlessSpreadsheets(spreadsheets: Spreadsheets): Spreadsheets {
  const requiredTypes: string[] = [];
  return { ...spreadsheets, workbookReference: undefined, requiredTypes, referenceId: undefined, compatibilityMissing: false,
    referenceSources: [], worksheetSources: [] };
}
