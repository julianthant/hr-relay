import type { RefObject } from "react";
import { Keyboard } from "lucide-react";
import { spreadsheetField } from "../../../models/fields/workbook-fields.js";
import type { TypedInputDraft, UploadRunSurface } from "../../../models/workflow/ingress.js";
import { FailureNotice } from "../../ds/primitives/failure-notice.js";
import { RunList, RunListRow } from "../../ds/primitives/run-list.js";
import { EmptyState, Spinner, Table, TBody, TD, TH, THead, TR, Well } from "../../ds/ui.js";
import { dsIcon } from "../../ds/theme/tokens.js";
import * as launchDraft from "./run-launch-draft-model.js";
import * as launchOptions from "./run-launch-draft-options.js";
import type { LaunchFinalCommand } from "./run-launch-recovery.js";
import { RetryNotice, RunChoice } from "./run-launch-layout.js";
import { RunSpreadsheets } from "./run-start-kit.js";
import { TypedInput } from "./run-start-typed-input.js";
import type { RunInputPreview } from "./run-start-input-preview.js";
import { WorkflowPdfInput } from "./run-start-pdf-input.js";
import type { usePdfRunInput } from "./run-start-pdfs.js";
import { PDF_ROSTER_DESCRIPTIONS, PDF_ROSTER_FIELD, PDF_ROSTER_OPTIONS, currentSavedRoster, hasPdfRosterChoice, pdfRosterMode, pickSavedRoster } from "./run-start-roster-model.js";
import { localLibraries, newestWorksheet, type useRunStartSpreadsheets, type useRunStartWorkbookRows } from "./run-start-spreadsheets-model.js";
import type { RunStartWorkflow } from "./run-start.js";
import { WORKBOOK_ROW_UNAVAILABLE_TEXT, type WorkbookRowChoice } from "./run-workbook-rows-model.js";

export type RunStartInputView = {
  workflow: RunStartWorkflow | undefined;
  workflowId: string;
  inputRun: RunStartWorkflow["inputRun"];
  pdfSurface: UploadRunSurface | undefined;
  pdfInput: ReturnType<typeof usePdfRunInput>;
  draft: launchDraft.LaunchDraft;
  typedValues: TypedInputDraft;
  typedInputRef: RefObject<HTMLTextAreaElement | null>;
  preview: RunInputPreview;
  busy: boolean;
  sending: boolean;
  recovery: LaunchFinalCommand | null;
  spreadsheets: ReturnType<typeof useRunStartSpreadsheets>;
  savedRows: ReturnType<typeof useRunStartWorkbookRows>;
};
type InputUpdate = (change: (current: launchDraft.LaunchDraft) => launchDraft.LaunchDraft) => void;
type InputScope = Readonly<{ view: RunStartInputView; update: InputUpdate; referencesOnly: boolean; locked: boolean }>;

function WorksheetRows({ rows, runCount, worksheetName }: { rows: readonly WorkbookRowChoice[]; runCount: number; worksheetName: string }) {
  if (rows.length === 0) return null;
  const skipped = rows.length - runCount;
  return <>
    <p role="status">{`${runCount} ${runCount === 1 ? "person" : "people"} from ${worksheetName}${skipped > 0 ? `, ${skipped} skipped` : ""}`}</p>
    <Table label="Saved spreadsheet rows"><THead><TR><TH>Source row</TH><TH>Lookup key</TH></TR></THead><TBody>{rows.map(choice => <TR key={JSON.stringify([choice.sheetId, choice.rowId])}>
      <TD>{choice.sourceLabel}</TD>
      <TD className="break-all">{choice.key.state === "available" ? choice.key.value : `Skipped: ${WORKBOOK_ROW_UNAVAILABLE_TEXT[choice.key.reason]}`}</TD></TR>)}</TBody></Table>
  </>;
}

function ReferenceLoading({ description }: { description?: string }) {
  return <RunList title="References" description={description}>
    <div className="flex min-h-[var(--ds-row-h-1)] items-center justify-center"><Spinner label="Loading reference data" /></div>
  </RunList>;
}

function checkControls({ view: { spreadsheets: { checkSheets } }, update }: InputScope) {
  return {
    sheets: checkSheets,
    onAdd: (libraryId: string) => {
      const sheet = checkSheets.find(candidate => candidate.libraryId === libraryId);
      if (sheet === undefined) return;
      const newest = newestWorksheet(sheet.worksheets);
      update(current => launchOptions.pickCheck(current, libraryId, { sheetIds: newest === undefined ? [] : [newest.sheetId] }));
    },
    onSheets: (libraryId: string, sheetIds: readonly string[]) => update(current => {
      const pick = current.checkPicks[libraryId];
      return pick === undefined ? current : launchOptions.pickCheck(current, libraryId, { sheetIds });
    }),
    onRemove: (libraryId: string) => update(current => launchOptions.removeCheck(current, libraryId)),
  };
}

type CheckControls = ReturnType<typeof checkControls>;

function referenceSheets({ library, referenceSources }: RunStartInputView["spreadsheets"]) {
  return localLibraries(library.catalog).map(entry => ({ libraryId: entry.libraryId, name: entry.name, pinned: entry.state.pinned,
    worksheets: referenceSources.filter(source => source.libraryId === entry.libraryId).map(source => source.sheetName) }));
}

const refreshLibrary = ({ spreadsheets: { library } }: RunStartInputView) => () => void library.adapter.refreshCatalog();

function libraryProps({ view, locked }: InputScope) {
  const { library } = view.spreadsheets;
  return { busy: library.catalogRefreshing || library.compatibility === undefined, locked, catalogError: library.catalogError, onRefresh: refreshLibrary(view) };
}

function ReferenceSpreadsheet({ scope, typeId, check }: { scope: InputScope; typeId: string; check: CheckControls | undefined }) {
  const { view: { pdfSurface, pdfInput, spreadsheets, draft: { referenceDrafts, referenceSelections } }, update, referencesOnly, locked } = scope;
  const { library, selectedWorkflow, checkSheets, worksheetSources } = spreadsheets;
  const requiredFields = selectedWorkflow?.requiredWorkbookFields.map(id => spreadsheetField(id).label) ?? [];
  const chosenLibraryId = referenceDrafts[typeId]?.libraryId;
  const selection = referenceSelections[typeId];
  const savedRoster = !referencesOnly && pdfRosterMode(pdfSurface, pdfInput.picks) === "saved";
  return <RunSpreadsheets check={check !== undefined && checkSheets.length > 0 ? check : undefined} {...libraryProps(scope)} inspectWorksheets={referencesOnly}
    reference={{ requiredFields, sheets: referenceSheets(spreadsheets),
      chosenLibraryId, chosenSheetIds: selection?.sheetIds ?? [], several: true,
      selectionStale: savedRoster && selection !== undefined && !currentSavedRoster(spreadsheets, selection),
      worksheets: worksheetSources.map(source => ({ sheetId: source.sheetId, sheetName: source.sheetName })),
      onPick: libraryId => {
        if (library.catalog.some(candidate => candidate.libraryId === libraryId)) update(current => launchOptions.pickReference(current, typeId, libraryId));
      },
      onWorksheets: sheetIds => {
        if (savedRoster) {
          if (locked || chosenLibraryId === undefined) return;
          const picked = pickSavedRoster(spreadsheets, chosenLibraryId, sheetIds);
          if (picked !== undefined) update(current => current.referenceDrafts[typeId]?.libraryId === picked.libraryId
            ? launchOptions.pickWorksheet(current, typeId, picked) : current);
          return;
        }
        const sources = worksheetSources.filter(candidate => sheetIds.includes(candidate.sheetId));
        const [source] = sources;
        if (source !== undefined) update(current => launchOptions.pickWorksheet(current, typeId, { libraryId: source.libraryId, sheetIds: sources.map(picked => picked.sheetId) }));
      },
      onRemove: () => update(current => launchOptions.removeReference(current, typeId)) }} />;
}

function ReferenceControls({ scope, types, withCheck }: { scope: InputScope; types: readonly string[]; withCheck: boolean }) {
  const { library, workbookCheck } = scope.view.spreadsheets;
  const check = withCheck && workbookCheck !== undefined ? checkControls(scope) : undefined;
  if (types.length === 0) {
    if (check === undefined) return null;
    if (library.catalogLoading) return <ReferenceLoading description="Optional." />;
    return <RunSpreadsheets check={check} {...libraryProps(scope)} />;
  }
  if (library.catalogLoading) return <ReferenceLoading />;
  return <>{types.map(typeId => <ReferenceSpreadsheet key={typeId} scope={scope} typeId={typeId} check={check} />)}</>;
}

function SavedRowsInput({ scope, typeId }: { scope: InputScope; typeId: string }) {
  const { spreadsheets: { library, worksheetSources }, savedRows: { rowLibrary, workbookRows, rowsToRun }, draft: { referenceSelections }, sending } = scope.view;
  const rowChoices = workbookRows.state === "ready" ? workbookRows.choices : [];
  const worksheetName = worksheetSources.filter(source => referenceSelections[typeId]?.sheetIds.includes(source.sheetId)).map(source => source.sheetName).join(", ");
  return <>
    <ReferenceControls scope={scope} types={[typeId]} withCheck />
    {library.catalogRefreshing && <p role="status">Refreshing reference data. Rows are paused.</p>}
    {workbookRows.state === "loading" && <div className="flex min-h-[var(--ds-row-h-1)] items-center justify-center"><Spinner label="Loading saved rows" /></div>}
    {workbookRows.state === "error" && <FailureNotice sentence={`Couldn't read the rows of ${rowLibrary?.name ?? "the saved spreadsheet"}: ${workbookRows.error}`}
      action={{ label: "Refresh reference data", disabled: sending, onClick: refreshLibrary(scope.view) }} />}
    {workbookRows.state === "ready" && rowChoices.length === 0 && <EmptyState title="No saved data rows" description="This spreadsheet has only headers." />}
    <WorksheetRows rows={rowChoices} runCount={rowsToRun.length} worksheetName={worksheetName} />
  </>;
}

function RosterChoice({ scope }: { scope: InputScope }) {
  const { view: { pdfSurface, pdfInput, spreadsheets: { selectedWorkflow } }, update, locked } = scope;
  const mode = pdfRosterMode(pdfSurface, pdfInput.picks);
  if (mode === null) return null;
  const typeId = selectedWorkflow?.workbookReference?.id;
  return <RunList label="Roster">
    <RunListRow title="Roster" description={PDF_ROSTER_DESCRIPTIONS[mode]}>
      <RunChoice locked={locked} label="Roster" value={mode} options={PDF_ROSTER_OPTIONS} onChange={next => {
        if (next === "none" && typeId !== undefined) update(current => launchOptions.removeReference(current, typeId));
        pdfInput.pick(PDF_ROSTER_FIELD, next);
      }} />
    </RunListRow>
  </RunList>;
}

function InputSource({ scope }: { scope: InputScope }) {
  const { view, update } = scope;
  const { pdfSurface, pdfInput, inputRun, workflow, busy, sending, savedRows: { rowCapability, workbookRows } } = view;
  if (pdfSurface !== undefined) {
    return <WorkflowPdfInput files={pdfInput.draft?.files.map(file => ({ name: file.source.fileName, size: file.source.artifact.bytes })) ?? []}
      busy={busy || sending || pdfInput.loading} onChoose={files => { void pdfInput.choose(pdfSurface, files); }} onRemove={pdfInput.remove} onClear={pdfInput.clear} />;
  }
  if (inputRun.state !== "present") {
    return <Well>
      <EmptyState className="p-[var(--ds-space-base)]" icon={<Keyboard aria-hidden className={dsIcon.lg} />} title="No typed start for this workflow" description={inputRun.reason} />
    </Well>;
  }
  return <TypedInput
    surface={inputRun.surface}
    workflowId={view.workflowId}
    text={view.draft.text}
    onText={next => update(current => launchOptions.changeText(current, next))}
    preview={view.preview}
    inputRef={view.typedInputRef}
    draft={view.typedValues}
    locked={sending}
    rows={rowCapability === undefined ? undefined : { input: <SavedRowsInput scope={scope} typeId={rowCapability.typeId} />, ownNotice: workbookRows.state === "error" }}
    onValue={(field, value) => { if (workflow !== undefined) update(current => launchDraft.changeTypedValue(current, workflow, field, value)); }}
  />;
}

export function RunStartInput({ view, update, referencesOnly = false }: { view: RunStartInputView; update: InputUpdate; referencesOnly?: boolean }) {
  const { spreadsheets: { compatibilityMissing, requiredTypes }, savedRows: { rowCapability } } = view;
  const locked = referencesOnly || view.sending;
  const refusal = compatibilityMissing ? <RetryNotice sentence="Spreadsheets can't be checked." onRetry={locked ? undefined : refreshLibrary(view)} /> : null;
  if (refusal !== null && (referencesOnly || !hasPdfRosterChoice(view.pdfSurface))) return refusal;
  const scope: InputScope = { view, update, referencesOnly, locked };
  if (referencesOnly) return <ReferenceControls scope={scope} types={requiredTypes} withCheck={false} />;
  return (
    <section aria-label="Input" className="launch-form-sections flex min-h-0 flex-1 flex-col">
      <InputSource scope={scope} />
      <RosterChoice scope={scope} />
      {refusal ?? <ReferenceControls scope={scope} types={requiredTypes.filter(typeId => typeId !== rowCapability?.typeId)} withCheck={rowCapability === undefined} />}
    </section>
  );
}
