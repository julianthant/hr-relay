import { useEffect, useMemo } from "react";
import { FailureNotice } from "../../ds/primitives/failure-notice.js";
import { RunSection } from "../../ds/primitives/run-list.js";
import { MAX_SELECTED_WORKBOOK_SOURCES } from "../../../rules/spreadsheets/workbook-size.js";
import { newestWorksheet } from "./run-start-spreadsheets-model.js";
import { SpreadsheetPicker, SpreadsheetRow, SpreadsheetSection, type PickerOption, type SheetWorksheet } from "./run-spreadsheet-picker.js";

export { StepOmissionFactsForm } from "./run-start-omission-facts.js";
function ReferenceFailure({ locked, onRefresh }: { locked: boolean; onRefresh: () => void }) {
  return <FailureNotice sentence="Couldn't load spreadsheets." {...(locked ? {} : { action: { label: "Retry", onClick: onRefresh } })} />;
}

export interface ReferenceSheet { readonly libraryId: string; readonly name: string; readonly pinned?: boolean; readonly worksheets: readonly string[] }
export interface CheckSheet {
  readonly libraryId: string; readonly name: string; readonly pinned: boolean;
  readonly version: number;
  readonly worksheets: readonly ReferenceWorksheet[]; readonly worksheetsState: "loading" | "ready" | "error";
  readonly pickedSheetIds?: readonly string[]; readonly onRetry?: () => void;
}
export type ReferenceWorksheet = SheetWorksheet;

export interface RunReferenceSheet {
  readonly requiredLabel: string; readonly sheets: readonly ReferenceSheet[];
  readonly chosenLibraryId?: string | undefined; readonly chosenSheetIds: readonly string[]; readonly several: boolean;
  readonly worksheets: readonly ReferenceWorksheet[]; readonly worksheetsState: "loading" | "ready" | "error"; readonly worksheetsError: string | null;
  readonly onPick: (libraryId: string) => void; readonly onWorksheets: (sheetIds: readonly string[]) => void; readonly onRemove: () => void;
}

type CheckControls = { readonly sheets: readonly CheckSheet[] } & CheckCallbacks;

function referenceOptionsOf(reference: RunReferenceSheet | undefined): PickerOption[] {
  if (reference === undefined) return [];
  return reference.sheets.map((sheet): PickerOption => {
    const disabled = sheet.worksheets.length === 0;
    return { libraryId: sheet.libraryId, name: sheet.name, pinned: sheet.pinned === true, disabled,
      ...(disabled ? { description: `No worksheet has ${reference.requiredLabel}` } : {}) };
  });
}

function worksheetNote(worksheetsState: RunReferenceSheet["worksheetsState"], missingSheet: boolean, inspectWorksheets: boolean): string | undefined {
  if (worksheetsState === "loading") return "Loading worksheets…";
  if (worksheetsState !== "ready" || !missingSheet) return undefined;
  return inspectWorksheets ? "A saved worksheet is unavailable." : "Previous worksheet unavailable; choose again";
}

function useNewestWorksheetPick(reference: RunReferenceSheet | undefined, worksheets: readonly ReferenceWorksheet[]) {
  const onWorksheets = reference?.onWorksheets;
  const unpicked = (reference?.chosenSheetIds ?? []).length === 0;
  const worksheetsState = reference?.worksheetsState ?? "ready";
  useEffect(() => {
    const newest = newestWorksheet(worksheets);
    if (onWorksheets !== undefined && unpicked && worksheetsState === "ready" && newest !== undefined) onWorksheets([newest.sheetId]);
  }, [unpicked, worksheetsState, worksheets, onWorksheets]);
}

function ReferencePicker({ reference, check, chosen, busy }: {
  reference: RunReferenceSheet | undefined; check: CheckControls | undefined; chosen: ReferenceSheet | undefined; busy: boolean;
}) {
  if (check !== undefined && (reference === undefined || chosen !== undefined)) {
    return <SpreadsheetPicker label="Add spreadsheet" options={checkOptions(check.sheets)} busy={busy} onPick={check.onAdd} />;
  }
  return <SpreadsheetPicker label={chosen ? "Change spreadsheet" : "Add spreadsheet"} options={referenceOptionsOf(reference)} busy={busy}
    onPick={libraryId => reference?.onPick(libraryId)} />;
}

function ChosenReferenceRow({ reference, chosen, worksheets, reading, locked, inspectWorksheets }: {
  reference: RunReferenceSheet; chosen: ReferenceSheet; worksheets: readonly ReferenceWorksheet[]; reading: boolean; locked: boolean; inspectWorksheets: boolean;
}) {
  const { chosenSheetIds, worksheetsState, several } = reference;
  const missingSheet = !chosenSheetIds.every(sheetId => worksheets.some(sheet => sheet.sheetId === sheetId));
  return <SpreadsheetRow name={chosen.name} note={worksheetNote(worksheetsState, missingSheet, inspectWorksheets)} busy={reading || locked} locked={locked} inspectWorksheets={inspectWorksheets}
    sheets={{ worksheets, picked: chosenSheetIds, mode: several ? "many" : "one", max: several ? MAX_SELECTED_WORKBOOK_SOURCES : undefined, ready: worksheetsState === "ready" && !reading, onChange: reference.onWorksheets }}
    onRemove={reference.onRemove} />;
}

function ReferenceStatus({ reference, chosen, worksheets }: { reference: RunReferenceSheet | undefined; chosen: ReferenceSheet | undefined; worksheets: readonly ReferenceWorksheet[] }) {
  if (reference === undefined) return null;
  if (reference.worksheetsState === "error") return <p role="alert" className="m-0 text-caption text-ui-danger">{reference.worksheetsError}</p>;
  if (chosen && reference.worksheetsState === "ready" && worksheets.length === 0) return <p role="status" className="m-0 text-caption text-ui-muted">No worksheets in this spreadsheet have {reference.requiredLabel}.</p>;
  return null;
}

export function RunSpreadsheets({ reference, check, busy: reading, locked = false, catalogError, onRefresh, inspectWorksheets = false }: {
  reference?: RunReferenceSheet | undefined; check?: CheckControls | undefined;
  busy: boolean; locked?: boolean; catalogError: string | null; onRefresh: () => void; inspectWorksheets?: boolean;
}) {
  const busy = reading || locked;
  const chosen = reference?.sheets.find(sheet => sheet.libraryId === reference.chosenLibraryId);
  const referenceWorksheets = reference?.worksheets;
  const worksheets = useMemo(() => referenceWorksheets ?? [], [referenceWorksheets]);
  useNewestWorksheetPick(reference, worksheets);
  const title = "References";
  const description = reference === undefined ? "Optional." : "";
  if (catalogError) return <div className="flex min-w-0 flex-col gap-3"><RunSection title={title} description={description}><ReferenceFailure locked={locked} onRefresh={onRefresh} /></RunSection></div>;
  const showsRows = reference !== undefined && chosen !== undefined || check?.sheets.some(sheet => sheet.pickedSheetIds !== undefined);
  return <div className="flex min-w-0 flex-col gap-3">
    <SpreadsheetSection title={title} description={description} picker={inspectWorksheets ? null : <ReferencePicker reference={reference} check={check} chosen={chosen} busy={busy} />}>
      {showsRows && <>
      {reference !== undefined && chosen && <ChosenReferenceRow reference={reference} chosen={chosen} worksheets={worksheets} reading={reading} locked={locked} inspectWorksheets={inspectWorksheets} />}
      {check !== undefined && <CheckPickedRows busy={busy} locked={locked} {...check} />}
      </>}
    </SpreadsheetSection>
    <ReferenceStatus reference={reference} chosen={chosen} worksheets={worksheets} />
  </div>;
}

interface CheckCallbacks {
  onAdd: (libraryId: string) => void;
  onSheets: (libraryId: string, sheetIds: readonly string[]) => void; onRemove: (libraryId: string) => void;
}

const checkOptions = (sheets: readonly CheckSheet[]): PickerOption[] => sheets.filter(sheet => sheet.pickedSheetIds === undefined)
  .map(sheet => ({ libraryId: sheet.libraryId, name: sheet.name, pinned: sheet.pinned, disabled: false }));

function checkNote(sheet: CheckSheet, matched: number): string | undefined {
  if (sheet.worksheetsState === "loading") return "Loading worksheets…";
  if (sheet.worksheetsState === "error") return "Worksheets unavailable";
  return matched === 0 ? "No worksheet in this spreadsheet has Employee ID" : undefined;
}

function CheckPickedRows({ sheets, busy, locked, onSheets, onRemove }: { sheets: readonly CheckSheet[]; busy: boolean; locked: boolean } & Omit<CheckCallbacks, "onAdd">) {
  return <>{sheets.filter(sheet => sheet.pickedSheetIds !== undefined).map(sheet => {
    const picked = sheet.pickedSheetIds ?? [];
    const matched = sheet.worksheets.filter(worksheet => picked.includes(worksheet.sheetId)).length;
    return <SpreadsheetRow key={sheet.libraryId} name={sheet.name} note={checkNote(sheet, matched)} onRetry={sheet.onRetry} busy={busy} locked={locked}
      sheets={{ worksheets: sheet.worksheets, picked, mode: "many", ready: sheet.worksheetsState === "ready", onChange: ids => onSheets(sheet.libraryId, ids) }}
      onRemove={() => onRemove(sheet.libraryId)} />;
  })}</>;
}
