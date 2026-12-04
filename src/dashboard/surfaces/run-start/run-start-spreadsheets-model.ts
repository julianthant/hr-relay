import { useMemo } from "react";
import type { RerunValuesSnapshot } from "../../../models/dashboard/rerun-values.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import type { DashboardCommandBinding } from "../../app/dashboard-app-model.js";
import type { DashboardClient } from "../../client/index.js";
import { useSpreadsheetWiringAdapter } from "../../state/spreadsheet-wiring-adapter.js";
import * as launchDraft from "./run-launch-draft-model.js";
import type { CheckSheet } from "./run-start-kit.js";
import type { RunStartWorkflow } from "./run-start.js";
import { useWorkbookRows } from "./run-workbook-rows-model.js";

/** Workbooks add a worksheet at the end, so the newest one is the last tab. */
export function newestWorksheet<T>(worksheets: readonly T[]): T | undefined {
  return worksheets.at(-1);
}

export function useRunStartSpreadsheets(
  open: boolean, workflows: readonly RunStartWorkflow[], workflowId: string,
  { referenceDrafts, checkPicks }: launchDraft.LaunchDraft,
) {
  const library = useSpreadsheetWiringAdapter(open && workflows.some(workflow => workflow.workflowId === workflowId && (workflow.workbookReference !== undefined || workflow.workbookCheck !== undefined)), null, true, false);
  const selectedWorkflow = workflows.find(workflow => workflow.workflowId === workflowId);
  const workbookReference = selectedWorkflow?.workbookReference;
  const requiredTypes = useMemo(() => workbookReference === undefined ? [] : [workbookReference.id], [workbookReference]);
  const referenceId = workbookReference?.id;
  const selectedDraft = referenceId === undefined ? undefined : referenceDrafts[referenceId];
  const sourceProjection = library.compatibility?.workflows.find(entry => entry.workflowId === workflowId);
  /** Relay answered but has no reference-spreadsheet check for this workflow: the input stage says so, the rest of the dialog keeps working. */
  const compatibilityMissing = library.compatibility !== undefined && workbookReference !== undefined && sourceProjection === undefined;
  if (sourceProjection !== undefined && selectedWorkflow !== undefined && (canonicalJsonStringify(sourceProjection.requiredWorkbookFields) !== canonicalJsonStringify(selectedWorkflow.requiredWorkbookFields)
    || canonicalJsonStringify(sourceProjection.workbookReference ?? null) !== canonicalJsonStringify(workbookReference ?? null)))
    throw new Error(`WORKBOOK_COMPATIBILITY_DECLARATION_MISMATCH: ${workflowId}`);
  const referenceSources = sourceProjection?.sources ?? [];
  const worksheetSources = referenceSources.filter(source => source.libraryId === selectedDraft?.libraryId);
  const workbookCheck = selectedWorkflow?.workbookCheck;
  const checkSheets = useMemo((): readonly CheckSheet[] => workbookCheck === undefined ? [] : (library.compatibility?.libraries ?? []).flatMap(source => {
    const entry = library.catalog.find(candidate => candidate.libraryId === source.libraryId && candidate.state.origin.kind === "local" && !candidate.state.removed);
    const worksheets = source.sheets.filter(sheet => sheet.mappings.some(mapping => mapping.fieldId === workbookCheck.keyFieldId))
      .map(sheet => ({ sheetId: sheet.sheetId, sheetName: sheet.sheetName }));
    if (entry === undefined || entry.version !== source.version || worksheets.length === 0
      || entry.libraryId === referenceDrafts[workbookReference?.id ?? ""]?.libraryId) return [];
    const pick = checkPicks[entry.libraryId];
    return [{ libraryId: entry.libraryId, name: entry.name, pinned: entry.state.pinned, updatedAt: entry.updatedAt, version: entry.version,
      worksheets, worksheetsState: "ready" as const, ...(pick === undefined ? {} : { pickedSheetIds: pick.sheetIds }) }];
  }).toSorted((a, b) => a.name.localeCompare(b.name)), [workbookCheck, library.compatibility, library.catalog, referenceDrafts, workbookReference?.id, checkPicks]);
  const checkSelections = checkSheets.flatMap(sheet => sheet.worksheets.filter(worksheet => sheet.pickedSheetIds?.includes(worksheet.sheetId))
    .map(worksheet => ({ libraryId: sheet.libraryId, version: sheet.version, sheetId: worksheet.sheetId })));
  const checkPending = checkSheets.some(sheet => sheet.pickedSheetIds?.some(sheetId => !sheet.worksheets.some(item => item.sheetId === sheetId)) === true);
  return { library, selectedWorkflow, workbookReference, workbookCheck, requiredTypes, referenceId,
    compatibilityMissing, referenceSources, checkSheets, checkPending, checkSelections, worksheetSources };
}

export function useRunStartWorkbookRows(
  { library, workbookReference, worksheetSources }: ReturnType<typeof useRunStartSpreadsheets>,
  { referenceSelections, selectedWorkbookRows }: launchDraft.LaunchDraft,
  client: DashboardClient, commandBinding: DashboardCommandBinding | undefined,
  open: boolean, isRerun: boolean, actorId: string, workflowId: string,
  workflow: RunStartWorkflow | undefined, inputRun: RunStartWorkflow["inputRun"],
) {
  const rowCapability = !isRerun && inputRun.state === "present" ? inputRun.surface.workbookRows : undefined;
  const rowReference = rowCapability === undefined ? undefined : referenceSelections[rowCapability.typeId];
  const rowLibrary = library.catalog.find(entry => entry.libraryId === rowReference?.libraryId && entry.state.origin.kind === "local" && !entry.state.removed);
  const rowReadReady = !library.catalogLoading && !library.catalogRefreshing && !library.catalogError && rowLibrary !== undefined
    && rowReference !== undefined && rowReference.sheetIds.length > 0
    && rowReference.sheetIds.every(sheetId => worksheetSources.some(source => source.libraryId === rowReference.libraryId && source.version === rowLibrary.version && source.sheetId === sheetId));
  const rowIdentity = canonicalJsonStringify([actorId, workflowId, workflow?.version ?? null, inputRun, rowReference ?? null, rowLibrary?.state.revision ?? null]);
  const workbookRows = useWorkbookRows(client, rowIdentity, commandBinding?.authority.epoch ?? client, open && rowCapability !== undefined,
    rowReadReady, rowReference?.libraryId ?? "", rowLibrary?.version, workbookReference?.keyFieldId, rowReference?.sheetIds);
  const rowSource = canonicalJsonStringify([rowReference?.libraryId ?? null, rowLibrary?.version ?? null]);
  const rowSelectionFresh = selectedWorkbookRows === undefined || selectedWorkbookRows.source === rowSource
    && selectedWorkbookRows.choices.every(row => rowReference?.sheetIds.includes(row.sheetId));
  const rowChoices = rowSelectionFresh ? workbookRows.choices : selectedWorkbookRows?.choices ?? [];
  return { rowCapability, rowReference, rowLibrary, rowIdentity, workbookRows, rowSource, rowSelectionFresh, rowChoices };
}

export function runStartSpreadsheetReadiness(
  { library, workbookReference, workbookCheck, compatibilityMissing, worksheetSources,
    referenceId, checkSelections, checkPending, requiredTypes }: ReturnType<typeof useRunStartSpreadsheets>,
  referenceSelections: launchDraft.LaunchDraft["referenceSelections"], isRerun: boolean, snapshot: RerunValuesSnapshot | null,
) {
  if (snapshot?.retainedSteps !== undefined) return {
    spreadsheetsError: false, spreadsheetsReading: false, spreadsheetGone: false, referencesUnavailable: false,
  };
  const usesSpreadsheets = workbookReference !== undefined || workbookCheck !== undefined;
  const spreadsheetsError = isRerun && usesSpreadsheets && (Boolean(library.catalogError) || compatibilityMissing);
  const spreadsheetsReading = usesSpreadsheets && !spreadsheetsError && (library.catalogLoading || library.catalogRefreshing || library.compatibility === undefined);
  const reference = referenceId === undefined ? undefined : referenceSelections[referenceId];
  const spreadsheetGone = usesSpreadsheets && !spreadsheetsReading && !spreadsheetsError && (workbookReference !== undefined
    && (reference === undefined || !reference.sheetIds.every(sheetId => worksheetSources.some(source => source.libraryId === reference.libraryId && source.sheetId === sheetId)))
    || checkSelections.length !== (snapshot?.spreadsheets ?? []).filter(pick => pick.typeId === workbookCheck?.id).length);
  const referencesUnavailable = checkPending || compatibilityMissing || requiredTypes.length > 0 && (library.catalogLoading || library.catalogRefreshing || Boolean(library.catalogError) || library.compatibility === undefined);
  return { spreadsheetsError, spreadsheetsReading, spreadsheetGone, referencesUnavailable };
}
