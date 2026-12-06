import type { RefObject } from "react";
import { Keyboard } from "lucide-react";
import { spreadsheetField } from "../../../models/fields/workbook-fields.js";
import type { TypedInputDraft, UploadRunSurface } from "../../../models/workflow/ingress.js";
import { FailureNotice } from "../../ds/primitives/failure-notice.js";
import { RunList } from "../../ds/primitives/run-list.js";
import { EmptyState, Spinner, Table, TBody, TD, TH, THead, TR, Well, dsIcon } from "../../ds/ui.js";
import * as launchDraft from "./run-launch-draft-model.js";
import type { LaunchFinalCommand } from "./run-launch-recovery.js";
import { RunSpreadsheets, TypedInput } from "./run-start-kit.js";
import type { RunInputPreview } from "./run-start-model.js";
import { WorkflowPdfInput } from "./run-start-pdf-input.js";
import type { usePdfRunInput } from "./run-start-pdfs.js";
import { newestWorksheet, type useRunStartSpreadsheets, type useRunStartWorkbookRows } from "./run-start-spreadsheets-model.js";
import type { RunStartWorkflow } from "./run-start.js";
import { WORKBOOK_ROW_UNAVAILABLE_TEXT, type WorkbookRowChoice } from "./run-workbook-rows-model.js";

/** Every row of the picked worksheet, read-only: rows without a usable lookup key are listed as skipped. */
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

export function RunStartInput({
  workflow, workflowId, inputRun, pdfSurface, pdfInput, draft: { text, referenceDrafts, referenceSelections },
  typedValues, typedInputRef, preview, busy, sending, update, referencesOnly = false,
  spreadsheets: { library, selectedWorkflow, workbookCheck, requiredTypes, compatibilityMissing, referenceSources, checkSheets, worksheetSources },
  savedRows: { rowCapability, rowLibrary, workbookRows, rowsToRun },
}: {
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
  update: (change: (current: launchDraft.LaunchDraft) => launchDraft.LaunchDraft) => void;
  spreadsheets: ReturnType<typeof useRunStartSpreadsheets>;
  savedRows: ReturnType<typeof useRunStartWorkbookRows>;
  referencesOnly?: boolean;
}) {
  const rowChoices = workbookRows.state === "ready" ? workbookRows.choices : [];
  const worksheetName = worksheetSources.filter(source => referenceSelections[rowCapability?.typeId ?? ""]?.sheetIds.includes(source.sheetId)).map(source => source.sheetName).join(", ");
  const referencesLocked = referencesOnly || sending;
  if (compatibilityMissing) return <FailureNotice sentence="Spreadsheets can't be checked." {...(referencesLocked ? {} : { action: { label: "Retry", onClick: () => void library.adapter.refreshCatalog() } })} />;
  const checkBusy = library.catalogRefreshing || library.compatibility === undefined;
  const checkHandlers = {
    onAdd: (libraryId: string) => { const sheet = checkSheets.find(candidate => candidate.libraryId === libraryId);
      if (sheet !== undefined) update(current => launchDraft.pickCheck(current, libraryId, { sheetIds: [newestWorksheet(sheet.worksheets)].flatMap(worksheet => worksheet === undefined ? [] : [worksheet.sheetId]) })); },
    onSheets: (libraryId: string, sheetIds: readonly string[]) => update(current => {
      const pick = current.checkPicks[libraryId];
      return pick === undefined ? current : launchDraft.pickCheck(current, libraryId, { sheetIds });
    }),
    onRemove: (libraryId: string) => update(current => launchDraft.removeCheck(current, libraryId)),
  };
  const requiredLabelOf = (labels: readonly string[]) => labels.length > 1 ? `${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1]}` : labels.join('');
  const referenceLoading = (description?: string) => <RunList title="References" description={description}>
    <div className="flex min-h-[var(--ds-row-h-1)] items-center justify-center"><Spinner label="Loading reference data" /></div>
  </RunList>;
  /** The one Spreadsheets field: the reference spreadsheet a run looks people up in and, when the workflow allows, the extra spreadsheets it checks each person against. */
  const referenceControls = (types: readonly string[], withCheck: boolean) => {
    const check = withCheck && workbookCheck !== undefined ? { sheets: checkSheets, ...checkHandlers } : undefined;
    if (types.length === 0) return check === undefined ? undefined : library.catalogLoading ? referenceLoading("Optional.")
      : <RunSpreadsheets check={check} busy={checkBusy} locked={referencesLocked} catalogError={library.catalogError} onRefresh={() => void library.adapter.refreshCatalog()} />;
    if (library.catalogLoading) return referenceLoading();
    return <>{types.map(typeId => {
      const draft = referenceDrafts[typeId];
      const sheetOptions = worksheetSources;
      const requiredFields = selectedWorkflow?.requiredWorkbookFields.map(id => spreadsheetField(id).label) ?? [];
      const sheets = library.catalog.filter(entry => entry.state.origin.kind === 'local' && !entry.state.removed).map(entry => ({ libraryId: entry.libraryId, name: entry.name, pinned: entry.state.pinned,
        worksheets: referenceSources.filter(source => source.libraryId === entry.libraryId).map(source => source.sheetName) }));
      return <RunSpreadsheets key={typeId} check={check !== undefined && checkSheets.length > 0 ? check : undefined} busy={library.catalogRefreshing || library.compatibility === undefined} locked={referencesLocked} catalogError={library.catalogError}
        onRefresh={() => void library.adapter.refreshCatalog()} inspectWorksheets={referencesOnly}
        reference={{ requiredLabel: requiredLabelOf(requiredFields), sheets, chosenLibraryId: draft?.libraryId, chosenSheetIds: referenceSelections[typeId]?.sheetIds ?? [], several: true,
          worksheets: sheetOptions.map(source => ({ sheetId: source.sheetId, sheetName: source.sheetName })), worksheetsState: "ready", worksheetsError: null,
          onPick: libraryId => {
            const entry = library.catalog.find(candidate => candidate.libraryId === libraryId);
            if (entry !== undefined) update(current => launchDraft.pickReference(current, typeId, libraryId));
          },
          onWorksheets: sheetIds => {
            const sources = sheetOptions.filter(candidate => sheetIds.includes(candidate.sheetId));
            const [source] = sources;
            if (source !== undefined) update(current => launchDraft.pickWorksheet(current, typeId, { libraryId: source.libraryId, sheetIds: sources.map(picked => picked.sheetId) }));
          },
          onRemove: () => update(current => launchDraft.removeReference(current, typeId)) }} />;
    })}</>;
  };
  if (referencesOnly) return referenceControls(requiredTypes, false);
  return (
                <section aria-label="Input" className="launch-form-sections flex min-h-0 flex-1 flex-col">
                  {pdfSurface !== undefined ? <>
                    <WorkflowPdfInput files={pdfInput.draft?.files.map(file => ({ name: file.source.fileName, size: file.source.artifact.bytes })) ?? []}
                      busy={busy || sending || pdfInput.loading} onChoose={files => { void pdfInput.choose(pdfSurface, files); }} onRemove={pdfInput.remove} onClear={pdfInput.clear} />
                  </> : inputRun.state === "present" ? (
                    <TypedInput
                      surface={inputRun.surface}
                      workflowId={workflowId}
                      text={text}
                      onText={next => update(current => launchDraft.changeText(current, next))}
                      preview={preview}
                      inputRef={typedInputRef}
                      autoFocus
                      draft={typedValues}
                      locked={sending}
                      rowsOwnNotice={workbookRows.state === "error"}
                      rowInput={rowCapability === undefined ? undefined : <>
                        {referenceControls([rowCapability.typeId], true)}
                        {library.catalogRefreshing && <p role="status">Refreshing reference data. Rows are paused.</p>}
                        {workbookRows.state === "loading" && <div className="flex min-h-[var(--ds-row-h-1)] items-center justify-center"><Spinner label="Loading saved rows" /></div>}
                        {workbookRows.state === "error" && <FailureNotice sentence={`Couldn't read the rows of ${rowLibrary?.name ?? "the saved spreadsheet"}: ${workbookRows.error}`} action={{ label: "Refresh reference data", disabled: sending, onClick: () => void library.adapter.refreshCatalog() }} />}
                        {workbookRows.state === "ready" && rowChoices.length === 0 && <EmptyState title="No saved data rows" description="This spreadsheet has only headers." />}
                        <WorksheetRows rows={rowChoices} runCount={rowsToRun.length} worksheetName={worksheetName} />
                      </>}
                      onValue={(field, value) => { if (workflow !== undefined) update(current => launchDraft.changeTypedValue(current, workflow, field, value)); }}
                    />
                  ) : (
                    <Well>
                      <EmptyState
                        className="p-[var(--ds-space-base)]"
                        icon={<Keyboard aria-hidden className={dsIcon.lg} />}
                        title="No typed start for this workflow"
                        description={inputRun.reason}
                      />
                    </Well>
                  )}
                  {referenceControls(requiredTypes.filter(typeId => typeId !== rowCapability?.typeId), rowCapability === undefined)}
                </section>
  );
}
