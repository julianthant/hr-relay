import { useViewState } from '../../../app/navigation/view-route-model.js';
import { DailyRecords } from './daily-records.js';
import { useRef, type ReactNode } from 'react';
import { Banner, ConfirmDialog, EmptyState, FailureNotice, PageHeading, PageTop, SearchInput, SegmentedChoice } from '../../../ds/ui.js';
import type { SpreadsheetDraft } from '../../../state/spreadsheet-draft.js';
import { TagFilter } from './sheets-v2-tagfilter.js';
import { mappingSetup, useOpenSheetActions, useSheetCatalog, useSheetImport, useSheetToasts } from './sheets-v2-library-model.js';
import { useLibraryActions } from './sheets-v2-library-actions.js';
import { SheetDialog } from './sheets-v2-dialogs.js';
import { SheetDetail, SheetDetailGrid, SheetDetailGridSkeleton } from './sheets-v2-detail.js';
import { DraftDetail, ImportMenu, SharePointImport } from './sheets-v2-import.js';
import { SheetCatalogStatus, SheetTable, type RowActions } from './sheets-v2-list.js';
import { useSheetView } from './sheets-v2-focus-model.js';
import { useSheetFilter } from './sheets-v2-filter-model.js';
import { useMappingReload, type Sheet } from './sheets-v2-model.js';
import '../spreadsheet-library.css';

const REFERENCES_HEADING = { title: 'Spreadsheets', description: 'Reference workbooks for your runs, and the files runs produce.' };
const RECORDS_HEADING = { title: 'Records', description: 'What each workflow recorded, by Pacific day. Read-only.' };

type Discard = ReturnType<typeof useMappingReload>['discard'];

function columnSavePresentation(phase: SpreadsheetDraft['phase'] | undefined, readOnly: boolean, onReload: () => void, discard: Discard) {
  if (phase !== 'unconfirmed') return { readOnly, notice: phase === 'edited' ? <FailureNotice className="mb-3" sentence="There are unsaved column changes." /> : null };
  return {
    readOnly: true,
    notice: <div data-column-save><FailureNotice className="mb-3" sentence={discard
      ? 'A newer saved version is available and your later edits are still unsaved.'
      : 'The column save is unconfirmed. Back keeps it pending. Reload checks the saved version and keeps later edits.'}
      action={readOnly ? undefined : discard ? { label: 'Discard edits and open saved version', onClick: () => discard.setOpen(true) }
        : { label: 'Reload saved columns', onClick: onReload }} /></div>,
  };
}

function renderDiscardConfirmation(open: Sheet | undefined, discard: Discard, restoreFocus: () => void) {
  return open && discard?.open && <ConfirmDialog open onOpenChange={discard.setOpen} title="Discard unsaved column edits?"
    description="Your unsaved column edits will be lost when you open the newer saved version."
    confirmLabel="Discard edits and open saved version" destructive onConfirm={discard.confirm}
    onCloseAutoFocus={event => {
      event.preventDefault();
      restoreFocus();
    }} />;
}

function tableHeading(title: string, tableCount: number): string {
  if (title === 'Pinned') return title;
  return tableCount > 1 ? 'Other spreadsheets' : 'All spreadsheets';
}

function SpreadsheetsTop({ records, notice, views, action }: { records: boolean; notice: ReactNode; views: ReactNode; action: ReactNode }) {
  return <PageTop>
    {records ? <PageHeading {...RECORDS_HEADING} /> : <PageHeading {...REFERENCES_HEADING} actions={action} notice={notice} />}
    {views}
  </PageTop>;
}

function References({ onOpenRun, records, views }: { records: boolean; views: ReactNode; onOpenRun?: (runId: string, partitionDay: string) => void }) {
  const { openId, setOpenId, wiring, focus, access } = useSheetView();
  const { adapter, catalogLoading, catalogError, openFailure, draft } = wiring;
  const { sheets, fields, workbookFields, catalogSettled } = useSheetCatalog(wiring);
  const toasts = useSheetToasts();
  const { importDraft, importMenu: menuProps, sharePoint } = useSheetImport(adapter, toasts, access);
  const { back, resetBack, mapping, repair } = useOpenSheetActions(adapter, openId, { setOpenId, access }, toasts);
  const recovery = useMappingReload(adapter, openId, access.canEdit, toasts);
  const { discard } = recovery;
  const { menu, tags, dialog } = useLibraryActions(adapter, sheets, { setOpenId, access }, toasts);
  const { tables, search, tagFilter } = useSheetFilter(sheets, openId, catalogSettled);
  const setup = mappingSetup(wiring, repair);
  const bank = tagFilter.groups.tags;
  const readOnly = access.notice !== undefined;
  const columnSave = columnSavePresentation(draft?.phase, readOnly, () => {
    focus.hold();
    resetBack();
    recovery.reload();
  }, discard);
  const rows: RowActions = {
    open: id => {
      focus.open(id);
      setOpenId(id);
    },
    menu, tags, bank, readOnly,
    logs: sheet => { if (sheet.run) onOpenRun?.(sheet.run.id, sheet.run.day); },
  };
  const open = sheets.find(sheet => sheet.id === openId);

  const verifiedEmpty = !catalogLoading && !catalogError && sheets.length === 0;
  const notice = access.notice && <Banner tone="info" title={access.notice.title}>{access.notice.description}</Banner>;
  const importMenu = readOnly ? undefined : <ImportMenu {...menuProps} />;
  const browsing = !open && !importDraft;
  return <section ref={focus.section} onFocus={focus.track} onPointerDownCapture={focus.pointer} tabIndex={-1}
    aria-label={records ? undefined : "Spreadsheets"} className="hub-sheets-library settings-compact-page min-w-0">
    {(records || browsing) && <SpreadsheetsTop records={records} notice={notice} views={views} action={!verifiedEmpty && importMenu} />}
    <div hidden={records} inert={records}>
    {!browsing && notice && <div className="mb-3">{notice}</div>}
    {open ? (<SheetDetail key={open.id} sheet={open} onBack={() => {
      focus.leave();
      recovery.leave();
      back();
    }} onMenu={readOnly ? undefined : action => menu(open.id, action)} focusRef={focus.detail} mappingReadOnly={columnSave.readOnly}>
      {columnSave.notice}
      {draft ? <SheetDetailGrid sheet={open} draft={draft} fields={workbookFields} {...mapping} {...setup} readOnly={columnSave.readOnly} />
        : openFailure?.id === open.id ? <div data-open-failure ref={element => focus.failure(element)} onKeyDown={event => {
          if (event.key === 'Enter' && event.repeat) event.preventDefault();
        }}>
          <FailureNotice sentence="This spreadsheet couldn't be opened." action={{ label: 'Retry', onClick: () => {
            focus.hold();
            void adapter.open(open.id);
          } }} />
        </div>
        : <SheetDetailGridSkeleton name={open.name} />}
    </SheetDetail>) : importDraft
    ? <DraftDetail bank={bank} fields={fields} {...importDraft} />
    : <div ref={element => focus.list(element)}>
      <div>
        <SheetCatalogStatus error={catalogError} loading={catalogLoading} empty={sheets.length === 0} retry={() => void adapter.refreshCatalog()} importMenu={importMenu} />
        {!catalogLoading && sheets.length > 0 && <div className="ds-table-list"><div className="ds-toolbar-row mb-2 flex items-center gap-2"><SearchInput aria-label="Search spreadsheets" placeholder="Search spreadsheets" {...search} className="min-w-0 flex-1" />
            <TagFilter {...tagFilter} /></div>
          {tables.length ? tables.map(table => <SheetTable key={table.title} title={table.title}
            heading={tableHeading(table.title, tables.length)} sheets={table.items} actions={rows} fold={table.fold} />)
            : <EmptyState title="No spreadsheets match." description="Try another name, or clear the tag filter." />}
        </div>}</div>
    </div>}
    {dialog && <SheetDialog {...dialog} />}
    {renderDiscardConfirmation(open, discard, focus.columnSave)}
    {sharePoint && <SharePointImport {...sharePoint} />}
    </div>
  </section>;
}

export function SheetsV2({ onOpenRun }: { onOpenRun?: (runId: string, partitionDay: string) => void }) {
  const [view, setView] = useViewState("spreadsheetsView", "references");
  const [, setRecordsDates] = useViewState("dailyRecords", undefined, "replace");
  const root = useRef<HTMLDivElement>(null);
  const views = <SegmentedChoice label="Spreadsheets view" hideLabel value={view} onChange={value => {
      if (value === "records") setRecordsDates(undefined);
      setView(value);
      if (value === "references") setTimeout(() => {
        if (document.activeElement === document.body) root.current?.querySelector<HTMLElement>('section[aria-label="Spreadsheets"]')?.focus();
      });
    }}
      options={[{ value: "references", label: "References" }, { value: "records", label: "Records" }]} />;
  return <div ref={root} className="min-w-0">
    <References onOpenRun={onOpenRun} records={view === "records"} views={views} />
    {view === "records" && <DailyRecords onOpenRun={onOpenRun} />}
  </div>;
}
