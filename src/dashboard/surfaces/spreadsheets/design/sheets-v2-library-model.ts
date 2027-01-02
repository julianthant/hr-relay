import { useCallback, useLayoutEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { closeDraft, copyMapping, dropImport, editMapping, changesUnavailable, importWorkbook, useShownTags } from './sheets-v2-writes.js';
import { useToasts } from '../../../ds/primitives/toast-model.js';
import type { useSpreadsheetWiringAdapter } from '../../../state/spreadsheet-wiring-adapter.js';
import type { EditableWorkbook } from '../../../../rules/spreadsheets/workbook-io.js';
import { fieldsOf, mappingDispatch, sheetOf, useImportDraft, visibleWorkbook, type Field } from './sheets-v2-model.js';
import { workbookFailure } from './sheets-v2-sentences.js';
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
type ToastExtra = Readonly<{ key?: string; name?: string }>;
export type SheetToasts = ReturnType<typeof useSheetToasts>;
export function useSheetToasts() {
  const { toast } = useToasts();
  return { added: (title: string, line: ToastExtra = {}) => toast({ tone: 'success', title, ...line }),
    failed: (title: string, line: ToastExtra = {}) => toast({ tone: 'danger', title, ...line }) };
}

type SetOpenId = Dispatch<SetStateAction<string | null>>;

export function useSheetCatalog({ adapter, catalog, compatibility, mappingFieldIds, catalogLoading, catalogError }: Wiring) {
  const shownTags = useShownTags(adapter);
  const sheets = useMemo(() => catalog.filter(visibleWorkbook)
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

const IMPORT_FAILED = 'Could not import the spreadsheet';
const IMPORTED = 'Spreadsheet imported';

async function addSharePoint(adapter: Adapter, toasts: SheetToasts, { url, name }: { url: string; name: string }, current: () => boolean): Promise<string | null | undefined> {
  const result = await adapter.importSharePoint({ source: 'sharepoint', url, name }).catch(() => ({ state: 'uncertain' as const }));
  if (result.state === 'uncertain') return null;
  if (result.state !== 'confirmed') return workbookFailure(result.code, IMPORT_FAILED);
  if (current()) toasts.added(IMPORTED);
  return undefined;
}

async function addImport(adapter: Adapter, toasts: SheetToasts, { importId, document, tags }: { importId: string; document: EditableWorkbook; tags: readonly string[] }) {
  const outcome = await importWorkbook(adapter, importId, document, tags);
  if (outcome.state === 'added') {
    toasts.added(IMPORTED);
    return { saved: true };
  }
  if (outcome.state === 'pending') return { saved: false, pendingNote: 'Choose Add to library to check the save' };
  toasts.failed(workbookFailure(outcome.code, IMPORT_FAILED));
  return { saved: false };
}

async function readFile(file: File, { read, update }: ReturnType<typeof useImportDraft>, canEdit: SheetAccess['canEdit'], { failed }: SheetToasts) {
  if (!canEdit()) return;
  if (file.size > MAX_WORKBOOK_FILE_BYTES) {
    failed(`That file is over ${MAX_WORKBOOK_FILE_MEGABYTES} MB`);
    return;
  }
  const id = crypto.randomUUID();
  update({ id, name: file.name.replace(/\.(xlsx|csv)$/iu, ''), tags: [] });
  try {
    const data = await file.arrayBuffer();
    if (read()?.id !== id) return;
    if (!canEdit()) {
      update(undefined);
      return;
    }
    const document = prepareSpreadsheetColumns(await importSpreadsheetInWorker(file.name, data));
    update(current => current?.id === id ? { ...current, document } : current);
  } catch {
    if (read()?.id !== id) return;
    update(undefined);
    failed('Choose a readable .xlsx or .csv file');
  }
}

export function useSheetImport(adapter: Adapter, toasts: SheetToasts, { readOnly, canEdit }: SheetAccess) {
  const store = useImportDraft(adapter);
  const { draft, update: setImportDraft } = store;
  const [sharePoint, setSharePoint] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  if (readOnly && sharePoint) setSharePoint(false);
  const onDiscard = () => {
    setImportDraft(undefined);
    dropImport(adapter);
  };
  const onAdd = () => {
    const draft = store.read();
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
    importFile: { input, readOnly, onFile: (file: File) => void readFile(file, store, canEdit, toasts) },
    importMenu: { onBrowse: () => { if (canEdit()) input.current?.click(); }, onSharePoint: () => { if (canEdit()) setSharePoint(true); } },
    sharePoint: !readOnly && sharePoint && {
      onClose: () => setSharePoint(false),
      onCheck: () => void adapter.refreshCatalog(),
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

export function useOpenSheetActions(adapter: Adapter, openId: string | null, { setOpenId, access }: SheetNavigation, toasts: SheetToasts) {
  const { canMap } = access;
  const { added, failed } = toasts;
  const { back, resetBack, discardOnBack } = useBackNavigation(adapter, openId, setOpenId, toasts);
  const onMap = (worksheet: string, patch: Record<string, string | null> | null) => {
    if (!canMap() || !openId) return;
    const unavailable = mappingUnavailable(adapter.snapshot());
    if (unavailable && (patch !== null || unavailable.catalogReadFailed)) return;
    resetBack();
    const dispatch = mappingDispatch(adapter, openId, access, failed);
    void editMapping(adapter, openId, { worksheet, patch, canEdit: canMap, ready: dispatch.ready }).then(({ result, latest }) => {
      if (!result || result.state === 'confirmed' || (!latest && !result.sent)) return;
      const held = adapter.draft(openId);
      if (held?.phase === 'unconfirmed' && !result.sent) return;
      const failure = held?.phase === 'edited' && held.refused ? 'Columns not saved, reopen this spreadsheet'
        : held?.phase === 'edited' && held.heldReason ? held.heldReason : 'Could not save the columns, try again';
      dispatch.refused('Save', result.reason, failure, result.sent);
    });
  };
  const onCopy = (worksheet: string) => {
    if (!canMap() || !openId) return;
    const dispatch = mappingDispatch(adapter, openId, access, failed);
    void copyMapping(adapter, openId, worksheet, dispatch.ready).then(result => {
      if (result.state === 'confirmed') {
        if (canMap()) added('Columns copied');
      } else if (result.sent || adapter.draft(openId)?.phase !== 'unconfirmed') {
        dispatch.refused('Copy', result.message, 'Columns not copied, reopen this spreadsheet', result.sent);
      }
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
