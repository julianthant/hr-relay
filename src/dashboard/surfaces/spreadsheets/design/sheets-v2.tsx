import { useViewState } from '../../../app/navigation/view-route-model.js';
import { EmptyState, FailureNotice, PageHeading, SearchInput } from '../../../ds/ui.js';
import { useSpreadsheetWiringAdapter } from '../../../state/spreadsheet-wiring-adapter.js';
import { TagFilter } from './sheets-v2-tagfilter.js';
import { useLibraryActions, useOpenSheetActions, useSheetCatalog, useSheetFilter, useSheetImport, useSheetToasts } from './sheets-v2-library-model.js';
import { SheetDialog } from './sheets-v2-dialogs.js';
import { SheetDetail, SheetDetailGrid, SheetDetailGridSkeleton } from './sheets-v2-detail.js';
import { DraftDetail, ImportMenu, SharePointImport } from './sheets-v2-import.js';
import { SheetTable, SheetsSkeleton, type RowActions } from './sheets-v2-list.js';
import { Grey, V2Button } from './sheets-v2-ui.js';
import '../spreadsheet-library.css';

const CREATED_ROWS = 8;

export function SheetsV2({ onOpenRun }: { onOpenRun?: (runId: string, partitionDay: string) => void }) {
  const [openId, setOpenId] = useViewState("spreadsheet", null);
  const wiring = useSpreadsheetWiringAdapter(true, openId, true);
  const { adapter, catalogLoading, catalogError, openError, draft } = wiring;
  const { sheets, fields } = useSheetCatalog(wiring);
  const toasts = useSheetToasts();
  const { importDraft, importMenu: menuProps, sharePoint } = useSheetImport(adapter, toasts);
  const { back, mapping, repair } = useOpenSheetActions(adapter, openId, setOpenId, toasts);
  const { menu, tags, dialog } = useLibraryActions(adapter, sheets, setOpenId, toasts);
  const { tables, search, tagFilter } = useSheetFilter(sheets, !catalogLoading && !catalogError);
  const bank = tagFilter.groups.tags;
  const rows: RowActions = { open: setOpenId, menu, logs: sheet => { if (sheet.run) onOpenRun?.(sheet.run.id, sheet.run.day); }, tags, bank };
  const open = sheets.find(sheet => sheet.id === openId);

  const importMenu = <ImportMenu {...menuProps} />;
  return <section aria-label="Spreadsheets" className="hub-sheets-library settings-compact-page min-w-0">
    {open ? (<SheetDetail key={open.id} sheet={open} onBack={back} onMenu={action => menu(open.id, action)}>
      {draft ? <SheetDetailGrid sheet={open} document={draft.document} fields={fields} {...mapping}
        repair={{ onRepair: repair, missing: new Set(draft.opened?.workbook.sheets.filter(sheet => !sheet.columnBindings).map(sheet => sheet.id)) }}
        readOnlyReason={wiring.catalogReadFailed ? 'Reload Spreadsheets to restore access to column mapping.' : undefined} />
        : openError ? <Grey className="ds-text-ui">This spreadsheet couldn't be opened. <V2Button look="plain" onClick={back}>Back</V2Button></Grey>
        : <SheetDetailGridSkeleton name={open.name} />}
    </SheetDetail>) : importDraft
    ? <DraftDetail bank={bank} fields={fields} {...importDraft} />
    : <>
      <PageHeading title="Spreadsheets" actions={importMenu} />
      <div>{catalogError ? <FailureNotice sentence="Couldn't load spreadsheets." action={{ label: 'Retry', onClick: () => void adapter.refreshCatalog() }} />
        : catalogLoading ? <SheetsSkeleton />
        : sheets.length === 0 ? <EmptyState title="No spreadsheets yet" action={importMenu} />
        : <div className="ds-table-list"><div className="ds-toolbar-row mb-5 flex items-center gap-2"><SearchInput aria-label="Search spreadsheets" placeholder="Search spreadsheets" {...search} className="min-w-0 flex-1" />
            <TagFilter {...tagFilter} /></div>
          {tables.length ? tables.map(table => <SheetTable key={table.title} title={table.title} sheets={table.items} actions={rows} limit={table.title === 'Spreadsheets' ? CREATED_ROWS : undefined} />)
            : <Grey className="ds-text-ui">No spreadsheets match.</Grey>}
        </div>}</div>
    </>}
    {dialog && <SheetDialog {...dialog} />}
    {sharePoint && <SharePointImport {...sharePoint} />}
  </section>;
}
