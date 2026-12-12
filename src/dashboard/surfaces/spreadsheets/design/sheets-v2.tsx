import { useCallback, useLayoutEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { useViewState } from '../../../app/navigation/view-route-model.js';
import { closeDraft, copyMapping, dropImport, editMapping, importWorkbook, pendingImportName, useShownTags, writeLibrary, writeTags } from './sheets-v2-writes.js';
import { EmptyState, FailureNotice, PageHeading, SearchInput, useToasts } from '../../../ds/ui.js';
import { useSpreadsheetWiringAdapter, type LibraryChangeResult } from '../../../state/spreadsheet-wiring-adapter.js';
import type { WorkbookLibraryAction } from '../../../../models/dashboard/workbook-library.js';
import type { EditableWorkbook } from '../../../../rules/spreadsheets/workbook-io.js';
import { TagFilter } from './sheets-v2-tagfilter.js';
import { fieldsOf, newestFirst, operatorTags, sheetOf, tableOf, tagsOf, useImportDraft, workflowTags, type Sheet } from './sheets-v2-model.js';
import { SheetDialog, type DialogKind } from './sheets-v2-dialogs.js';
import { SheetDetail, SheetDetailGrid, SheetDetailGridSkeleton } from './sheets-v2-detail.js';
import { DraftDetail, ImportMenu, SharePointImport } from './sheets-v2-import.js';
import { prepareSpreadsheetColumns } from '../spreadsheet-column-import-model.js';
import { importSpreadsheetInWorker } from '../spreadsheet-import-client.js';
import { SheetTable, SheetsSkeleton, type RowActions } from './sheets-v2-list.js';
import { Grey, V2Button, type MenuAction } from './sheets-v2-ui.js';
import '../spreadsheet-library.css';

const CREATED_ROWS = 8;

function unusableRowsNote(count: number) {
  return count > 0 ? `${count} ${count === 1 ? 'row has' : 'rows have'} no usable employee ID and will be read as missing.` : undefined;
}

type Wiring = ReturnType<typeof useSpreadsheetWiringAdapter>;
type Adapter = Wiring['adapter'];
type SetOpenId = Dispatch<SetStateAction<string | null>>;

function useSheetCatalog({ adapter, catalog, compatibility }: Wiring) {
  const shownTags = useShownTags(adapter);
  const sheets = useMemo(() => catalog.filter(entry => entry.state.origin.kind !== 'unavailable' && !entry.state.removed).map(sheetOf).map(sheet => ({ ...sheet, tags: shownTags.get(sheet.id) ?? sheet.tags })), [catalog, shownTags]);
  const fields = useMemo(() => compatibility ? fieldsOf(compatibility) : [], [compatibility]);
  return { sheets, fields };
}

function useSheetFilter(sheets: readonly Sheet[], catalogSettled: boolean) {
  const [filter, setFilter] = useState<readonly string[]>([]);
  const [query, setQuery] = useState('');
  const activeFilter = useMemo(() => filter.filter(tag => workflowTags(sheets).includes(tag) || operatorTags(sheets).includes(tag)), [filter, sheets]);
  if (catalogSettled && activeFilter.length !== filter.length) setFilter(activeFilter);
  const visible = useMemo(() => newestFirst(sheets).filter(sheet => (!activeFilter.length || activeFilter.some(tag => tagsOf(sheet).includes(tag))) && sheet.name.toLowerCase().includes(query.trim().toLowerCase())), [sheets, activeFilter, query]);
  const tables = (['Pinned', 'Spreadsheets'] as const).map(title => ({ title, items: visible.filter(sheet => tableOf(sheet) === title) })).filter(table => table.items.length);
  return { query, setQuery, activeFilter, setFilter, tables, groups: { workflows: workflowTags(sheets), tags: operatorTags(sheets) } };
}

function useBackNavigation(adapter: Adapter, openId: string | null, setOpenId: SetOpenId) {
  const { toast, dismiss } = useToasts();
  const backAttempt = useRef<{ id: string; warning?: string }>(undefined);
  const resetBack = useCallback(() => {
    if (backAttempt.current?.warning) dismiss(backAttempt.current.warning);
    backAttempt.current = undefined;
  }, [dismiss]);
  useLayoutEffect(() => resetBack, [adapter, openId, resetBack]);
  const back = () => {
    const id = openId;
    if (!id) return;
    const attempt = { id, warning: backAttempt.current?.id === id ? backAttempt.current.warning : undefined };
    backAttempt.current = attempt;
    const current = () => backAttempt.current === attempt;
    void closeDraft(adapter, id, attempt.warning !== undefined, current).then(closed => {
      if (!current()) return;
      if (closed) { resetBack(); setOpenId(selected => selected === id ? null : selected); return; }
      attempt.warning = toast({ tone: 'danger', title: "Column changes aren't saved", description: 'Edit a column to retry, or choose Back again to discard.' });
    });
  };
  return { back, resetBack };
}

function useSheetImport(adapter: Adapter) {
  const { toast } = useToasts();
  const { draft: importDraft, read: readImportDraft, update: setImportDraft } = useImportDraft(adapter);
  const add = async (importId: string, document: EditableWorkbook, tags: readonly string[]) => {
    const outcome = await importWorkbook(adapter, importId, document, tags);
    if (outcome.state === 'added') {
      toast({ tone: 'success', title: `Added ${outcome.name}`, description: unusableRowsNote(outcome.rowsWithoutEid) });
      return true;
    }
    toast({ tone: 'danger', title: outcome.state === 'pending' ? `Still confirming ${pendingImportName(adapter)}` : "Couldn't add the spreadsheet",
      description: outcome.state === 'pending' ? 'Choose Add to library again to check.' : outcome.reason });
    return false;
  };
  const pickFile = async (file: File) => {
    const id = crypto.randomUUID();
    setImportDraft({ id, name: file.name.replace(/\.(xlsx|csv)$/iu, ''), tags: [] });
    try {
      const document = prepareSpreadsheetColumns(await importSpreadsheetInWorker(file.name, await file.arrayBuffer()));
      setImportDraft(current => current?.id === id ? { ...current, document } : current);
    } catch {
      if (readImportDraft()?.id !== id) return;
      setImportDraft(undefined);
      toast({ tone: 'danger', title: "Couldn't read that file", description: 'Choose an .xlsx or .csv file.' });
    }
  };
  const discardDraft = () => { setImportDraft(undefined); dropImport(adapter); };
  const addDraft = () => {
    const draft = readImportDraft();
    if (!draft?.document || draft.adding) return;
    setImportDraft({ ...draft, adding: true });
    void add(draft.id, { ...draft.document, name: draft.name.trim() }, draft.tags).then(added => {
      setImportDraft(current => {
        if (current?.id !== draft.id) return current;
        return added ? undefined : { ...current, adding: false };
      });
    });
  };
  return { importDraft, setImportDraft, pickFile, discardDraft, addDraft };
}

type SheetActionsInput = { adapter: Adapter; openId: string | null; setOpenId: SetOpenId; sheets: readonly Sheet[]; resetBack: () => void };

function useSheetActions({ adapter, openId, setOpenId, sheets, resetBack }: SheetActionsInput) {
  const { toast } = useToasts();
  const [dialog, setDialog] = useState<{ kind: DialogKind; id: string }>();
  const [copying, setCopying] = useState(false);
  const get = (id: string) => sheets.find(item => item.id === id);
  const settled = async (work: Promise<LibraryChangeResult>, done?: string, failed = "Couldn't save the change") => {
    const result = await work;
    if (result.state === 'confirmed') { if (done) toast({ tone: 'success', title: done }); return true; }
    if (result.state === 'refused') toast({ tone: 'danger', key: failed, title: failed, description: result.message });
    else if (result.state === 'uncertain') toast({ tone: 'danger', key: 'sheets-pending', title: 'Not confirmed yet', description: result.message });
    else toast({ tone: 'success', key: 'sheets-recorded', title: 'Change recorded', description: result.message });
    return false;
  };
  const change = (id: string, edit: WorkbookLibraryAction['change'], done?: string, failed?: string) => settled(writeLibrary(adapter, id, edit), done, failed);
  const setTags = async (id: string, tags: readonly string[]) => {
    const result = await writeTags(adapter, id, tags);
    if (result && result.state !== 'recorded') await settled(Promise.resolve(result), undefined, "Couldn't save the tags");
  };
  const menu = (id: string, action: MenuAction) => {
    const sheet = get(id);
    if (!sheet) return;
    if (action === 'sync') void change(id, { kind: 'sync' }, `Synced ${sheet.name}`, `Couldn't sync ${sheet.name}`);
    else if (action === 'pin') void change(id, { kind: sheet.pinned ? 'unpin' : 'pin' });
    else setDialog({ kind: action, id });
  };
  const saveMapping = (worksheet: string, patch: Record<string, string | null>) => {
    if (!openId) return;
    resetBack();
    void editMapping(adapter, openId, worksheet, patch).then(({ result, latest }) => {
      if (result && result.state !== 'confirmed' && latest) toast({ tone: 'danger', title: "Couldn't save the columns", description: result.reason });
    });
  };
  const copyAll = (worksheet: string) => {
    if (!openId) return;
    setCopying(true);
    void copyMapping(adapter, openId, worksheet).then(result => {
      setCopying(false);
      toast(result.state === 'confirmed' ? { tone: 'success', title: 'Columns copied' } : { tone: 'danger', title: "Couldn't copy the columns", description: result.message });
    });
  };
  const addSharePoint = async (request: { url: string; name: string }) => {
    const result = await adapter.importSharePoint({ source: 'sharepoint', url: request.url, name: request.name });
    if (result.state === 'confirmed') { toast({ tone: 'success', title: `Added ${request.name}` }); return true; }
    toast({ tone: 'danger', title: "Couldn't add the spreadsheet", description: result.message }); return false;
  };
  const dialogActions = (target: Sheet) => ({
    rename: (name: string) => void change(target.id, { kind: 'rename', name }),
    clone: async (name: string) => {
      const result = await adapter.cloneLibrary(target.id, { name });
      if (result.state === 'confirmed') { toast({ tone: 'success', title: `Cloned ${target.name}` }); return undefined; }
      return result.message;
    },
    link: (url: string) => void change(target.id, { kind: 'link', url }, `Linked ${target.name}`),
    remove: () => void change(target.id, { kind: 'remove' }).then(removed => { if (removed) setOpenId(current => current === target.id ? null : current); }),
  });
  return { get, dialog, setDialog, copying, setTags, menu, saveMapping, copyAll, addSharePoint, dialogActions };
}

export function SheetsV2({ onOpenRun }: { onOpenRun?: (runId: string, partitionDay: string) => void }) {
  const [openId, setOpenId] = useViewState("spreadsheet", null);
  const wiring = useSpreadsheetWiringAdapter(true, openId, true);
  const { adapter, catalogLoading, catalogError, openError, draft } = wiring;
  const { sheets, fields } = useSheetCatalog(wiring);
  const { importDraft, setImportDraft, pickFile, discardDraft, addDraft } = useSheetImport(adapter);
  const [sharePoint, setSharePoint] = useState(false);
  const { back, resetBack } = useBackNavigation(adapter, openId, setOpenId);
  const actions = useSheetActions({ adapter, openId, setOpenId, sheets, resetBack });
  const { query, setQuery, activeFilter, setFilter, tables, groups } = useSheetFilter(sheets, !catalogLoading && !catalogError);
  const bank = operatorTags(sheets);
  const rows: RowActions = { open: setOpenId, menu: actions.menu, logs: sheet => { if (sheet.run) onOpenRun?.(sheet.run.id, sheet.run.day); },
    tags: (id, tags) => void actions.setTags(id, tags), bank };
  const { dialog } = actions;
  const target = dialog && actions.get(dialog.id);
  const open = openId ? actions.get(openId) : undefined;

  const importMenu = <ImportMenu onFile={file => void pickFile(file)} onSharePoint={() => setSharePoint(true)} />;
  return <section aria-label="Spreadsheets" className="hub-sheets-library settings-compact-page min-w-0">
    {openId && open ? (<SheetDetail key={openId} sheet={open} onBack={back} onMenu={action => actions.menu(openId, action)}>
      {draft ? <SheetDetailGrid sheet={open} document={draft.document} fields={fields} onMap={(worksheet, patch) => void actions.saveMapping(worksheet, patch)} onCopy={actions.copyAll} copying={actions.copying} />
        : openError ? <Grey className="ds-text-ui">This spreadsheet couldn't be opened. <V2Button look="plain" onClick={back}>Back</V2Button></Grey>
        : <SheetDetailGridSkeleton name={open.name} />}
    </SheetDetail>) : importDraft
    ? <DraftDetail draft={importDraft} bank={bank} fields={fields} adding={importDraft.adding === true} onChange={setImportDraft} onDiscard={discardDraft} onAdd={addDraft} />
    : <>
      <PageHeading title="Spreadsheets" actions={importMenu} />
      <div>{catalogError ? <FailureNotice sentence="Couldn't load spreadsheets." action={{ label: 'Retry', onClick: () => void adapter.refreshCatalog() }} />
        : catalogLoading ? <SheetsSkeleton />
        : sheets.length === 0 ? <EmptyState title="No spreadsheets yet" action={importMenu} />
        : <div className="ds-table-list"><div className="ds-toolbar-row mb-5 flex items-center gap-2"><SearchInput aria-label="Search spreadsheets" placeholder="Search spreadsheets" value={query} onChange={event => setQuery(event.target.value)} onClear={() => setQuery('')} className="min-w-0 flex-1" />
            <TagFilter groups={groups} value={activeFilter} onChange={setFilter} /></div>
          {tables.length ? tables.map(table => <SheetTable key={table.title} title={table.title} sheets={table.items} actions={rows} limit={table.title === 'Spreadsheets' ? CREATED_ROWS : undefined} />)
            : <Grey className="ds-text-ui">No spreadsheets match.</Grey>}
        </div>}</div>
    </>}
    {dialog && target && <SheetDialog kind={dialog.kind} sheet={target} onClose={() => actions.setDialog(undefined)} actions={actions.dialogActions(target)} />}
    {sharePoint && <SharePointImport onClose={() => setSharePoint(false)} onAdd={actions.addSharePoint} />}
  </section>;
}
