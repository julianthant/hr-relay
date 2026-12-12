import { useEffect, useMemo } from "react";
import type { RerunValuesSnapshot } from "../../../models/dashboard/rerun-values.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import type { DashboardCommandBinding } from "../../app/dashboard-app-model.js";
import type { DashboardClient } from "../../client/index.js";
import { useSpreadsheetWiringAdapter } from "../../state/spreadsheet-wiring-adapter.js";
import * as launchDraft from "./run-launch-draft-model.js";
import type { CheckSheet, ReferenceWorksheet, RunReferenceSheet } from "./run-start-kit.js";
import type { RunStartWorkflow } from "./run-start.js";
import { useWorkbookRows } from "./run-workbook-rows-model.js";

export function newestWorksheet<T>(worksheets: readonly T[]): T | undefined {
  return worksheets.at(-1);
}

export function useNewestWorksheetPick(reference: RunReferenceSheet | undefined, worksheets: readonly ReferenceWorksheet[]) {
  const onWorksheets = reference?.onWorksheets;
  const unpicked = (reference?.chosenSheetIds ?? []).length === 0;
  const worksheetsState = reference?.worksheetsState ?? "ready";
  useEffect(() => {
    const newest = newestWorksheet(worksheets);
    if (onWorksheets !== undefined && unpicked && worksheetsState === "ready" && newest !== undefined) onWorksheets([newest.sheetId]);
  }, [unpicked, worksheetsState, worksheets, onWorksheets]);
}

type SpreadsheetLibrary = ReturnType<typeof useSpreadsheetWiringAdapter>;
type CompatibilityLibrary = NonNullable<SpreadsheetLibrary["compatibility"]>["libraries"][number];
type WorkbookCheck = NonNullable<RunStartWorkflow["workbookCheck"]>;
type CheckSheetInputs = Readonly<{
  compatibility: SpreadsheetLibrary["compatibility"];
  catalog: SpreadsheetLibrary["catalog"];
  workbookCheck: WorkbookCheck;
  referenceLibraryId: string | undefined;
  checkPicks: launchDraft.LaunchDraft["checkPicks"];
}>;

function usesWorkbook(workflow: RunStartWorkflow): boolean {
  return workflow.workbookReference !== undefined || workflow.workbookCheck !== undefined;
}

function assertCompatibilityDeclaration(
  sourceProjection: { requiredWorkbookFields: unknown; workbookReference?: unknown } | undefined,
  selectedWorkflow: RunStartWorkflow | undefined, workflowId: string,
): void {
  if (sourceProjection === undefined || selectedWorkflow === undefined) return;
  const fieldsMatch = canonicalJsonStringify(sourceProjection.requiredWorkbookFields) === canonicalJsonStringify(selectedWorkflow.requiredWorkbookFields);
  const referenceMatch = canonicalJsonStringify(sourceProjection.workbookReference ?? null) === canonicalJsonStringify(selectedWorkflow.workbookReference ?? null);
  if (!fieldsMatch || !referenceMatch) throw new Error(`WORKBOOK_COMPATIBILITY_DECLARATION_MISMATCH: ${workflowId}`);
}

function checkSheetOf(source: CompatibilityLibrary, { catalog, workbookCheck, referenceLibraryId, checkPicks }: CheckSheetInputs): CheckSheet[] {
  const entry = catalog.find(candidate => candidate.libraryId === source.libraryId && candidate.state.origin.kind === "local" && !candidate.state.removed);
  const worksheets = source.sheets.filter(sheet => sheet.mappings.some(mapping => mapping.fieldId === workbookCheck.keyFieldId))
    .map(sheet => ({ sheetId: sheet.sheetId, sheetName: sheet.sheetName }));
  if (entry === undefined || entry.version !== source.version || worksheets.length === 0 || entry.libraryId === referenceLibraryId) return [];
  const pick = checkPicks[entry.libraryId];
  return [{ libraryId: entry.libraryId, name: entry.name, pinned: entry.state.pinned, version: entry.version,
    worksheets, worksheetsState: "ready" as const, ...(pick === undefined ? {} : { pickedSheetIds: pick.sheetIds }) }];
}

function checkSheetsOf(inputs: CheckSheetInputs | undefined): readonly CheckSheet[] {
  if (inputs === undefined) return [];
  return (inputs.compatibility?.libraries ?? []).flatMap(source => checkSheetOf(source, inputs)).toSorted((a, b) => a.name.localeCompare(b.name));
}

function checkSelectionsOf(checkSheets: readonly CheckSheet[]) {
  return checkSheets.flatMap(sheet => sheet.worksheets.filter(worksheet => sheet.pickedSheetIds?.includes(worksheet.sheetId))
    .map(worksheet => ({ libraryId: sheet.libraryId, version: sheet.version, sheetId: worksheet.sheetId })));
}

function pickGone(sheet: CheckSheet): boolean {
  return sheet.pickedSheetIds?.some(sheetId => !sheet.worksheets.some(item => item.sheetId === sheetId)) === true;
}

export function useRunStartSpreadsheets(
  open: boolean, workflows: readonly RunStartWorkflow[], workflowId: string,
  { referenceDrafts, checkPicks }: launchDraft.LaunchDraft,
) {
  const library = useSpreadsheetWiringAdapter(open && workflows.some(workflow => workflow.workflowId === workflowId && usesWorkbook(workflow)), null, true, false);
  const selectedWorkflow = workflows.find(workflow => workflow.workflowId === workflowId);
  const workbookReference = selectedWorkflow?.workbookReference;
  const requiredTypes = useMemo(() => workbookReference === undefined ? [] : [workbookReference.id], [workbookReference]);
  const referenceId = workbookReference?.id;
  const selectedDraft = referenceId === undefined ? undefined : referenceDrafts[referenceId];
  const sourceProjection = library.compatibility?.workflows.find(entry => entry.workflowId === workflowId);
  const compatibilityMissing = library.compatibility !== undefined && workbookReference !== undefined && sourceProjection === undefined;
  assertCompatibilityDeclaration(sourceProjection, selectedWorkflow, workflowId);
  const referenceSources = sourceProjection?.sources ?? [];
  const worksheetSources = referenceSources.filter(source => source.libraryId === selectedDraft?.libraryId);
  const workbookCheck = selectedWorkflow?.workbookCheck;
  const referenceLibraryId = referenceDrafts[workbookReference?.id ?? ""]?.libraryId;
  const { compatibility, catalog } = library;
  const checkSheets = useMemo(() => checkSheetsOf(workbookCheck === undefined ? undefined : { compatibility, catalog, workbookCheck, referenceLibraryId, checkPicks }),
    [workbookCheck, compatibility, catalog, referenceLibraryId, checkPicks]);
  const checkSelections = checkSelectionsOf(checkSheets);
  const checkPending = checkSheets.some(pickGone);
  return { library, selectedWorkflow, workbookReference, workbookCheck, requiredTypes, referenceId,
    compatibilityMissing, referenceSources, checkSheets, checkPending, checkSelections, worksheetSources };
}

type RunStartWorkbookRowsOptions = Readonly<{
  spreadsheets: ReturnType<typeof useRunStartSpreadsheets>;
  draft: launchDraft.LaunchDraft;
  client: DashboardClient;
  commandBinding: DashboardCommandBinding | undefined;
  open: boolean;
  isRerun: boolean;
  actorId: string;
  workflowId: string;
  workflow: RunStartWorkflow | undefined;
  inputRun: RunStartWorkflow["inputRun"];
}>;

type RowReference = launchDraft.LaunchDraft["referenceSelections"][string];
type WorksheetSource = ReturnType<typeof useRunStartSpreadsheets>["worksheetSources"][number];

function rowSheetsServed(rowReference: RowReference, version: number, worksheetSources: readonly WorksheetSource[]): boolean {
  return rowReference.sheetIds.length > 0 && rowReference.sheetIds.every(sheetId =>
    worksheetSources.some(source => source.libraryId === rowReference.libraryId && source.version === version && source.sheetId === sheetId));
}

function catalogSettled(library: SpreadsheetLibrary): boolean {
  return !library.catalogLoading && !library.catalogRefreshing && !library.catalogError;
}

type RowLibrary = SpreadsheetLibrary["catalog"][number];

function rowReadReady(library: SpreadsheetLibrary, rowLibrary: RowLibrary | undefined, rowReference: RowReference | undefined, worksheetSources: readonly WorksheetSource[]): boolean {
  return catalogSettled(library) && rowLibrary !== undefined && rowReference !== undefined && rowSheetsServed(rowReference, rowLibrary.version, worksheetSources);
}

function rowIdentityOf({ actorId, workflowId, workflow, inputRun }: RunStartWorkbookRowsOptions, rowReference: RowReference | undefined, rowLibrary: RowLibrary | undefined): string {
  return canonicalJsonStringify([actorId, workflowId, workflow?.version ?? null, inputRun, rowReference ?? null, rowLibrary?.state.revision ?? null]);
}

export function useRunStartWorkbookRows(options: RunStartWorkbookRowsOptions) {
  const { spreadsheets: { library, workbookReference, worksheetSources }, draft: { referenceSelections }, client, commandBinding,
    open, isRerun, inputRun } = options;
  const rowCapability = !isRerun && inputRun.state === "present" ? inputRun.surface.workbookRows : undefined;
  const rowReference = rowCapability === undefined ? undefined : referenceSelections[rowCapability.typeId];
  const rowLibrary = library.catalog.find(entry => entry.libraryId === rowReference?.libraryId && entry.state.origin.kind === "local" && !entry.state.removed);
  const rowIdentity = rowIdentityOf(options, rowReference, rowLibrary);
  const workbookRows = useWorkbookRows({ client, identity: rowIdentity, authority: commandBinding?.authority.epoch ?? client, enabled: open && rowCapability !== undefined,
    ready: rowReadReady(library, rowLibrary, rowReference, worksheetSources), libraryId: rowReference?.libraryId ?? "", version: rowLibrary?.version, keyFieldId: workbookReference?.keyFieldId, selectedSheetIds: rowReference?.sheetIds });
  const rowsToRun = workbookRows.choices.filter(choice => choice.key.state === "available");
  return { rowCapability, rowReference, rowLibrary, rowIdentity, workbookRows, rowsToRun };
}

type RunStartSpreadsheets = ReturnType<typeof useRunStartSpreadsheets>;
const SPREADSHEETS_SETTLED = Object.freeze({ spreadsheetsError: false, spreadsheetsReading: false, spreadsheetGone: false, referencesUnavailable: false });

function referenceGone({ workbookReference, referenceId, worksheetSources }: RunStartSpreadsheets, referenceSelections: launchDraft.LaunchDraft["referenceSelections"]): boolean {
  if (workbookReference === undefined) return false;
  const reference = referenceId === undefined ? undefined : referenceSelections[referenceId];
  if (reference === undefined) return true;
  return !reference.sheetIds.every(sheetId => worksheetSources.some(source => source.libraryId === reference.libraryId && source.sheetId === sheetId));
}

function checkPicksChanged({ checkSelections, workbookCheck }: RunStartSpreadsheets, snapshot: RerunValuesSnapshot | null): boolean {
  return checkSelections.length !== (snapshot?.spreadsheets ?? []).filter(pick => pick.typeId === workbookCheck?.id).length;
}

function libraryUnsettled(library: SpreadsheetLibrary): boolean {
  return !catalogSettled(library) || library.compatibility === undefined;
}

function libraryReading(library: SpreadsheetLibrary): boolean {
  return library.catalogLoading || library.catalogRefreshing || library.compatibility === undefined;
}

function referencesBlocked({ library, checkPending, compatibilityMissing, requiredTypes }: RunStartSpreadsheets): boolean {
  return checkPending || compatibilityMissing || requiredTypes.length > 0 && libraryUnsettled(library);
}

export function runStartSpreadsheetReadiness(
  spreadsheets: RunStartSpreadsheets,
  referenceSelections: launchDraft.LaunchDraft["referenceSelections"], isRerun: boolean, snapshot: RerunValuesSnapshot | null,
) {
  if (snapshot?.retainedSteps !== undefined) return { ...SPREADSHEETS_SETTLED };
  const { library, workbookReference, workbookCheck, compatibilityMissing } = spreadsheets;
  const usesSpreadsheets = workbookReference !== undefined || workbookCheck !== undefined;
  const spreadsheetsError = isRerun && usesSpreadsheets && (Boolean(library.catalogError) || compatibilityMissing);
  const spreadsheetsReading = usesSpreadsheets && !spreadsheetsError && libraryReading(library);
  const spreadsheetGone = usesSpreadsheets && !spreadsheetsReading && !spreadsheetsError
    && (referenceGone(spreadsheets, referenceSelections) || checkPicksChanged(spreadsheets, snapshot));
  return { spreadsheetsError, spreadsheetsReading, spreadsheetGone, referencesUnavailable: referencesBlocked(spreadsheets) };
}
