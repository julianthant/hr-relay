import { useMemo, useRef, useState, useSyncExternalStore, type ChangeEvent, type RefObject, type SetStateAction } from 'react';
import { useDashboardCommandBinding } from '../../../state/client-context-model.js';
import type { WorkbookCompatibility, WorkbookLibraryEntry, WorkbookLibrarySyncStatus } from '../../../../models/dashboard/workbook-library.js';
import { refusalSentence, workbookFailure } from './sheets-v2-sentences.js';
import type { SheetAccess } from './sheets-v2-access-model.js';
import { ERROR_CATALOG } from '../../../../models/failures/error-catalog.js';
import { spreadsheetField } from '../../../../models/fields/workbook-fields.js';
import type { ONBOARDING_ROSTER_FIELDS } from '../../../../models/workflows/onboarding/roster.js';
import type { EditableWorkbook } from '../../../../rules/spreadsheets/workbook-io.js';
import { formatDayTime } from '../../../lib/date-format.js';
import type { ReconcileSaveResult } from '../../../state/spreadsheet-save.js';
import type { Adapter, SheetToasts } from './sheets-v2-library-model.js';
import { reloadSavedMapping } from './sheets-v2-writes.js';

export interface Field { readonly key: string; readonly label: string }
export interface Sheet {
  readonly id: string; readonly name: string; readonly sharePoint: string | null;
  readonly pinned: boolean; readonly tags: readonly string[];
  readonly workflow?: string; readonly run?: { readonly id: string; readonly day: string };
  readonly sync?: WorkbookLibrarySyncStatus;
  readonly updatedAt: string; readonly version: number;
}
export interface ImportDraft {
  readonly id: string; readonly name: string; readonly tags: readonly string[];
  readonly document?: EditableWorkbook; readonly adding?: boolean; readonly edited?: boolean; readonly pendingNote?: string;
}

function createImportDraftStore() {
  let draft: ImportDraft | undefined;
  const listeners = new Set<() => void>();
  return {
    read: () => draft,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    update: (change: SetStateAction<ImportDraft | undefined>) => {
      const next = typeof change === 'function' ? change(draft) : change;
      if (next === draft) return;
      draft = next;
      for (const listener of listeners) listener();
    },
  };
}

const importDraftStores = new WeakMap<object, ReturnType<typeof createImportDraftStore>>();
export function useImportDraft(adapter: object) {
  const authority = useDashboardCommandBinding()?.authority;
  const owner = authority?.profileTarget ?? authority?.epoch ?? adapter;
  let store = importDraftStores.get(owner);
  if (store === undefined) { store = createImportDraftStore(); importDraftStores.set(owner, store); }
  return { draft: useSyncExternalStore(store.subscribe, store.read, store.read), read: store.read, update: store.update };
}

export const searchProps = (value: string, change: (value: string) => void) =>
  ({ value, onChange: (event: ChangeEvent<HTMLInputElement>) => change(event.target.value), onClear: () => change('') });

export const stamp = (iso: string): string => formatDayTime(iso);

export const visibleWorkbook = ({ state }: WorkbookLibraryEntry): boolean => state.origin.kind !== 'unavailable' && !state.removed;

export const sheetOf = ({ libraryId, metadata, state: { origin, pinned, tags }, name, sync, updatedAt, version }: WorkbookLibraryEntry): Sheet => {
  const source = origin.kind === 'workflow' ? origin : undefined;
  return { id: libraryId, name, sharePoint: metadata.sharePoint?.url ?? null, pinned, tags,
    workflow: source?.workflowLabel, run: source && { id: source.runId, day: source.partitionDay }, sync, updatedAt, version };
};

export const syncFailureWhy = ({ sync }: Sheet) => sync?.lastResult === 'failed' ? workbookFailure(sync.lastFailureCode) : undefined;

export const tableOf = (sheet: Sheet): 'Pinned' | 'Spreadsheets' => sheet.pinned ? 'Pinned' : 'Spreadsheets';
export const tagsOf = (sheet: Sheet): readonly string[] => sheet.workflow ? [sheet.workflow, ...sheet.tags] : sheet.tags;
export const workflowTags = (sheets: readonly Sheet[]): readonly string[] => [...new Set(sheets.flatMap(sheet => sheet.workflow ? [sheet.workflow] : []))].toSorted();
export const operatorTags = (sheets: readonly Sheet[]): readonly string[] => [...new Set(sheets.flatMap(sheet => sheet.tags))].toSorted();
const MAX_TAGS = 20;
export const MAX_TAG_LENGTH = 40;
export function addTag(tags: readonly string[], text: string): readonly string[] | undefined {
  const tag = text.trim();
  if (!tag || tag.length > MAX_TAG_LENGTH || tags.length >= MAX_TAGS || tags.some(item => item.toLowerCase() === tag.toLowerCase())) return undefined;
  return [...tags, tag];
}

const ROSTER_ORDER: typeof ONBOARDING_ROSTER_FIELDS = ['email', 'fullName', 'livedName', 'eid', 'transactionNumber'];

export const fieldsOf = (ids: readonly WorkbookCompatibility['workflows'][number]['requiredWorkbookFields'][number][]): readonly Field[] => {
  const roster = ROSTER_ORDER.filter(key => ids.includes(key));
  return [...new Set([...roster, ...ids])].map(key => ({ key, label: spreadsheetField(key).label }));
};

type DiscardOffer = Extract<ReconcileSaveResult, { state: 'discard-available' }>;

function clearMappingReload(
  reloadRequest: RefObject<object | undefined>,
  pending: RefObject<object | undefined>,
  setOffer: (offer: undefined) => void,
) {
  reloadRequest.current = undefined;
  pending.current = undefined;
  setOffer(undefined);
}

function reportReload(result: Exclude<ReconcileSaveResult, DiscardOffer>, { added, failed }: SheetToasts, key: string) {
  if (result.state === 'draft-retained') failed('Later column changes are still unsaved', { key });
  else if (result.state === 'confirmed') added('Column save confirmed', { key });
  else if (result.state === 'reloaded') added(`Opened library version ${result.version}`, { key });
}

export function mappingDispatch(adapter: Adapter, id: string, { canMap, reportScope }: SheetAccess, failed: SheetToasts['failed']) {
  const canReport = reportScope();
  const authority = adapter.readAuthority();
  const visibleName = () => adapter.snapshot().catalog.find(entry => entry.libraryId === id && visibleWorkbook(entry))?.name;
  let name = visibleName();
  return {
    ready: () => {
      if (!canMap() || !canReport() || adapter.readAuthority() !== authority) return false;
      const current = visibleName();
      if (current === undefined) return false;
      name = current;
      return true;
    },
    refused: (action: 'Save' | 'Copy', reason: string, failure: string, sent?: true) => {
      if (adapter.readAuthority() !== authority || !canReport()) return;
      const active = canMap();
      if (name !== undefined && (active ? visibleName() === undefined : sent)) {
        const outcome = reason === ERROR_CATALOG.WORKBOOK_VERSION_CONFLICT.text ? 'conflict' : 'refused';
        failed(`${action} ${outcome} for ${name}, reopen it`, { name });
      } else if (active) {
        failed(refusalSentence(reason, { conflict: 'Changed elsewhere, reopen this spreadsheet', failure }));
      }
    },
  };
}

export function useMappingReload(adapter: Adapter, openId: string | null, canEdit: () => boolean, toasts: SheetToasts) {
  const [standing, setStanding] = useState<{ id: string; result: 'unproven' | 'unsettled' }>();
  if (standing !== undefined && standing.id !== openId) setStanding(undefined);
  const selection = useMemo(() => ({ adapter, openId }), [adapter, openId]);
  const selected = useRef(selection);
  selected.current = selection;
  const [offer, setOffer] = useState<{ result: DiscardOffer; confirming: boolean }>();
  const reloadRequest = useRef<object | undefined>(undefined);
  const pending = useRef<object | undefined>(undefined);
  const active = offer?.result.current() ? offer : undefined;
  const receipt = `sheets-save-${openId}`;
  const reload = () => {
    if (!openId || selected.current !== selection || !canEdit()) return;
    const request = {};
    reloadRequest.current = request;
    const current = () => reloadRequest.current === request && selected.current === selection && canEdit();
    pending.current = undefined;
    setOffer(undefined);
    setStanding(undefined);
    void reloadSavedMapping(adapter, openId, current).then(result => {
      if (!result || !current()) return;
      if (result.state === 'reloaded') setStanding({ id: openId, result: 'unproven' });
      if (result.state === 'uncertain') setStanding({ id: openId, result: 'unsettled' });
      if (result.state === 'discard-available') setOffer({ result, confirming: false });
      else reportReload(result, toasts, receipt);
    });
  };
  const discard = active && {
    open: active.confirming,
    setOpen: (confirming: boolean) => {
      if (!confirming) pending.current = undefined;
      setOffer(held => held === active ? { ...held, confirming } : held);
    },
    confirm: () => {
      if (pending.current || !active.confirming) return;
      const attempt = {};
      pending.current = attempt;
      const confirming = () => pending.current === attempt && selected.current === selection && canEdit();
      void active.result.discard(confirming).then(discarded => {
        if (pending.current !== attempt) return;
        pending.current = undefined;
        if (selected.current !== selection || !canEdit()) return;
        setOffer(undefined);
        if (openId) setStanding({ id: openId, result: discarded ? 'unproven' : 'unsettled' });
        if (discarded) toasts.added('Opened saved columns', { key: receipt });
      });
    },
  };
  return { reload, discard, standing: standing?.result, leave: () => clearMappingReload(reloadRequest, pending, setOffer) };
}
