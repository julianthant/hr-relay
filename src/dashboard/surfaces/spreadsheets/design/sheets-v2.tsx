import { RotateCcw, Search, TriangleAlert } from 'lucide-react';
import type { ComponentProps, RefObject } from 'react';
import { Button, ConfirmDialog, EmptyState, FailureNotice, IconButton, PageHeading, PageTop, SearchInput } from '../../../ds/ui.js';
import { dsIcon } from '../../../ds/theme/tokens.js';
import type { SpreadsheetDraft } from '../../../state/spreadsheet-draft.js';
import { TagFilter } from './sheets-v2-tagfilter.js';
import { mappingSetup, useOpenSheetActions, useSheetCatalog, useSheetImport, useSheetToasts } from './sheets-v2-library-model.js';
import { useLibraryActions } from './sheets-v2-library-actions.js';
import { SheetDialog } from './sheets-v2-dialogs.js';
import { SheetDetail, SheetDetailGrid, SheetDetailGridSkeleton } from './sheets-v2-detail.js';
import { DraftDetail, ImportFile, ImportMenu, SharePointImport } from './sheets-v2-import.js';
import { SheetCatalogStatus, SheetTable, SheetTableSkeleton, type RowActions } from './sheets-v2-list.js';
import { useSheetView } from './sheets-v2-focus-model.js';
import { useSheetFilter } from './sheets-v2-filter-model.js';
import { useMappingReload, type Sheet } from './sheets-v2-model.js';
import '../spreadsheet-library.css';

type Discard = ReturnType<typeof useMappingReload>['discard'];

function ColumnNotice({ sentence, action }: { sentence: string; action?: { label: string; onClick: () => void } }) {
  return <span data-column-save role="alert" className="inline-flex h-6 max-w-full items-center gap-2 rounded-[var(--ds-row-radius)] inset-ring inset-ring-ui-stroke px-2">
    <TriangleAlert aria-hidden className={`${dsIcon.md} shrink-0 text-ui-muted`} />
    <span className="truncate">{sentence}</span>
    {action && <Button size="sm" variant="link" onClick={action.onClick}>{action.label}</Button>}
  </span>;
}

type Standing = ReturnType<typeof useMappingReload>['standing'];
type ColumnRecovery = { onReload: () => void; discard: Discard; standing: Standing };

function settledColumnNotice(draft: SpreadsheetDraft | undefined, standing: Standing) {
  if (draft?.phase === 'edited') return <ColumnNotice sentence={draft.refused ? 'Columns not saved, go back to discard them' : 'Unsaved column changes'} />;
  return standing === 'unproven' ? <ColumnNotice sentence="Earlier column save not confirmed" /> : undefined;
}

function columnSavePresentation(draft: SpreadsheetDraft | undefined, readOnly: boolean, { onReload, discard, standing }: ColumnRecovery) {
  if (draft?.phase !== 'unconfirmed') return { readOnly, notice: settledColumnNotice(draft, standing) };
  const unsettled = standing === 'unsettled' ? 'Save not confirmed, your edits are kept' : 'Save not confirmed';
  const action = discard ? { label: 'Open it', onClick: () => discard.setOpen(true) } : { label: 'Reload columns', onClick: onReload };
  return { readOnly: true, notice: <ColumnNotice sentence={discard ? 'Newer version available' : unsettled} action={readOnly ? undefined : action} /> };
}

function renderDiscardConfirmation(open: Sheet | undefined, discard: Discard, restoreFocus: () => void) {
  return open && discard?.open && <ConfirmDialog open onOpenChange={discard.setOpen} title="Discard column changes?"
    confirmLabel="Discard" destructive onConfirm={discard.confirm}
    onCloseAutoFocus={event => {
      event.preventDefault();
      restoreFocus();
    }} />;
}

function tableHeading(title: string, tableCount: number): string {
  if (title === 'Pinned') return title;
  return tableCount > 1 ? 'Other spreadsheets' : 'All spreadsheets';
}

type SheetFilter = ReturnType<typeof useSheetFilter>;

function SheetLibrary({ status, filter, actions, unconfirmed }: {
  status: ComponentProps<typeof SheetCatalogStatus>; filter: SheetFilter; actions: RowActions; unconfirmed: readonly Sheet[];
}) {
  const { tables, search, tagFilter } = filter;
  return <div>
    {status.error && unconfirmed.map(sheet => <div key={sheet.id}>{actions.pending?.(sheet)}</div>)}
    <SheetCatalogStatus {...status} />
    {(status.loading || !status.empty) && !status.error && <div className="ds-table-list">
      <div className="ds-toolbar-row mb-3 [--ds-row-control-h:32px] flex items-center gap-2">
        <SearchInput aria-label="Search spreadsheets" placeholder="Search spreadsheets" {...search} className="min-w-[160px] flex-1" />
        <TagFilter {...tagFilter} />
        {status.importMenu && <div className="flex shrink-0 [&>button]:h-8">{status.importMenu}</div>}
      </div>
      {status.loading ? <SheetTableSkeleton /> : tables.length ? tables.map(table => <SheetTable key={table.title} title={table.title}
        heading={tableHeading(table.title, tables.length)} sheets={table.items} actions={actions} fold={table.fold} />)
        : <EmptyState className="min-h-[50vh]" icon={<Search aria-hidden />} title="No spreadsheets match" />}
    </div>}
  </div>;
}

type SheetView = ReturnType<typeof useSheetView>;

function renderOpeningSheet(open: Sheet, wiring: SheetView['wiring'], focus: SheetView['focus']) {
  if (wiring.openFailure?.id !== open.id) return <SheetDetailGridSkeleton name={open.name} />;
  return <div data-open-failure ref={element => focus.failure(element)} onKeyDown={event => {
    if (event.key === 'Enter' && event.repeat) event.preventDefault();
  }}>
    <FailureNotice empty className="min-h-[calc(100vh-14rem)]" sentence="Could not open this spreadsheet" action={{ label: 'Retry', onClick: () => {
      focus.hold();
      wiring.retryOpen();
    } }} />
  </div>;
}

export function SheetsV2({ onOpenRun, leaveSheet }: { onOpenRun?: (runId: string, partitionDay: string) => void; leaveSheet?: RefObject<(() => void) | undefined> }) {
  const { openId, setOpenId, wiring, focus, access } = useSheetView();
  const { adapter, catalogLoading, catalogError, draft } = wiring;
  const { sheets, fields, workbookFields, catalogSettled } = useSheetCatalog(wiring);
  const toasts = useSheetToasts();
  const { importDraft, importFile, importMenu: menuProps, sharePoint } = useSheetImport(adapter, toasts, access);
  const mappingAccess = { ...access, canEdit: () => access.canEdit() && wiring.currentPanel() };
  const { back, resetBack, discardOnBack, mapping, repair } = useOpenSheetActions(adapter, openId, { setOpenId, access: mappingAccess }, toasts);
  const recovery = useMappingReload(adapter, openId, access.canEdit, toasts);
  const { discard } = recovery;
  const { menu, tags, dialog, unconfirmed, recheck } = useLibraryActions(adapter, sheets, { setOpenId, access, pending: wiring.pendingLibraries }, toasts);
  const filter = useSheetFilter(sheets, openId, catalogSettled);
  const setup = mappingSetup(wiring, repair);
  const bank = filter.tagFilter.groups.tags;
  const { readOnly } = access;
  const onReload = () => {
    focus.hold();
    resetBack();
    recovery.reload();
  };
  const columnSave = columnSavePresentation(draft, readOnly, { onReload, discard, standing: recovery.standing });
  const pending = (sheet: Sheet) => unconfirmed.includes(sheet) && <span role="alert" data-notice=""
    className="flex h-6 items-center justify-between gap-2 whitespace-nowrap rounded-[var(--ds-row-radius)] border border-ui-stroke px-2 ds-text-meta">
    Save not confirmed
    {!readOnly && <IconButton label="Retry" size="xs" variant="ghost" icon={<RotateCcw aria-hidden className={dsIcon.sm} />} onClick={() => recheck(sheet.id)} />}
  </span>;
  const openMenu = (sheet: Sheet) => readOnly ? undefined : (action: Parameters<typeof menu>[1]) => menu(sheet.id, action);
  const rows: RowActions = {
    pending,
    open: id => {
      focus.open(id);
      setOpenId(id);
    },
    menu, tags, bank, readOnly,
    logs: sheet => { if (sheet.run) onOpenRun?.(sheet.run.id, sheet.run.day); },
  };
  const open = openId === null ? undefined : sheets.find(sheet => sheet.id === openId);
  const onBack = () => {
    focus.leave();
    recovery.leave();
    back();
  };
  if (leaveSheet) leaveSheet.current = openId === null ? undefined : onBack;

  const importMenu = readOnly ? undefined : <ImportMenu {...menuProps} />;
  const snapshot = catalogError ? adapter.snapshot() : undefined;
  const retry = () => { if (focus.mounted()) void adapter.refreshCatalog(snapshot); };
  const status = { error: catalogError, loading: catalogLoading, empty: sheets.length === 0, retry, importMenu };
  return <section ref={focus.section} onFocus={focus.track} onPointerDownCapture={focus.pointer} tabIndex={-1}
    aria-label="Spreadsheets" className="hub-sheets-library settings-compact-page min-w-0">
    {!open && !importDraft && <PageTop><PageHeading title="Spreadsheets" /></PageTop>}
    <ImportFile {...importFile} />
    {open ? (<SheetDetail key={open.id} sheet={open} onBack={onBack} onMenu={openMenu(open)}
      focusRef={focus.detail} mappingReadOnly={columnSave.readOnly} notice={pending(open) || columnSave.notice}>
      {draft ? <SheetDetailGrid draft={draft} fields={workbookFields} {...mapping} {...setup} readOnly={columnSave.readOnly} />
        : renderOpeningSheet(open, wiring, focus)}
    </SheetDetail>) : importDraft
    ? <DraftDetail bank={bank} fields={fields} {...importDraft} />
    : <div ref={element => focus.list(element)}><SheetLibrary unconfirmed={unconfirmed} status={status} filter={filter} actions={rows} /></div>}
    <ConfirmDialog open={discardOnBack.open} onOpenChange={open => { if (!open) discardOnBack.close(); }} title="Discard unsaved column edits?"
      confirmLabel="Discard edits" destructive onConfirm={discardOnBack.confirm}
      onCloseAutoFocus={event => {
        event.preventDefault();
        if (document.activeElement === document.body) focus.hold();
      }} />
    {dialog && <SheetDialog {...dialog} />}
    {renderDiscardConfirmation(open, discard, focus.columnSave)}
    {sharePoint && <SharePointImport {...sharePoint} />}
  </section>;
}
