import { useCallback, useLayoutEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { closeDraft, copyMapping, dropImport, editMapping, importWorkbook, pendingImportName, useShownTags, writeLibrary, writeTags } from './sheets-v2-writes.js';
import { useToasts } from '../../../ds/primitives/toast-model.js';
import type { LibraryChangeResult, useSpreadsheetWiringAdapter } from '../../../state/spreadsheet-wiring-adapter.js';
import type { WorkbookLibraryAction } from '../../../../models/dashboard/workbook-library.js';
import type { EditableWorkbook } from '../../../../rules/spreadsheets/workbook-io.js';
import { fieldsOf, sheetOf, useImportDraft, type Sheet } from './sheets-v2-model.js';
import type { SheetAccess } from './sheets-v2-access-model.js';
import type { DialogKind } from './sheets-v2-dialogs.js';
import type { MenuAction } from './sheets-v2-ui.js';
import { prepareSpreadsheetColumns } from '../spreadsheet-column-import-model.js';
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

async function addImport(adapter: Adapter, toasts: SheetToasts, { importId, document, tags }: { importId: string; document: EditableWorkbook; tags: readonly string[] }) {
  const outcome = await importWorkbook(adapter, importId, document, tags);
  if (outcome.state === 'added') {
    toasts.added(`Added ${outcome.name}`, unusableRowsNote(outcome.rowsWithoutEid));
    return true;
  }
  if (outcome.state === 'pending') toasts.failed(`Still confirming ${pendingImportName(adapter)}`, 'Choose Add to library again to check.');
  else notAdded(toasts, outcome.reason);
  return false;
}

export function useSheetImport(adapter: Adapter, toasts: SheetToasts, { notice, canEdit }: SheetAccess) {
  const { draft, read: readImportDraft, update: setImportDraft } = useImportDraft(adapter);
  const [sharePoint, setSharePoint] = useState(false);
  if (notice && sharePoint) setSharePoint(false);
  const onFile = async (file: File) => {
    if (!canEdit()) return;
    const id = crypto.randomUUID();
    setImportDraft({ id, name: file.name.replace(/\.(xlsx|csv)$/iu, ''), tags: [] });
    try {
      const data = await file.arrayBuffer();
      if (readImportDraft()?.id !== id) return;
      if (!canEdit()) {
        setImportDraft(undefined);
        return;
      }
      const document = prepareSpreadsheetColumns(await importSpreadsheetInWorker(file.name, data));
      setImportDraft(current => current?.id === id ? { ...current, document } : current);
    } catch {
      if (readImportDraft()?.id !== id) return;
      setImportDraft(undefined);
      toasts.failed("Couldn't read that file", 'Choose an .xlsx or .csv file.');
    }
  };
  const onDiscard = () => {
    setImportDraft(undefined);
    dropImport(adapter);
  };
  const onAdd = () => {
    const draft = readImportDraft();
    if (!canEdit() || !draft?.document || draft.adding) return;
    setImportDraft({ ...draft, adding: true });
    void addImport(adapter, toasts, { importId: draft.id, document: { ...draft.document, name: draft.name.trim() }, tags: draft.tags }).then(saved => {
      setImportDraft(current => {
        if (current?.id !== draft.id) return current;
        return saved ? undefined : { ...current, adding: false };
      });
    });
  };
  return {
    importDraft: !notice && draft && { draft, adding: draft.adding === true, onChange: (next: typeof draft) => { if (canEdit()) setImportDraft(next); }, onDiscard, onAdd },
    importMenu: { onFile: (file: File) => void onFile(file), canEdit, onSharePoint: () => { if (canEdit()) setSharePoint(true); } },
    sharePoint: !notice && sharePoint && { onClose: () => setSharePoint(false), onAdd: (source: { url: string; name: string }) => canEdit() ? addSharePoint(adapter, toasts, source) : Promise.resolve(false) },
  };
}

interface SheetNavigation { readonly setOpenId: SetOpenId; readonly access: SheetAccess }

export function useLibraryActions(adapter: Adapter, sheets: readonly Sheet[], { setOpenId, access: { notice, canChange } }: SheetNavigation, { added, failed }: SheetToasts) {
  const [dialog, setDialog] = useState<{ kind: DialogKind; id: string }>();
  if (notice && dialog) setDialog(undefined);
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
  const change = (id: string, edit: WorkbookLibraryAction['change'], done?: string, failure?: string) => canChange() ? settled(writeLibrary(adapter, id, edit, canChange), done, failure) : Promise.resolve(false);
  const setTags = async (id: string, tags: readonly string[]) => {
    if (!canChange()) return;
    const result = await writeTags(adapter, id, { tags, canEdit: canChange });
    if (result && result.state !== 'recorded') await settled(Promise.resolve(result), undefined, "Couldn't save the tags");
  };
  const menu = (id: string, action: MenuAction) => {
    const sheet = sheets.find(item => item.id === id);
    if (!canChange() || !sheet) return;
    if (action === 'sync') void change(id, { kind: 'sync' }, `Synced ${sheet.name}`, `Couldn't sync ${sheet.name}`);
    else if (action === 'pin') void change(id, { kind: sheet.pinned ? 'unpin' : 'pin' });
    else setDialog({ kind: action, id });
  };
  const target = sheets.find(sheet => sheet.id === dialog?.id);
  const dialogActions = (target: Sheet) => ({
    rename: (name: string) => void change(target.id, { kind: 'rename', name }),
    clone: async (name: string) => {
      if (!canChange()) return 'Changes are unavailable. Try again when the library is ready.';
      const result = await adapter.cloneLibrary(target.id, { name });
      if (result.state !== 'confirmed') return result.message;
      added(`Cloned ${target.name}`);
      return undefined;
    },
    link: (url: string) => void change(target.id, { kind: 'link', url }, `Linked ${target.name}`),
    remove: () => void change(target.id, { kind: 'remove' }).then(removed => {
      if (!removed) return;
      setOpenId(current => current === target.id ? null : current);
    }),
  });
  return { menu, tags: (id: string, tags: readonly string[]) => void setTags(id, tags),
    dialog: !notice && dialog && target && { kind: dialog.kind, sheet: target, actions: dialogActions(target), onClose: () => setDialog(undefined) } };
}

export function useOpenSheetActions(adapter: Adapter, openId: string | null, { setOpenId, access: { canEdit } }: SheetNavigation, toasts: SheetToasts) {
  const { added, failed } = toasts;
  const { back, resetBack } = useBackNavigation(adapter, openId, setOpenId, toasts);
  const [copying, setCopying] = useState(false);
  const onMap = (worksheet: string, patch: Record<string, string | null>) => {
    if (!canEdit() || !openId) return;
    resetBack();
    void editMapping(adapter, openId, { worksheet, patch, canEdit }).then(({ result, latest }) => {
      if (result && result.state !== 'confirmed' && latest) failed("Couldn't save the columns", result.reason);
    });
  };
  const onCopy = (worksheet: string) => {
    if (!canEdit() || !openId) return;
    setCopying(true);
    void copyMapping(adapter, openId, worksheet, canEdit).then(result => {
      setCopying(false);
      if (result.state === 'confirmed') added('Columns copied');
      else failed("Couldn't copy the columns", result.message);
    });
  };
  return { back, mapping: { copying, onMap, onCopy } };
}
