import { useCallback, useLayoutEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { closeDraft, copyMapping, dropImport, editMapping, importWorkbook, pendingImportName, reloadSavedMapping, useShownTags } from './sheets-v2-writes.js';
import { useToasts } from '../../../ds/primitives/toast-model.js';
import type { useSpreadsheetWiringAdapter } from '../../../state/spreadsheet-wiring-adapter.js';
import type { EditableWorkbook } from '../../../../rules/spreadsheets/workbook-io.js';
import { fieldsOf, sheetOf, useImportDraft, type Field } from './sheets-v2-model.js';
import type { SheetAccess } from './sheets-v2-access-model.js';
import { prepareSpreadsheetColumns } from '../../../../rules/spreadsheets/column-mapping.js';
import { importSpreadsheetInWorker } from '../spreadsheet-import-client.js';
import { SPREADSHEET_FIELDS } from '../../../../models/fields/workbook-fields.js';

export function additionalMappedFields(fields: readonly Field[], mappedKeys: readonly string[]): readonly Field[] {
  const active = new Set(fields.map(field => field.key));
  return mappedKeys.filter(key => !active.has(key)).map(key => ({ key, label: SPREADSHEET_FIELDS.find(field => field.id === key)?.label ?? key }));
}

function unusableRowsNote(count: number) {
  return count > 0 ? `${count} ${count === 1 ? 'row has' : 'rows have'} no usable employee ID and will be read as missing.` : undefined;
}

type Wiring = ReturnType<typeof useSpreadsheetWiringAdapter>;
export type Adapter = Wiring['adapter'];
export type SheetToasts = ReturnType<typeof useSheetToasts>;
export function useSheetToasts() {
  const { toast, dismiss } = useToasts();
  return { dismiss,
    added: (title: string, description?: string, key?: string) => toast({ tone: 'success', title, description, key }),
    failed: (title: string, description: string, key?: string) => toast({ tone: 'danger', title, description, key }) };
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
    void closeDraft(adapter, id, attempt.warning !== undefined, { current, retainUnconfirmed: true }).then(closed => {
      if (!current()) return;
      if (!closed) {
        if (attempt.warning) dismiss(attempt.warning);
        attempt.warning = adapter.draft(id)?.intent
          ? failed('Column save unconfirmed', 'Reload saved columns to resolve the pending save.')
          : failed("Column changes aren't saved", 'Edit a column to retry, or choose Back again to discard.');
      }
      else {
        resetBack();
        setOpenId(selected => selected === id ? null : selected);
      }
    });
  };
  return { back, resetBack };
}

const notAdded = ({ failed }: SheetToasts, reason: string) => failed("Couldn't add the spreadsheet", reason);

async function addSharePoint(adapter: Adapter, toasts: SheetToasts, { url, name }: { url: string; name: string }, current: () => boolean) {
  const result = await adapter.importSharePoint({ source: 'sharepoint', url, name }).catch(() => ({
    state: 'uncertain' as const,
    message: 'The spreadsheet may not have been added. Check the list before trying again.',
  }));
  if (!current()) return false;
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
    sharePoint: !notice && sharePoint && {
      onClose: () => setSharePoint(false),
      onAdd: (source: { url: string; name: string }, current: () => boolean) =>
        canEdit() ? addSharePoint(adapter, toasts, source, () => current() && canEdit()) : Promise.resolve(false),
    },
  };
}

export interface SheetNavigation { readonly setOpenId: SetOpenId; readonly access: SheetAccess }

function mappingUnavailable({ catalogReadFailed, catalogLoading, catalogRefreshing, catalogError }: Pick<Wiring, 'catalogReadFailed' | 'catalogLoading' | 'catalogRefreshing' | 'catalogError'>) {
  if ((catalogLoading || catalogRefreshing) && !catalogReadFailed) return { reason: 'Refreshing column mapping options.' };
  if (catalogReadFailed || catalogError) return { reason: 'Reload Spreadsheets to restore access to column mapping.', catalogReadFailed };
  return undefined;
}

export function useOpenSheetActions(adapter: Adapter, openId: string | null, { setOpenId, access: { canEdit } }: SheetNavigation, toasts: SheetToasts) {
  const { added, failed } = toasts;
  const { back, resetBack } = useBackNavigation(adapter, openId, setOpenId, toasts);
  const selected = useRef(openId);
  selected.current = openId;
  const onMap = (worksheet: string, patch: Record<string, string | null> | null) => {
    if (!canEdit() || !openId) return;
    if (patch !== null && mappingUnavailable(adapter.snapshot())) return;
    resetBack();
    void editMapping(adapter, openId, { worksheet, patch, canEdit }).then(({ result, latest }) => {
      if (result && result.state !== 'confirmed' && latest && adapter.draft(openId)?.phase !== 'unconfirmed') {
        failed("Couldn't save the columns", result.reason);
      }
    });
  };
  const onCopy = (worksheet: string) => {
    if (!canEdit() || !openId) return;
    void copyMapping(adapter, openId, worksheet, canEdit).then(result => {
      if (result.state === 'confirmed') added('Columns copied');
      else if (adapter.draft(openId)?.phase !== 'unconfirmed') failed("Couldn't copy the columns", result.message);
    });
  };
  const reloadMapping = () => {
    if (!openId || !canEdit()) return;
    const current = () => selected.current === openId && canEdit();
    const receipt = `sheets-save-${openId}`;
    resetBack();
    void reloadSavedMapping(adapter, openId, current).then(result => {
      if (!result || !current()) return;
      if (result.state === 'uncertain') failed('Column save unconfirmed', result.reason, receipt);
      else if (result.state === 'draft-retained') failed('Earlier column save confirmed', 'Your later column changes are still unsaved.', receipt);
      else if (result.state === 'confirmed') added('Column save confirmed', undefined, receipt);
      else added(`Opened library version ${result.version}`, 'The earlier save remains unconfirmed.', receipt);
    });
  };
  return { back, mapping: { onMap, onCopy }, repair: (worksheet: string) => onMap(worksheet, null), reloadMapping };
}

export function mappingSetup(wiring: Wiring, onRepair: (worksheet: string) => void) {
  return {
    repair: { onRepair, missing: new Set(wiring.draft?.opened?.workbook.sheets.filter(sheet => !sheet.columnBindings).map(sheet => sheet.id)) },
    mappingUnavailable: mappingUnavailable(wiring),
  };
}
