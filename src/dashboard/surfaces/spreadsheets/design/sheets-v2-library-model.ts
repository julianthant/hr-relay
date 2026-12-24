import { useCallback, useLayoutEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { closeDraft, copyMapping, dropImport, editMapping, changesUnavailable, importWorkbook, pendingImportName, useShownTags } from './sheets-v2-writes.js';
import { toastSentence, useToasts } from '../../../ds/primitives/toast-model.js';
import type { useSpreadsheetWiringAdapter } from '../../../state/spreadsheet-wiring-adapter.js';
import type { EditableWorkbook } from '../../../../rules/spreadsheets/workbook-io.js';
import { fieldsOf, sheetOf, useImportDraft, type Field } from './sheets-v2-model.js';
import { refusalSentence } from './sheets-v2-sentences.js';
import type { SheetAccess } from './sheets-v2-access-model.js';
import { MAX_WORKBOOK_FILE_BYTES, MAX_WORKBOOK_FILE_MEGABYTES } from '../../../../rules/spreadsheets/workbook-size.js';
import { prepareSpreadsheetColumns } from '../../../../rules/spreadsheets/column-mapping.js';
import { importSpreadsheetInWorker } from '../spreadsheet-import-client.js';
import { SPREADSHEET_FIELDS } from '../../../../models/fields/workbook-fields.js';

export function additionalMappedFields(fields: readonly Field[], mappedKeys: readonly string[]): readonly Field[] {
  const active = new Set(fields.map(field => field.key));
  return mappedKeys.filter(key => !active.has(key)).map(key => ({ key, label: SPREADSHEET_FIELDS.find(field => field.id === key)?.label ?? key }));
}

type Wiring = ReturnType<typeof useSpreadsheetWiringAdapter>;
export type Adapter = Wiring['adapter'];
type ToastExtra = Readonly<{ name?: string; key?: string }>;
export type SheetToasts = ReturnType<typeof useSheetToasts>;
export function useSheetToasts() {
  const { toast } = useToasts();
  return { added: (title: string, line: ToastExtra = {}) => toast({ tone: 'success', title, ...line }),
    failed: (title: string, line: ToastExtra = {}) => toast({ tone: 'danger', title, ...line }) };
}

type SetOpenId = Dispatch<SetStateAction<string | null>>;

export function useSheetCatalog({ adapter, catalog, compatibility, mappingFieldIds, catalogLoading, catalogError }: Wiring) {
  const shownTags = useShownTags(adapter);
  const sheets = useMemo(() => catalog.filter(entry => entry.state.origin.kind !== 'unavailable' && !entry.state.removed)
    .map(sheetOf).map(sheet => ({ ...sheet, tags: shownTags.get(sheet.id) ?? sheet.tags })), [catalog, shownTags]);
  const fields = useMemo(() => fieldsOf(compatibility?.workflows.flatMap(workflow => workflow.requiredWorkbookFields) ?? []), [compatibility]);
  const retainedFields = useMemo(() => fieldsOf(mappingFieldIds ?? []), [mappingFieldIds]);
  return { sheets, fields, workbookFields: compatibility ? fields : retainedFields, catalogSettled: !catalogLoading && !catalogError };
}

function useBackNavigation(adapter: Adapter, openId: string | null, setOpenId: SetOpenId, { failed }: SheetToasts) {
  const attempt = useRef<object>(undefined);
  const [askingId, setAskingId] = useState<string>();
  const resetBack = useCallback(() => {
    attempt.current = undefined;
    setAskingId(undefined);
  }, []);
  if (askingId !== undefined && askingId !== openId) setAskingId(undefined);
  useLayoutEffect(() => () => { attempt.current = undefined; }, [adapter, openId]);
  const leave = (discard: boolean) => {
    const id = openId;
    if (!id) return;
    const mine = {};
    attempt.current = mine;
    const current = () => attempt.current === mine;
    void closeDraft(adapter, id, discard, { current, retainUnconfirmed: true }).then(closed => {
      if (!current()) return;
      if (closed) {
        resetBack();
        setOpenId(selected => selected === id ? null : selected);
      } else if (discard) failed('Could not close the spreadsheet');
      else setAskingId(id);
    });
  };
  return { back: () => leave(false), resetBack,
    discardOnBack: { open: askingId !== undefined, close: () => setAskingId(undefined), confirm: () => leave(true) } };
}

const notAdded = ({ failed }: SheetToasts, reason: string) => failed(toastSentence(reason, "Could not add the spreadsheet"));

async function addSharePoint(adapter: Adapter, toasts: SheetToasts, { url, name }: { url: string; name: string }, current: () => boolean): Promise<string | undefined> {
  const result = await adapter.importSharePoint({ source: 'sharepoint', url, name }).catch(() => ({
    state: 'uncertain' as const,
    message: 'The spreadsheet may not have been added. Check the list before trying again.',
  }));
  if (result.state === 'uncertain') return `${name} may already be added; check the list first`;
  if (result.state !== 'confirmed') return result.message.replace(/\.$/u, '');
  if (current()) toasts.added(`Added ${name}`, { name });
  return undefined;
}

async function addImport(adapter: Adapter, toasts: SheetToasts, { importId, document, tags }: { importId: string; document: EditableWorkbook; tags: readonly string[] }) {
  const outcome = await importWorkbook(adapter, importId, document, tags);
  if (outcome.state === 'added') {
    toasts.added(`Added ${outcome.name}`, { name: outcome.name });
    return { saved: true };
  }
  if (outcome.state === 'pending') return { saved: false, pendingNote: `Not confirmed yet, choose Add to library to check ${pendingImportName(adapter)}` };
  notAdded(toasts, outcome.reason);
  return { saved: false };
}

function refusedForSize({ size }: File, { failed }: SheetToasts): boolean {
  if (size <= MAX_WORKBOOK_FILE_BYTES) return false;
  failed(`That file is over ${MAX_WORKBOOK_FILE_MEGABYTES} MB`);
  return true;
}

export function useSheetImport(adapter: Adapter, toasts: SheetToasts, { readOnly, canEdit }: SheetAccess) {
  const { draft, read: readImportDraft, update: setImportDraft } = useImportDraft(adapter);
  const [sharePoint, setSharePoint] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  if (readOnly && sharePoint) setSharePoint(false);
  const onFile = async (file: File) => {
    if (!canEdit() || refusedForSize(file, toasts)) return;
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
      toasts.failed('Choose a readable .xlsx or .csv file');
    }
  };
  const onDiscard = () => {
    setImportDraft(undefined);
    dropImport(adapter);
  };
  const onAdd = () => {
    const draft = readImportDraft();
    if (!canEdit() || !draft?.document || draft.adding) return;
    setImportDraft({ ...draft, adding: true, pendingNote: undefined });
    void addImport(adapter, toasts, { importId: draft.id, document: { ...draft.document, name: draft.name.trim() }, tags: draft.tags }).then(({ saved, pendingNote }) => {
      setImportDraft(current => {
        if (current?.id !== draft.id) return current;
        return saved ? undefined : { ...current, adding: false, pendingNote };
      });
    });
  };
  return {
    importDraft: !readOnly && draft && { draft, adding: draft.adding === true, onChange: (next: typeof draft) => { if (canEdit()) setImportDraft({ ...next, edited: true }); }, onDiscard, onAdd },
    importFile: { input, readOnly, onFile: (file: File) => void onFile(file) },
    importMenu: { onBrowse: () => { if (canEdit()) input.current?.click(); }, onSharePoint: () => { if (canEdit()) setSharePoint(true); } },
    sharePoint: !readOnly && sharePoint && {
      onClose: () => setSharePoint(false),
      onAdd: (source: { url: string; name: string }, current: () => boolean) =>
        canEdit() ? addSharePoint(adapter, toasts, source, () => current() && canEdit()) : Promise.resolve(changesUnavailable.message),
    },
  };
}

export interface SheetNavigation { readonly setOpenId: SetOpenId; readonly access: SheetAccess }

function mappingUnavailable({ catalogReadFailed, catalogLoading, catalogRefreshing, catalogError }: Pick<Wiring, 'catalogReadFailed' | 'catalogLoading' | 'catalogRefreshing' | 'catalogError'>) {
  if ((catalogLoading || catalogRefreshing) && !catalogReadFailed) return { reason: 'Refreshing column mapping options' };
  if (catalogReadFailed || catalogError) return { reason: 'Reload Spreadsheets to restore access to column mapping', catalogReadFailed };
  return undefined;
}

const CHANGED_ELSEWHERE = 'Changed elsewhere, reopen this spreadsheet';

export function useOpenSheetActions(adapter: Adapter, openId: string | null, { setOpenId, access: { canEdit } }: SheetNavigation, toasts: SheetToasts) {
  const { added, failed } = toasts;
  const { back, resetBack, discardOnBack } = useBackNavigation(adapter, openId, setOpenId, toasts);
  const onMap = (worksheet: string, patch: Record<string, string | null> | null) => {
    if (!canEdit() || !openId) return;
    if (patch !== null && mappingUnavailable(adapter.snapshot())) return;
    resetBack();
    void editMapping(adapter, openId, { worksheet, patch, canEdit }).then(({ result, latest }) => {
      if (result && result.state !== 'confirmed' && latest && adapter.draft(openId)?.phase !== 'unconfirmed') {
        const held = adapter.draft(openId);
        const failure = held?.phase === 'edited' && held.refused ? 'Columns not saved, reopen this spreadsheet' : 'Could not save the columns, try again';
        failed(refusalSentence(result.reason, { conflict: CHANGED_ELSEWHERE, failure }));
      }
    });
  };
  const onCopy = (worksheet: string) => {
    if (!canEdit() || !openId) return;
    void copyMapping(adapter, openId, worksheet, canEdit).then(result => {
      if (result.state === 'confirmed') added('Columns copied');
      else if (adapter.draft(openId)?.phase !== 'unconfirmed') failed(refusalSentence(result.message, { conflict: CHANGED_ELSEWHERE, failure: 'Columns not copied, reopen this spreadsheet' }));
    });
  };
  return { back, resetBack, discardOnBack, mapping: { onMap, onCopy }, repair: (worksheet: string) => onMap(worksheet, null) };
}

export function mappingSetup(wiring: Wiring, onRepair: (worksheet: string) => void) {
  return {
    repair: { onRepair, missing: new Set(wiring.draft?.opened?.workbook.sheets.filter(sheet => !sheet.columnBindings).map(sheet => sheet.id)) },
    mappingUnavailable: mappingUnavailable(wiring),
  };
}
