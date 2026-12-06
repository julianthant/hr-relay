import type { RefObject, ReactNode } from "react";
import { CircleAlert, X } from "lucide-react";
import { useEffect, useId, useMemo } from "react";
import type { InputRunSurface, TypedDateControl, TypedInputDraft } from "../../../models/workflow/ingress.js";
import { cn } from "../../lib/utils.js";
import {
  DateInput,
  IconButton,
  Switch,
  Textarea,
  dsIcon,
} from "../../ds/ui.js";
import { newestWorksheet } from "./run-start-spreadsheets-model.js";
import { FailureNotice } from "../../ds/primitives/failure-notice.js";
import { RunList, RunListRow, RunSection } from "../../ds/primitives/run-list.js";
import { RunChoice } from "./run-launch-layout.js";
import { MAX_SELECTED_WORKBOOK_SOURCES } from "../../../rules/spreadsheets/workbook-size.js";
import { SpreadsheetPicker, SpreadsheetRow, SpreadsheetSection, type PickerOption, type SheetWorksheet } from "./run-spreadsheet-picker.js";
import { typedInputMode, typedInputDefaults, inputRunFieldLabel, type RunInputPreview } from "./run-start-model.js";

export { StepOmissionFactsForm } from "./run-start-omission-facts.js";

/** The failed spreadsheet list, drawn under its own heading with no empty card. */
function ReferenceFailure({ locked, onRefresh }: { locked: boolean; onRefresh: () => void }) {
  return <FailureNotice sentence="Couldn't load spreadsheets." {...(locked ? {} : { action: { label: "Retry", onClick: onRefresh } })} />;
}

/** The approved grey lines under the Lookup rows, by the mode label or control field they describe. */
const INPUT_NOTES: Readonly<Record<string, string>> = { "Lookup mode": "Search by ID or name, or match on details.", crmCheck: "Cross-check each person against CRM.", effectiveDate: "The day the change takes effect." };

/** The approved Lookup / Input / Parsed input layout, used by the served Run and Rerun dialogs and the design preview alike. */
export function TypedInput({
  surface,
  workflowId,
  text,
  onText,
  preview,
  inputRef,
  autoFocus = true,
  draft = {},
  locked = false,
  onValue,
  rowInput,
  rowsOwnNotice = false,
}: {
  rowInput?: ReactNode;
  /** The row input already shows its own read failure. */
  rowsOwnNotice?: boolean;
  /** Focus the box on mount; Rerun leaves focus to the dialog, which puts it on Close. */
  autoFocus?: boolean;
  surface: InputRunSurface;
  workflowId: string;
  text: string;
  onText: (next: string) => void;
  preview: RunInputPreview;
  draft?: TypedInputDraft;
  /** A start is out; nothing here changes. */
  locked?: boolean;
  onValue?: (field: string, value: string | boolean) => void;
  /** the dialog's handle on the box, so an exit from a banner can focus it */
  inputRef?: RefObject<HTMLTextAreaElement | null>;
}) {
  const errorBase = useId();
  const declaration = surface.typedInput;
  const values = declaration === undefined ? draft : { ...typedInputDefaults(declaration), ...draft };
  const mode = declaration === undefined ? undefined : typedInputMode(declaration, values);
  const inputControls = declaration?.controls.filter(control => control.placement === "input" && control.modes.includes(mode?.value ?? "")) ?? [];
  const switches = inputControls.filter(control => !("kind" in control));
  const dates = inputControls.filter((control): control is TypedDateControl => "kind" in control);
  const editableParser = declaration === undefined ? surface.parser : mode?.parser.kind === "entries" ? mode.parser.spec : undefined;
  const separator = editableParser?.split.kind === "delimited"
    ? editableParser.split.delimiters.find(delimiter => declaration?.modes.some(candidate =>
      candidate.parser.kind === "name-tuple" && candidate.parser.delimiter === delimiter))
      ?? (editableParser.split.delimiters.includes("\n") ? "\n" : editableParser.split.delimiters[0])
    : "";
  const entryText = (entries: RunInputPreview["entries"]) => entries.map(entry => entry.sourceText).join(separator);
  const inputLabel = mode?.inputLabel ?? inputRunFieldLabel(surface.parser);
  const box = <Textarea key={workflowId} ref={inputRef} autoFocus={autoFocus} rows={4} value={text} disabled={locked} aria-label={inputLabel}
      placeholder={mode?.placeholder ?? (inputRunFieldLabel(surface.parser) === "Kuali ID" ? surface.placeholder.replaceAll("Kuali document numbers", "Kuali IDs") : surface.placeholder)}
      onChange={event => onText(event.target.value)}
      onBlur={() => {
        if (editableParser !== undefined && preview.problem === null) {
          const normalized = entryText(preview.entries);
          if (normalized !== text) onText(normalized);
        }
      }} />;
  return <>
    {declaration && <>
      {(declaration.submitsMode !== false || switches.length > 0) && <RunList title="Lookup">
        {declaration.submitsMode !== false && <RunListRow title={declaration.modeLabel} description={INPUT_NOTES[declaration.modeLabel]}>
          <RunChoice locked={locked} label={declaration.modeLabel} value={mode?.value ?? ""}
            options={declaration.modes.map(candidate => ({ value: candidate.value, label: candidate.label }))}
            onChange={value => onValue?.(declaration.modeField, value)} />
        </RunListRow>}
        {switches.map(control =>
          <RunListRow key={control.field} title={control.label} description={INPUT_NOTES[control.field]}>
            <Switch hideLabel disabled={locked} label={control.label} checked={values[control.field] === true} onCheckedChange={value => onValue?.(control.field, value)} className="!min-h-0 !w-auto !py-0" />
          </RunListRow>)}
      </RunList>}
      {dates.length > 0 && <RunList title="Dates">
        {dates.map(control =>
          <RunListRow key={control.field} title={control.label} description={INPUT_NOTES[control.field]}>
            <div className="w-[var(--ds-w-body-control-standard)]"><DateInput className="w-full" hideLabel disabled={locked} label={control.label} required={control.required} textEntry textDateFormat="MM/DD/YYYY"
              value={typeof values[control.field] === "string" ? String(values[control.field]) : ""} onChange={next => onValue?.(control.field, next)}
              {...(preview.dateProblems?.[control.field] === undefined ? {} : { errorId: `${errorBase}-${control.field}` })} />
              {preview.dateProblems?.[control.field] !== undefined && <p id={`${errorBase}-${control.field}`} role="alert" className="m-0 mt-1 text-caption text-ui-danger">{preview.dateProblems[control.field]}</p>}</div>
          </RunListRow>)}
      </RunList>}
    </>}
    {rowInput === undefined ? <RunSection title="Input" description={`${inputLabel}.`}>{box}{preview.problem !== null && preview.dateProblems === undefined && <p role="alert" className="m-0 text-caption text-ui-danger">{preview.problem}</p>}</RunSection>
      : <>{rowInput}{preview.problem !== null && !rowsOwnNotice && <FailureNotice sentence={preview.problem} />}</>}
    {rowInput === undefined && preview.entries.length > 0 && <RunList title="Parsed input" label="Parsed input" aside={`${preview.entries.length} ${preview.entries.length === 1 ? "run" : "runs"}`}>
      {preview.entries.map(entry => <RunListRow key={entry.index} title={<span className={cn("font-mono", preview.problem !== null && (preview.refusedIndexes === undefined || preview.refusedIndexes.includes(entry.index)) && "text-ui-danger")}>{entry.sourceText}</span>}>
        {preview.problem !== null && preview.refusedIndexes?.includes(entry.index) === true && <span className="flex items-center gap-2 text-body text-ui-secondary"><CircleAlert aria-hidden className={`${dsIcon.md} text-ui-danger`} />Not valid</span>}
        {editableParser !== undefined && <IconButton size="xs" label={`Remove ${entry.sourceText}`} disabled={locked} icon={<X aria-hidden className={dsIcon.md} />}
          onClick={() => {
            onText(entryText(preview.entries.filter(candidate => candidate.index !== entry.index)));
            inputRef?.current?.focus();
          }} />}
      </RunListRow>)}
    </RunList>}
  </>;
}

export interface ReferenceSheet { readonly libraryId: string; readonly name: string; readonly pinned?: boolean; readonly worksheets: readonly string[] }
/** One library spreadsheet that fits the optional check, as the card draws it: its worksheets that map the key field. `pickedSheetIds` is absent while the row is unpicked. */
export interface CheckSheet {
  readonly libraryId: string; readonly name: string; readonly pinned: boolean;
  readonly version: number;
  readonly worksheets: readonly ReferenceWorksheet[]; readonly worksheetsState: "loading" | "ready" | "error";
  readonly pickedSheetIds?: readonly string[]; readonly onRetry?: () => void;
}
export type ReferenceWorksheet = SheetWorksheet;

/** The reference spreadsheet a run looks people up in: one per run, with the worksheets that carry the key fields. `several` lets more than one be chosen. */
export interface RunReferenceSheet {
  readonly requiredLabel: string; readonly sheets: readonly ReferenceSheet[];
  readonly chosenLibraryId?: string | undefined; readonly chosenSheetIds: readonly string[]; readonly several: boolean;
  readonly worksheets: readonly ReferenceWorksheet[]; readonly worksheetsState: "loading" | "ready" | "error"; readonly worksheetsError: string | null;
  readonly onPick: (libraryId: string) => void; readonly onWorksheets: (sheetIds: readonly string[]) => void; readonly onRemove: () => void;
}

/** The served Run and Rerun dialogs' one Spreadsheets field: the reference spreadsheet the run looks people up in and the optional extra spreadsheets it checks each person against. One Add spreadsheet button: it fills the reference first, then adds checks; with no check available it changes the reference. */
export function RunSpreadsheets({ reference, check, busy: reading, locked = false, catalogError, onRefresh, inspectWorksheets = false }: {
  reference?: RunReferenceSheet | undefined; check?: { readonly sheets: readonly CheckSheet[] } & CheckCallbacks | undefined;
  busy: boolean; locked?: boolean; catalogError: string | null; onRefresh: () => void; inspectWorksheets?: boolean;
}) {
  const busy = reading || locked;
  const chosen = reference?.sheets.find(sheet => sheet.libraryId === reference.chosenLibraryId);
  const chosenSheetIds = reference?.chosenSheetIds ?? [];
  const referenceWorksheets = reference?.worksheets;
  const worksheets = useMemo(() => referenceWorksheets ?? [], [referenceWorksheets]);
  const worksheetsState = reference?.worksheetsState ?? "ready";
  const missingSheet = !chosenSheetIds.every(sheetId => worksheets.some(sheet => sheet.sheetId === sheetId));
  const onWorksheets = reference?.onWorksheets;
  const unpicked = chosenSheetIds.length === 0;
  useEffect(() => {
    const newest = newestWorksheet(worksheets);
    if (onWorksheets !== undefined && unpicked && worksheetsState === "ready" && newest !== undefined) onWorksheets([newest.sheetId]);
  }, [unpicked, worksheetsState, worksheets, onWorksheets]);
  const title = "References";
  const description = reference === undefined ? "Optional." : "";
  if (catalogError) return <div className="flex min-w-0 flex-col gap-3"><RunSection title={title} description={description}><ReferenceFailure locked={locked} onRefresh={onRefresh} /></RunSection></div>;
  const addsCheck = check !== undefined && (reference === undefined || chosen !== undefined);
  const referenceOptions = reference === undefined ? [] : reference.sheets.map((sheet): PickerOption => {
    const disabled = sheet.worksheets.length === 0;
    return { libraryId: sheet.libraryId, name: sheet.name, pinned: sheet.pinned === true, disabled,
      ...(disabled ? { description: `No worksheet has ${reference.requiredLabel}` } : {}) };
  });
  const picker = addsCheck
    ? <SpreadsheetPicker label="Add spreadsheet" options={checkOptions(check.sheets)} busy={busy} onPick={check.onAdd} />
    : <SpreadsheetPicker label={chosen ? "Change spreadsheet" : "Add spreadsheet"} options={referenceOptions} busy={busy}
      onPick={libraryId => reference?.onPick(libraryId)} />;
  const note = worksheetsState === "loading" ? "Loading worksheets…"
    : worksheetsState === "ready" && missingSheet ? (inspectWorksheets ? "A saved worksheet is unavailable." : "Previous worksheet unavailable; choose again") : undefined;
  return <div className="flex min-w-0 flex-col gap-3">
    <SpreadsheetSection title={title} description={description} picker={inspectWorksheets ? null : picker}>
      {(reference !== undefined && chosen !== undefined || check?.sheets.some(sheet => sheet.pickedSheetIds !== undefined)) && <>
      {reference !== undefined && chosen && <SpreadsheetRow name={chosen.name} note={note}
        worksheets={worksheets} picked={chosenSheetIds} mode={reference.several ? "many" : "one"} max={reference.several ? MAX_SELECTED_WORKBOOK_SOURCES : undefined} busy={busy} locked={locked} worksheetsReady={worksheetsState === "ready" && !reading}
        inspectWorksheets={inspectWorksheets}
        onWorksheets={reference.onWorksheets} onRemove={reference.onRemove} />}
      {check !== undefined && <CheckPickedRows busy={busy} locked={locked} {...check} />}
      </>}
    </SpreadsheetSection>
    {reference !== undefined && worksheetsState === "error" && <p role="alert" className="m-0 text-caption text-ui-danger">{reference.worksheetsError}</p>}
    {reference !== undefined && chosen && worksheetsState === "ready" && worksheets.length === 0 && <p role="status" className="m-0 text-caption text-ui-muted">No worksheets in this spreadsheet have {reference.requiredLabel}.</p>}
  </div>;
}

interface CheckCallbacks {
  onAdd: (libraryId: string) => void;
  onSheets: (libraryId: string, sheetIds: readonly string[]) => void; onRemove: (libraryId: string) => void;
}

const checkOptions = (sheets: readonly CheckSheet[]): PickerOption[] => sheets.filter(sheet => sheet.pickedSheetIds === undefined)
  .map(sheet => ({ libraryId: sheet.libraryId, name: sheet.name, pinned: sheet.pinned, disabled: false }));

/** The picked spreadsheets of the optional check, one row each. */
function CheckPickedRows({ sheets, busy, locked, onSheets, onRemove }: { sheets: readonly CheckSheet[]; busy: boolean; locked: boolean } & Omit<CheckCallbacks, "onAdd">) {
  return <>{sheets.filter(sheet => sheet.pickedSheetIds !== undefined).map(sheet => {
    const picked = sheet.pickedSheetIds ?? [];
    const names = sheet.worksheets.filter(worksheet => picked.includes(worksheet.sheetId));
    const note = sheet.worksheetsState === "loading" ? "Loading worksheets…" : sheet.worksheetsState === "error" ? "Worksheets unavailable" : names.length === 0 ? "No worksheet in this spreadsheet has Employee ID" : undefined;
    return <SpreadsheetRow key={sheet.libraryId} name={sheet.name} note={note} onRetry={sheet.onRetry}
      worksheets={sheet.worksheets} picked={picked} mode="many" busy={busy} locked={locked} worksheetsReady={sheet.worksheetsState === "ready"}
      onWorksheets={ids => onSheets(sheet.libraryId, ids)} onRemove={() => onRemove(sheet.libraryId)} />;
  })}</>;
}
