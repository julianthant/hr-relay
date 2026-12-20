import { useCallback, useLayoutEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { closeDraft, copyMapping, dropImport, editMapping, importWorkbook, pendingImportName, useShownTags, writeLibrary, writeTags } from './sheets-v2-writes.js';
import { useToasts } from '../../../ds/primitives/toast-model.js';
import type { LibraryChangeResult, useSpreadsheetWiringAdapter } from '../../../state/spreadsheet-wiring-adapter.js';
import type { WorkbookLibraryAction } from '../../../../models/dashboard/workbook-library.js';
import type { EditableWorkbook } from '../../../../rules/spreadsheets/workbook-io.js';
import { fieldsOf, newestFirst, operatorTags, searchProps, sheetOf, tableOf, tagsOf, useImportDraft, workflowTags, type Sheet } from './sheets-v2-model.js';
import type { DialogKind } from './sheets-v2-dialogs.js';
import type { MenuAction } from './sheets-v2-ui.js';
import { prepareSpreadsheetColumns } from '../../../../rules/spreadsheets/column-mapping.js';
import { importSpreadsheetInWorker } from '../spreadsheet-import-client.js';

function unusableRowsNote(count: number) {
  return count > 0 ? `${count} ${count === 1 ? 'row has' : 'rows have'} no usable employee ID and will be read as missing.` : undefined;
}

type Wiring = ReturnType<typeof useSpreadsheetWiringAdapter>;
type Adapter = Wiring['adapter'];
type SheetToasts = ReturnType<typeof useSheetToasts>;
export function useSheetToasts() {
  const { toast, dismiss } = useToasts();
  return { dismiss,
    added: (title: string, description?: string, key?: string) => toast({ tone: 'success', title, description, key }),
    failed: (title: string, description: string, key?: string) => toast({ tone: 'danger', title, description, key }) };
}

type SetOpenId = Dispatch<SetStateAction<string | null>>;

export function useSheetCatalog({ adapter, catalog, compatibility }: Wiring) {
  const shownTags = useShownTags(adapter);
  const sheets = useMemo(() => catalog.filter(entry => entry.state.origin.kind !== 'unavailable' && !entry.state.removed)
    .map(sheetOf).map(sheet => ({ ...sheet, tags: shownTags.get(sheet.id) ?? sheet.tags })), [catalog, shownTags]);
  const fields = useMemo(() => compatibility ? fieldsOf(compatibility) : [], [compatibility]);
  return { sheets, fields };
}

export function useSheetFilter(sheets: readonly Sheet[], catalogSettled: boolean) {
  const [filter, setFilter] = useState<readonly string[]>([]);
  const [query, setQuery] = useState('');
  const activeFilter = useMemo(() => filter.filter(tag => sheets.some(sheet => tagsOf(sheet).includes(tag))), [filter, sheets]);
  if (catalogSettled && activeFilter.length !== filter.length) setFilter(activeFilter);
  const visible = useMemo(() => newestFirst(sheets).filter(sheet => (!activeFilter.length || activeFilter.some(tag => tagsOf(sheet).includes(tag)))
    && sheet.name.toLowerCase().includes(query.trim().toLowerCase())), [sheets, activeFilter, query]);
  const tables = (['Pinned', 'Spreadsheets'] as const).map(title => ({ title, items: visible.filter(sheet => tableOf(sheet) === title) })).filter(table => table.items.length);
  return { tables,
    search: searchProps(query, setQuery),
    tagFilter: { value: activeFilter, onChange: setFilter, groups: { workflows: workflowTags(sheets), tags: operatorTags(sheets) } } };
}

function useBackNavigation(adapter: Adapter, openId: string | null, setOpenId: SetOpenId, { dismiss, failed }: SheetToasts) {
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
      if (!closed) attempt.warning = failed("Column changes aren't saved", 'Edit a column to retry, or choose Back again to discard.');
      else {
        resetBack();
        setOpenId(selected => selected === id ? null : selected);
      }
    });
  };
  return { back, resetBack };
}

const notAdded = ({ failed }: SheetToasts, reason: string) => failed("Couldn't add the spreadsheet", reason);

async function addSharePoint(adapter: Adapter, toasts: SheetToasts, { url, name }: { url: string; name: string }) {
  const result = await adapter.importSharePoint({ source: 'sharepoint', url, name });
  const confirmed = result.state === 'confirmed';
  if (confirmed) toasts.added(`Added ${name}`);
  else notAdded(toasts, result.message);
  return confirmed;
}

export function useSheetImport(adapter: Adapter, toasts: SheetToasts) {
  const { added, failed } = toasts;
  const { draft, read: readImportDraft, update: setImportDraft } = useImportDraft(adapter);
  const [sharePoint, setSharePoint] = useState(false);
  const add = async (importId: string, document: EditableWorkbook, tags: readonly string[]) => {
    const outcome = await importWorkbook(adapter, importId, document, tags);
    if (outcome.state === 'added') {
      added(`Added ${outcome.name}`, unusableRowsNote(outcome.rowsWithoutEid));
      return true;
    }
    if (outcome.state === 'pending') failed(`Still confirming ${pendingImportName(adapter)}`, 'Choose Add to library again to check.');
    else notAdded(toasts, outcome.reason);
    return false;
  };
  const onFile = async (file: File) => {
    const id = crypto.randomUUID();
    setImportDraft({ id, name: file.name.replace(/\.(xlsx|csv)$/iu, ''), tags: [] });
    try {
      const document = prepareSpreadsheetColumns(await importSpreadsheetInWorker(file.name, await file.arrayBuffer()));
      setImportDraft(current => current?.id === id ? { ...current, document } : current);
    } catch {
      if (readImportDraft()?.id !== id) return;
      setImportDraft(undefined);
      failed("Couldn't read that file", 'Choose an .xlsx or .csv file.');
    }
  };
  const onDiscard = () => {
    setImportDraft(undefined);
    dropImport(adapter);
  };
  const onAdd = () => {
    const draft = readImportDraft();
    if (!draft?.document || draft.adding) return;
    setImportDraft({ ...draft, adding: true });
    void add(draft.id, { ...draft.document, name: draft.name.trim() }, draft.tags).then(saved => {
      setImportDraft(current => {
        if (current?.id !== draft.id) return current;
        return saved ? undefined : { ...current, adding: false };
      });
    });
  };
  return {
    importDraft: draft && { draft, adding: draft.adding === true, onChange: setImportDraft, onDiscard, onAdd },
    importMenu: { onFile: (file: File) => void onFile(file), onSharePoint: () => setSharePoint(true) },
    sharePoint: sharePoint && { onClose: () => setSharePoint(false), onAdd: (source: { url: string; name: string }) => addSharePoint(adapter, toasts, source) },
  };
}

export function useLibraryActions(adapter: Adapter, sheets: readonly Sheet[], setOpenId: SetOpenId, { added, failed }: SheetToasts) {
  const [dialog, setDialog] = useState<{ kind: DialogKind; id: string }>();
  const settled = async (work: Promise<LibraryChangeResult>, done?: string, failure = "Couldn't save the change") => {
    const result = await work;
    if (result.state === 'confirmed') {
      if (done) added(done);
      return true;
    }
    if (result.state === 'refused') failed(failure, result.message, failure);
    else if (result.state === 'uncertain') failed('Not confirmed yet', result.message, 'sheets-pending');
    else added('Change recorded', result.message, 'sheets-recorded');
    return false;
  };
  const change = (id: string, edit: WorkbookLibraryAction['change'], done?: string, failure?: string) => settled(writeLibrary(adapter, id, edit), done, failure);
  const setTags = async (id: string, tags: readonly string[]) => {
    const result = await writeTags(adapter, id, tags);
    if (result && result.state !== 'recorded') await settled(Promise.resolve(result), undefined, "Couldn't save the tags");
  };
  const menu = (id: string, action: MenuAction) => {
    const sheet = sheets.find(item => item.id === id);
    if (!sheet) return;
    if (action === 'sync') void change(id, { kind: 'sync' }, `Synced ${sheet.name}`, `Couldn't sync ${sheet.name}`);
    else if (action === 'pin') void change(id, { kind: sheet.pinned ? 'unpin' : 'pin' });
    else setDialog({ kind: action, id });
  };
  const target = sheets.find(sheet => sheet.id === dialog?.id);
  const dialogActions = (target: Sheet) => ({
    rename: (name: string) => void change(target.id, { kind: 'rename', name }),
    clone: async (name: string) => {
      const result = await adapter.cloneLibrary(target.id, { name });
      if (result.state !== 'confirmed') return result.message;
      added(`Cloned ${target.name}`);
      return undefined;
    },
    link: (url: string) => void change(target.id, { kind: 'link', url }, `Linked ${target.name}`),
    remove: () => void change(target.id, { kind: 'remove' }).then(removed => { if (removed) setOpenId(current => current === target.id ? null : current); }),
  });
  return { menu, tags: (id: string, tags: readonly string[]) => void setTags(id, tags),
    dialog: dialog && target && { kind: dialog.kind, sheet: target, actions: dialogActions(target), onClose: () => setDialog(undefined) } };
}

export function useOpenSheetActions(adapter: Adapter, openId: string | null, setOpenId: SetOpenId, toasts: SheetToasts) {
  const { added, failed } = toasts;
  const { back, resetBack } = useBackNavigation(adapter, openId, setOpenId, toasts);
  const [copying, setCopying] = useState(false);
  const onMap = (worksheet: string, patch: Record<string, string | null> | null) => {
    if (!openId) return;
    resetBack();
    void editMapping(adapter, openId, worksheet, patch).then(({ result, latest }) => {
      if (result && result.state !== 'confirmed' && latest) failed("Couldn't save the columns", result.reason);
    });
  };
  const onCopy = (worksheet: string) => {
    if (!openId) return;
    setCopying(true);
    void copyMapping(adapter, openId, worksheet).then(result => {
      setCopying(false);
      if (result.state === 'confirmed') added('Columns copied');
      else failed("Couldn't copy the columns", result.message);
    });
  };
  return { back, mapping: { copying, onMap, onCopy }, repair: (worksheet: string) => onMap(worksheet, null) };
}
