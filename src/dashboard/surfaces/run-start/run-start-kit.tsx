import { RunSection } from "../../ds/primitives/run-list.js";
import { MAX_SELECTED_WORKBOOK_SOURCES } from "../../../rules/spreadsheets/workbook-size.js";
import { RetryNotice } from "./run-launch-layout.js";
import { useNewestWorksheetPick } from "./run-start-spreadsheets-model.js";
import { SpreadsheetPicker, SpreadsheetRow, SpreadsheetSection, type PickerOption, type SheetWorksheet } from "./run-spreadsheet-picker.js";

export { StepOmissionFactsForm } from "./run-start-omission-facts.js";

interface ReferenceSheet { readonly libraryId: string; readonly name: string; readonly pinned?: boolean; readonly worksheets: readonly string[] }
export interface CheckSheet {
  readonly libraryId: string; readonly name: string; readonly pinned: boolean;
  readonly version: number;
  readonly worksheets: readonly ReferenceWorksheet[];
  readonly pickedSheetIds?: readonly string[];
}
export type ReferenceWorksheet = SheetWorksheet;

export interface RunReferenceSheet {
  readonly requiredFields: readonly string[]; readonly optionalFields?: readonly string[] | undefined; readonly sheets: readonly ReferenceSheet[];
  readonly chosenLibraryId?: string | undefined; readonly chosenSheetIds: readonly string[]; readonly several: boolean;
  readonly worksheets: readonly ReferenceWorksheet[];
  readonly onPick: (libraryId: string) => void; readonly onWorksheets: (sheetIds: readonly string[]) => void; readonly onRemove: () => void;
}

type CheckControls = { readonly sheets: readonly CheckSheet[] } & CheckCallbacks;

function missingFields({ requiredFields }: RunReferenceSheet): string {
  return requiredFields.length === 1 ? `No worksheet has ${requiredFields[0]}` : "No worksheet has all required fields";
}

function referenceOptionsOf(reference: RunReferenceSheet | undefined): PickerOption[] {
  if (reference === undefined) return [];
  return reference.sheets.map((sheet): PickerOption => {
    const disabled = sheet.worksheets.length === 0;
    return { libraryId: sheet.libraryId, name: sheet.name, pinned: sheet.pinned === true, disabled,
      ...(disabled ? { description: missingFields(reference), tooltip: [sheet.name, reference.requiredFields.join(", ")].join(" · ") } : {}) };
  });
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

function ChosenReferenceRow({ reference, name, reading, locked, inspectWorksheets }: {
  reference: RunReferenceSheet; name: string; reading: boolean; locked: boolean; inspectWorksheets: boolean;
}) {
  const { worksheets, chosenSheetIds, several } = reference;
  const missingSheet = !chosenSheetIds.every(sheetId => worksheets.some(sheet => sheet.sheetId === sheetId));
  const missingNote = inspectWorksheets ? "A saved worksheet is unavailable." : "Previous worksheet unavailable; choose again";
  return <SpreadsheetRow name={name} note={missingSheet ? missingNote : undefined} busy={reading || locked} locked={locked} inspectWorksheets={inspectWorksheets}
    sheets={{ worksheets, picked: chosenSheetIds, mode: several ? "many" : "one", max: several ? MAX_SELECTED_WORKBOOK_SOURCES : undefined, ready: !reading, onChange: reference.onWorksheets }}
    onRemove={reference.onRemove} />;
}

function rowsShown(reference: RunReferenceSheet | undefined, chosen: ReferenceSheet | undefined, check: CheckControls | undefined): boolean {
  return reference !== undefined && chosen !== undefined || check?.sheets.some(sheet => sheet.pickedSheetIds !== undefined) === true;
}

function referenceDescription(reference: RunReferenceSheet | undefined) {
  if (!reference?.optionalFields?.length) return undefined;
  return `${reference.requiredFields.join(", ")} · Optional: ${reference.optionalFields.join(", ")}`;
}

export function RunSpreadsheets({ reference, check, busy: reading, locked = false, catalogError, onRefresh, inspectWorksheets = false }: {
  reference?: RunReferenceSheet | undefined; check?: CheckControls | undefined;
  busy: boolean; locked?: boolean; catalogError: string | null; onRefresh: () => void; inspectWorksheets?: boolean;
}) {
  const busy = reading || locked;
  const chosen = reference?.sheets.find(sheet => sheet.libraryId === reference.chosenLibraryId);
  useNewestWorksheetPick(reference);
  const title = "References";
  const optional = reference === undefined;
  if (catalogError) {
    return <div className="flex min-w-0 flex-col gap-3">
      <RunSection title={title} optional={optional}>
        <RetryNotice sentence="Could not load spreadsheets" onRetry={locked ? undefined : onRefresh} />
      </RunSection>
    </div>;
  }
  return <div className="flex min-w-0 flex-col gap-3">
    <SpreadsheetSection title={title} optional={optional}
      description={referenceDescription(reference)}
      picker={inspectWorksheets ? null : <ReferencePicker reference={reference} check={check} chosen={chosen} busy={busy} />}>
      {rowsShown(reference, chosen, check) && <>
      {reference !== undefined && chosen && <ChosenReferenceRow reference={reference} name={chosen.name} reading={reading} locked={locked} inspectWorksheets={inspectWorksheets} />}
      {check !== undefined && <CheckPickedRows busy={busy} locked={locked} {...check} />}
      </>}
    </SpreadsheetSection>
    {chosen && reference?.worksheets.length === 0 && <p role="status" className="m-0 text-caption text-ui-muted">{missingFields(reference)}.</p>}
  </div>;
}

interface CheckCallbacks {
  onAdd: (libraryId: string) => void;
  onSheets: (libraryId: string, sheetIds: readonly string[]) => void; onRemove: (libraryId: string) => void;
}

const checkOptions = (sheets: readonly CheckSheet[]): PickerOption[] => sheets.filter(sheet => sheet.pickedSheetIds === undefined)
  .map(sheet => ({ libraryId: sheet.libraryId, name: sheet.name, pinned: sheet.pinned, disabled: false }));

function CheckPickedRows({ sheets, busy, locked, onSheets, onRemove }: { sheets: readonly CheckSheet[]; busy: boolean; locked: boolean } & Omit<CheckCallbacks, "onAdd">) {
  return <>{sheets.filter(sheet => sheet.pickedSheetIds !== undefined).map(sheet => {
    const picked = sheet.pickedSheetIds ?? [];
    const matched = sheet.worksheets.some(worksheet => picked.includes(worksheet.sheetId));
    return <SpreadsheetRow key={sheet.libraryId} name={sheet.name} note={matched ? undefined : "No worksheet in this spreadsheet has Employee ID"} busy={busy} locked={locked}
      sheets={{ worksheets: sheet.worksheets, picked, mode: "many", ready: true, onChange: ids => onSheets(sheet.libraryId, ids) }}
      onRemove={() => onRemove(sheet.libraryId)} />;
  })}</>;
}
