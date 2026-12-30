import { useEffect, useMemo } from "react";
import type { RerunValuesSnapshot } from "../../../models/dashboard/rerun-values.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import type { DashboardCommandBinding } from "../../app/dashboard-app-model.js";
import type { DashboardClient } from "../../client/index.js";
import { useSpreadsheetWiringAdapter } from "../../state/spreadsheet-wiring-adapter.js";
import * as launchDraft from "./run-launch-draft-model.js";
import type { CheckSheet, ReferenceWorksheet, RunReferenceSheet } from "./run-start-kit.js";
import { workflowById } from "./run-start-model.js";
import type { RunStartWorkflow } from "./run-start.js";
import { uniqueWorkbookRowChoices, useWorkbookRows } from "./run-workbook-rows-model.js";

export function newestWorksheet<T>(worksheets: readonly T[]): T | undefined {
  return worksheets.at(-1);
}

const NO_WORKSHEETS: readonly ReferenceWorksheet[] = [];

export function useNewestWorksheetPick(reference: RunReferenceSheet | undefined) {
  const onWorksheets = reference?.onWorksheets;
  const worksheets = reference?.worksheets ?? NO_WORKSHEETS;
  const unpicked = (reference?.chosenSheetIds ?? []).length === 0;
  useEffect(() => {
    const newest = newestWorksheet(worksheets);
    if (onWorksheets !== undefined && unpicked && newest !== undefined) onWorksheets([newest.sheetId]);
  }, [unpicked, worksheets, onWorksheets]);
}

type SpreadsheetLibrary = ReturnType<typeof useSpreadsheetWiringAdapter>;
type CompatibilityLibrary = NonNullable<SpreadsheetLibrary["compatibility"]>["libraries"][number];
function usesWorkbook({ workbookReference, workbookCheck }: Readonly<{ workbookReference?: unknown; workbookCheck?: unknown }>): boolean {
  return workbookReference !== undefined || workbookCheck !== undefined;
}

function assertCompatibilityDeclaration(sourceProjection: { requiredWorkbookFields: unknown; workbookReference?: unknown } | undefined,
  selectedWorkflow: RunStartWorkflow | undefined, workflowId: string): void {
  if (sourceProjection === undefined || selectedWorkflow === undefined) return;
  const fieldsMatch = canonicalJsonStringify(sourceProjection.requiredWorkbookFields) === canonicalJsonStringify(selectedWorkflow.requiredWorkbookFields);
  const referenceMatch = canonicalJsonStringify(sourceProjection.workbookReference ?? null) === canonicalJsonStringify(selectedWorkflow.workbookReference ?? null);
  if (!fieldsMatch || !referenceMatch) throw new Error(`WORKBOOK_COMPATIBILITY_DECLARATION_MISMATCH: ${workflowId}`);
}

export function localLibraries(catalog: SpreadsheetLibrary["catalog"]) {
  return catalog.filter(entry => entry.state.origin.kind === "local" && !entry.state.removed);
}

function checkSheetOf(source: CompatibilityLibrary, entries: SpreadsheetLibrary["catalog"], keyFieldId: string, checkPicks: launchDraft.LaunchDraft["checkPicks"]): CheckSheet[] {
  const entry = entries.find(candidate => candidate.libraryId === source.libraryId);
  const worksheets = source.sheets.filter(sheet => sheet.mappings.some(mapping => mapping.fieldId === keyFieldId))
    .map(sheet => ({ sheetId: sheet.sheetId, sheetName: sheet.sheetName }));
  if (entry === undefined || entry.version !== source.version || worksheets.length === 0) return [];
  const pick = checkPicks[entry.libraryId];
  return [{ libraryId: entry.libraryId, name: entry.name, pinned: entry.state.pinned, version: entry.version,
    worksheets, ...(pick === undefined ? {} : { pickedSheetIds: pick.sheetIds }) }];
}

function checkSelectionsOf(checkSheets: readonly CheckSheet[]) {
  return checkSheets.flatMap(sheet => sheet.worksheets.filter(worksheet => sheet.pickedSheetIds?.includes(worksheet.sheetId))
    .map(worksheet => ({ libraryId: sheet.libraryId, version: sheet.version, sheetId: worksheet.sheetId })));
}

function pickGone(sheet: CheckSheet): boolean {
  return sheet.pickedSheetIds?.some(sheetId => !sheet.worksheets.some(item => item.sheetId === sheetId)) === true;
}

function referenceFor(selectedWorkflow: RunStartWorkflow | undefined, rosterMode: string | boolean | undefined) {
  const rosterChoice = selectedWorkflow?.uploadRun?.fields.some(field => field.field === "rosterMode") === true;
  return { rosterChoice, workbookReference: rosterChoice && rosterMode === "none" ? undefined : selectedWorkflow?.workbookReference };
}

export function useRunStartSpreadsheets(open: boolean, workflows: readonly RunStartWorkflow[], workflowId: string,
  { referenceDrafts, checkPicks, rosterMode }: launchDraft.LaunchDraft & { rosterMode?: string | boolean | undefined }) {
  const selectedWorkflow = workflowById(workflows, workflowId);
  const library = useSpreadsheetWiringAdapter(open && selectedWorkflow !== undefined && usesWorkbook(selectedWorkflow), null, true, false);
  const { rosterChoice, workbookReference } = referenceFor(selectedWorkflow, rosterMode);
  const requiredTypes = useMemo(() => workbookReference === undefined ? [] : [workbookReference.id], [workbookReference]);
  const referenceId = workbookReference?.id;
  const referenceLibraryId = referenceDrafts[referenceId ?? ""]?.libraryId;
  const sourceProjection = workflowById(library.compatibility?.workflows ?? [], workflowId);
  const compatibilityMissing = library.compatibility !== undefined && workbookReference !== undefined && sourceProjection === undefined;
  assertCompatibilityDeclaration(sourceProjection, selectedWorkflow, workflowId);
  const referenceSources = sourceProjection?.sources ?? [];
  const worksheetSources = referenceSources.filter(source => source.libraryId === referenceLibraryId);
  const workbookCheck = selectedWorkflow?.workbookCheck;
  const { compatibility, catalog } = library;
  const checkSheets = useMemo(() => {
    if (workbookCheck === undefined) return [];
    const entries = localLibraries(catalog).filter(entry => entry.libraryId !== referenceLibraryId);
    return (compatibility?.libraries ?? []).flatMap(source => checkSheetOf(source, entries, workbookCheck.keyFieldId, checkPicks)).toSorted((a, b) => a.name.localeCompare(b.name));
  }, [workbookCheck, compatibility, catalog, referenceLibraryId, checkPicks]);
  const checkSelections = checkSelectionsOf(checkSheets);
  const checkPending = checkSheets.some(pickGone);
  return { library, selectedWorkflow, rosterChoice, workbookReference, workbookCheck, requiredTypes, referenceId,
    compatibilityMissing, referenceSources, checkSheets, checkPending, checkSelections, worksheetSources };
}

type RunStartWorkbookRowsOptions = Readonly<{
  spreadsheets: ReturnType<typeof useRunStartSpreadsheets>;
  draft: launchDraft.LaunchDraft;
  client: DashboardClient;
  commandBinding: DashboardCommandBinding | undefined;
  isRerun: boolean;
  workflowId: string;
  workflow: RunStartWorkflow | undefined;
  inputRun: RunStartWorkflow["inputRun"];
}>;

type RowLibrary = SpreadsheetLibrary["catalog"][number];
type RowReference = launchDraft.LaunchDraft["referenceSelections"][string];
type WorksheetSource = ReturnType<typeof checkSelectionsOf>[number];

function rowSheetsServed(rowReference: RowReference, version: number, worksheetSources: readonly WorksheetSource[]): boolean {
  return rowReference.sheetIds.length > 0 && rowReference.sheetIds.every(sheetId =>
    worksheetSources.some(source => source.libraryId === rowReference.libraryId && source.version === version && source.sheetId === sheetId));
}

function catalogSettled(library: SpreadsheetLibrary): boolean {
  return !library.catalogLoading && !library.catalogRefreshing && !library.catalogError;
}

function rowReadReady(library: SpreadsheetLibrary, rowLibrary: RowLibrary | undefined, rowReference: RowReference | undefined, worksheetSources: readonly WorksheetSource[]): boolean {
  return catalogSettled(library) && rowLibrary !== undefined && rowReference !== undefined && rowSheetsServed(rowReference, rowLibrary.version, worksheetSources);
}

function rowIdentityOf({ workflowId, workflow, inputRun }: RunStartWorkbookRowsOptions, actorId: string, rowReference: RowReference | undefined, rowLibrary: RowLibrary | undefined): string {
  return canonicalJsonStringify([actorId, workflowId, workflow?.version ?? null, inputRun, rowReference ?? null, rowLibrary?.state.revision ?? null]);
}

function useRowSource(options: RunStartWorkbookRowsOptions) {
  const { draft: { referenceSelections, text, checkPicks }, isRerun, inputRun, spreadsheets: { workbookCheck } } = options;
  const declared = !isRerun && inputRun.state === "present" ? inputRun.surface.workbookRows : undefined;
  const optional = declared !== undefined && declared.typeId === workbookCheck?.id;
  const rowCapability = optional && (text.trim() !== "" || Object.keys(checkPicks).length === 0) ? undefined : declared;
  const checkReference = useMemo(() => {
    const picks = Object.entries(checkPicks);
    return picks.length === 1 ? { libraryId: picks[0][0], sheetIds: picks[0][1].sheetIds } : undefined;
  }, [checkPicks]);
  const rowReference = rowCapability === undefined ? undefined : optional ? checkReference : referenceSelections[rowCapability.typeId];
  return { optional, rowCapability, rowReference };
}

export function useRunStartWorkbookRows(options: RunStartWorkbookRowsOptions, open: boolean, actorId: string) {
  const { spreadsheets: { library, workbookReference, worksheetSources, workbookCheck, checkSelections }, client, commandBinding } = options;
  const { optional, rowCapability, rowReference } = useRowSource(options);
  const rowLibrary = localLibraries(library.catalog).find(entry => entry.libraryId === rowReference?.libraryId);
  const rowIdentity = rowIdentityOf(options, actorId, rowReference, rowLibrary);
  const rowSources = optional ? checkSelections : worksheetSources;
  const loadedRows = useWorkbookRows({ client, identity: rowIdentity, authority: commandBinding?.authority.epoch ?? client, enabled: open && rowCapability !== undefined,
    ready: rowReadReady(library, rowLibrary, rowReference, rowSources),
    libraryId: rowReference?.libraryId ?? "", version: rowLibrary?.version,
    keyFieldId: optional ? workbookCheck?.keyFieldId : workbookReference?.keyFieldId, selectedSheetIds: rowReference?.sheetIds });
  const workbookRows = { ...loadedRows, choices: optional ? uniqueWorkbookRowChoices(loadedRows.choices) : loadedRows.choices };
  const rowsToRun = (optional && workbookRows.state !== "ready" ? [] : workbookRows.choices).filter(choice => choice.key.state === "available");
  return { rowCapability, rowReference, rowLibrary, rowIdentity, workbookRows, rowsToRun };
}

type RunStartSpreadsheets = ReturnType<typeof useRunStartSpreadsheets>;

function referenceIssue({ referenceId, worksheetSources, rosterChoice, library }: RunStartSpreadsheets,
  selections: launchDraft.LaunchDraft["referenceSelections"], snapshot: RerunValuesSnapshot | null) {
  if (referenceId === undefined) return null;
  const selection = selections[referenceId];
  if (!rosterChoice || snapshot === null) {
    return selection?.sheetIds.every(sheetId => worksheetSources.some(source =>
      source.libraryId === selection.libraryId && source.sheetId === sheetId)) ? null : "reference";
  }
  const saved = (snapshot.spreadsheets ?? []).filter(pick => pick.typeId === referenceId);
  const entry = localLibraries(library.catalog).find(item => item.libraryId === selection?.libraryId);
  if (!selection || !entry || !rowSheetsServed(selection, entry.version, worksheetSources)) return "roster";
  return saved.length === selection.sheetIds.length && saved.every(pick => pick.libraryId === entry.libraryId
    && pick.version === entry.version && selection.sheetIds.includes(pick.sheetId)
    && entry.worksheets.some(sheet => sheet.id === pick.sheetId)) ? null : "roster";
}

function checkPicksChanged({ checkSelections, workbookCheck }: RunStartSpreadsheets, snapshot: RerunValuesSnapshot | null): boolean {
  return checkSelections.length !== (snapshot?.spreadsheets ?? []).filter(pick => pick.typeId === workbookCheck?.id).length;
}

function libraryReading(library: SpreadsheetLibrary): boolean {
  return library.catalogLoading || library.catalogRefreshing || library.compatibility === undefined;
}

function referencesBlocked({ library, checkPending, compatibilityMissing, requiredTypes }: RunStartSpreadsheets): boolean {
  return checkPending || compatibilityMissing || requiredTypes.length > 0 && (libraryReading(library) || Boolean(library.catalogError));
}

export function runStartSpreadsheetReadiness(
  spreadsheets: RunStartSpreadsheets,
  referenceSelections: launchDraft.LaunchDraft["referenceSelections"], isRerun: boolean, snapshot: RerunValuesSnapshot | null,
) {
  const retained = snapshot?.retainedSteps !== undefined;
  const { library, compatibilityMissing } = spreadsheets;
  const usesSpreadsheets = !retained && usesWorkbook(spreadsheets);
  const spreadsheetsError = isRerun && usesSpreadsheets && (Boolean(library.catalogError) || compatibilityMissing);
  const spreadsheetsReading = usesSpreadsheets && !spreadsheetsError && libraryReading(library);
  const settled = usesSpreadsheets && !spreadsheetsReading && !spreadsheetsError;
  const issue = settled ? referenceIssue(spreadsheets, referenceSelections, snapshot) : null;
  const spreadsheetGone = issue !== null || settled && checkPicksChanged(spreadsheets, snapshot);
  return { spreadsheetsError, spreadsheetsReading, spreadsheetGone, rosterGone: issue === "roster", referencesUnavailable: !retained && referencesBlocked(spreadsheets) };
}
