import type { RefObject } from "react";
import { Keyboard } from "lucide-react";
import { spreadsheetField } from "../../../models/fields/workbook-fields.js";
import type { TypedInputDraft, UploadRunSurface } from "../../../models/workflow/ingress.js";
import { FailureNotice } from "../../ds/primitives/failure-notice.js";
import { RunList } from "../../ds/primitives/run-list.js";
import { EmptyState, Spinner, Table, TBody, TD, TH, THead, TR, Well } from "../../ds/ui.js";
import { dsIcon } from "../../ds/theme/tokens.js";
import * as launchDraft from "./run-launch-draft-model.js";
import * as launchOptions from "./run-launch-draft-options.js";
import { RetryNotice } from "./run-launch-layout.js";
import { RunSpreadsheets } from "./run-start-kit.js";
import { TypedInput } from "./run-start-typed-input.js";
import type { RunInputPreview } from "./run-start-input-preview.js";
import { WorkflowPdfInput } from "./run-start-pdf-input.js";
import type { usePdfRunInput } from "./run-start-pdfs.js";
import { initialWorksheetDraft, localLibraries, newestWorksheet, type useRunStartSpreadsheets, type useRunStartWorkbookRows } from "./run-start-spreadsheets-model.js";
import type { RunStartWorkflow } from "./run-start.js";
import { rowsFailureSentence, workbookRowLookupText, workbookRowsRunCount, type WorkbookRowChoice } from "./run-workbook-rows-model.js";

export type RunStartInputView = {
  workflow: RunStartWorkflow | undefined;
  workflowId: string;
  inputRun: RunStartWorkflow["inputRun"];
  pdfSurface: UploadRunSurface | undefined;
  pdfInput: ReturnType<typeof usePdfRunInput>;
  draft: launchDraft.LaunchDraft;
  typedValues: TypedInputDraft;
  errorId?: string | undefined;
  typedInputRef: RefObject<HTMLTextAreaElement | null>;
  preview: RunInputPreview;
  busy: boolean;
  sending: boolean;
  spreadsheets: ReturnType<typeof useRunStartSpreadsheets>;
  savedRows: ReturnType<typeof useRunStartWorkbookRows>;
};
type InputUpdate = (change: (current: launchDraft.LaunchDraft) => launchDraft.LaunchDraft) => void;
type InputScope = Readonly<{ view: RunStartInputView; update: InputUpdate; referencesOnly: boolean; locked: boolean }>;

export function WorksheetRows({ rows, preview, worksheetName }: { rows: readonly WorkbookRowChoice[]; preview: RunInputPreview; worksheetName?: string }) {
  const count = workbookRowsRunCount(rows, preview);
  const skipped = rows.length - count;
  const saved = worksheetName !== undefined;
  if (!saved && skipped === 0) return null;
  const shown = saved ? rows : rows.filter(choice => workbookRowLookupText(choice, preview).startsWith("Skipped:"));
  if (shown.length === 0) return null;
  const label = saved ? "Saved spreadsheet rows" : "Skipped spreadsheet rows";
  const content = <>
    <p role="status">{saved ? `${count} ${count === 1 ? "person" : "people"} from ${worksheetName}${skipped > 0 ? `, ${skipped} skipped` : ""}` : `${skipped} skipped`}</p>
    <Table label={label} on="panel" density="tight">
      <THead><TR><TH>Source row</TH><TH>Lookup key</TH></TR></THead>
      <TBody>{shown.map(choice => <TR key={JSON.stringify([choice.sheetId, choice.rowId])}>
        <TD>{choice.sourceLabel}</TD>
        <TD className="[overflow-wrap:anywhere]">{workbookRowLookupText(choice, preview)}</TD>
      </TR>)}</TBody>
    </Table>
  </>;
  return saved ? content : <section aria-label={label} className="launch-section">{content}</section>;
}

function ReferenceLoading({ optional }: { optional?: boolean }) {
  return <RunList title="References" optional={optional}>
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
  const { view: { spreadsheets, draft }, referencesOnly } = scope;
  const { referenceDrafts, referenceSelections } = draft;
  const update: InputUpdate = change => scope.update(current => current === draft ? change(current) : current);
  const { selectedWorkflow, checkSheets, worksheetSources } = spreadsheets;
  const requiredFields = selectedWorkflow?.requiredWorkbookFields.map(id => spreadsheetField(id).label) ?? [];
  return <RunSpreadsheets check={check !== undefined && checkSheets.length > 0 ? check : undefined} {...libraryProps(scope)} inspectWorksheets={referencesOnly}
    reference={{ requiredFields, sheets: referenceSheets(spreadsheets),
      chosenLibraryId: referenceDrafts[typeId]?.libraryId, chosenSheetIds: referenceSelections[typeId]?.sheetIds ?? [], several: true,
      worksheets: worksheetSources.map(source => ({ sheetId: source.sheetId, sheetName: source.sheetName })),
      onPick: libraryId => {
        const picked = initialWorksheetDraft(launchOptions.pickReference(draft, typeId, libraryId), spreadsheets);
        if (picked.referenceSelections[typeId] !== undefined) update(() => picked);
      },
      onWorksheets: sheetIds => {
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
    if (library.catalogLoading) return <ReferenceLoading optional />;
    return <RunSpreadsheets check={check} {...libraryProps(scope)} />;
  }
  if (library.catalogLoading) return <ReferenceLoading />;
  return <>{types.map(typeId => <ReferenceSpreadsheet key={typeId} scope={scope} typeId={typeId} check={check} />)}</>;
}

function SavedRowsInput({ scope, typeId }: { scope: InputScope; typeId: string }) {
  const { spreadsheets: { library, worksheetSources }, savedRows: { rowLibrary, workbookRows }, draft: { referenceSelections }, preview, sending } = scope.view;
  const rowChoices = workbookRows.state === "ready" ? workbookRows.choices : [];
  const optional = typeId === scope.view.spreadsheets.workbookCheck?.id;
  const worksheetName = optional
    ? scope.view.spreadsheets.checkSheets
      .flatMap(sheet => sheet.worksheets
        .filter(worksheet => sheet.pickedSheetIds?.includes(worksheet.sheetId))
        .map(worksheet => worksheet.sheetName))
      .join(", ")
    : worksheetSources
      .filter(source => referenceSelections[typeId]?.sheetIds.includes(source.sheetId))
      .map(source => source.sheetName)
      .join(", ");
  return <>
    <div className="flex min-w-0 flex-col gap-2">
      <ReferenceControls scope={scope} types={optional ? [] : [typeId]} withCheck />
      {workbookRows.state === "error" && <FailureNotice form="row" sentence={rowsFailureSentence(rowLibrary?.name, workbookRows.error)}
        action={{ label: "Retry", disabled: sending, onClick: refreshLibrary(scope.view) }} />}
    </div>
    {optional && Object.keys(scope.view.draft.checkPicks).length > 1 && <FailureNotice form="row" sentence="Choose worksheets from one spreadsheet to start saved rows." />}
    {library.catalogRefreshing && <p role="status">Refreshing reference data. Rows are paused.</p>}
    {workbookRows.state === "loading" && <div className="flex min-h-[var(--ds-row-h-1)] items-center justify-center"><Spinner label="Loading saved rows" /></div>}
    {workbookRows.state === "ready" && rowChoices.length === 0 && <EmptyState title="No saved data rows" description="This spreadsheet has only headers." />}
    <WorksheetRows rows={rowChoices} preview={preview} worksheetName={worksheetName} />
  </>;
}

function InputSource({ scope }: { scope: InputScope }) {
  const { view, update } = scope;
  const { pdfSurface, pdfInput, inputRun, workflow, busy, sending, spreadsheets, savedRows: { rowCapability, workbookRows } } = view;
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
    key={view.workflowId}
    text={view.draft.text}
    onText={next => update(current => launchOptions.changeText(current, next))}
    preview={view.preview}
    footerErrorId={view.errorId}
    inputRef={view.typedInputRef}
    draft={view.typedValues}
    locked={sending}
    rows={rowCapability === undefined ? undefined : { input: <SavedRowsInput scope={scope} typeId={rowCapability.typeId} />,
      ownNotice: workbookRows.state === "error" || workbookRows.state === "loading" || spreadsheets.library.catalogRefreshing || view.preview.rowProblems !== undefined }}
    onValue={(field, value) => { if (workflow !== undefined) update(current => launchDraft.changeTypedValue(current, workflow, field, value)); }}
  />;
}

export function RunStartInput({ view, update, referencesOnly = false }: { view: RunStartInputView; update: InputUpdate; referencesOnly?: boolean }) {
  const { spreadsheets: { compatibilityMissing, requiredTypes, workbookCheck }, savedRows: { rowCapability }, inputRun } = view;
  const optionalRows = inputRun.state === "present" && inputRun.surface.workbookRows !== undefined && inputRun.surface.workbookRows.typeId === workbookCheck?.id;
  const locked = referencesOnly || view.sending;
  if (compatibilityMissing) return <RetryNotice sentence="Spreadsheets cannot be checked" onRetry={locked ? undefined : refreshLibrary(view)} />;
  const scope: InputScope = { view, update, referencesOnly, locked };
  if (referencesOnly) return <ReferenceControls scope={scope} types={requiredTypes} withCheck={false} />;
  return (
    <section aria-label="Input" className="launch-form-sections flex min-h-0 flex-1 flex-col">
      <InputSource scope={scope} />
      {optionalRows && rowCapability === undefined && <p className="text-caption text-ui-muted">Or choose a spreadsheet</p>}
      <ReferenceControls scope={scope} types={requiredTypes.filter(typeId => typeId !== rowCapability?.typeId)} withCheck={rowCapability === undefined} />
    </section>
  );
}
