import { useMemo, useRef, useState, useSyncExternalStore, type ChangeEvent, type RefObject, type SetStateAction } from 'react';
import { useDashboardCommandBinding } from '../../../state/client-context-model.js';
import type { WorkbookCompatibility, WorkbookLibraryEntry, WorkbookLibrarySyncStatus } from '../../../../models/dashboard/workbook-library.js';
import { ERROR_CATALOG } from '../../../../models/failures/error-catalog.js';
import { spreadsheetField } from '../../../../models/fields/workbook-fields.js';
import type { EditableWorkbook } from '../../../../rules/spreadsheets/workbook-io.js';
import { formatDayTime } from '../../../lib/date-format.js';
import type { ReconcileSaveResult } from '../../../state/spreadsheet-save.js';
import { toastSentence } from '../../../ds/primitives/toast-model.js';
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

export const sheetOf = ({ libraryId, metadata, state: { origin, pinned, tags }, name, sync, updatedAt, version }: WorkbookLibraryEntry): Sheet => {
  const source = origin.kind === 'workflow' ? origin : undefined;
  return { id: libraryId, name, sharePoint: metadata.sharePoint?.url ?? null, pinned, tags,
    workflow: source?.workflowLabel, run: source && { id: source.runId, day: source.partitionDay }, sync, updatedAt, version };
};

const SYNC_WHY = ['WORKBOOK_SYNC_FAILED', 'WORKBOOK_SYNC_NOT_APPLIED', 'WORKBOOK_VERSION_CONFLICT', 'WORKBOOK_METADATA_UNSUPPORTED'] as const;
export function syncFailureWhy(sheet: Sheet): string | undefined {
  if (sheet.sync?.lastResult !== 'failed') return undefined;
  const code = SYNC_WHY.find(known => known === sheet.sync?.lastFailureCode) ?? 'WORKBOOK_SYNC_FAILED';
  return ERROR_CATALOG[code].text;
}

const SYNC_SENTENCES: Partial<Record<string, (name: string) => string>> = {
  WORKBOOK_SYNC_IMPORT_FAILED: name => `${name} is not a workbook, change its link`,
  WORKBOOK_METADATA_UNSUPPORTED: name => `Save ${name} as plain values, then sync`,
  WORKBOOK_VERSION_CONFLICT: name => `${name} changed, sync it again`,
  WORKBOOK_SYNC_LAYOUT_CHANGED: name => `Restore the columns of ${name}, then sync`,
  WORKBOOK_SYNC_CONTEXT_CHANGED: name => `Settings changed, sync ${name} again`,
  WORKBOOK_SYNC_LINK_REQUIRED: name => `Link ${name} to SharePoint before syncing`,
  WORKBOOK_SYNC_NOT_APPLIED: name => `Could not apply ${name}, sync it again`,
  SHAREPOINT_SIGN_IN_FAILED: name => `SharePoint sign-in failed, sync ${name} again`,
  SHAREPOINT_LINK_UNSUPPORTED: name => `Give ${name} a direct file link, then sync`,
  SHAREPOINT_DOWNLOAD_FAILED: name => `Could not download ${name}, sync it again`,
  SHAREPOINT_DOWNLOAD_TOO_LARGE: name => `Make ${name} smaller than 20 MB, then sync`,
};
export const syncFailureSentence = (name: string, code: string | null | undefined): string =>
  SYNC_SENTENCES[code ?? '']?.(name) ?? `Could not sync ${name}, try again`;

const NAMES_A_STEP = /^(?:Wait|Open|Save) |, (?:try again|reopen)/u;
export function refusalSentence(reason: string, { conflict, failure }: { conflict: string; failure: string }): string {
  if (reason === ERROR_CATALOG.WORKBOOK_VERSION_CONFLICT.text) return conflict;
  return NAMES_A_STEP.test(reason) ? toastSentence(reason, failure) : failure;
}

export const tableOf = (sheet: Sheet): 'Pinned' | 'Spreadsheets' => sheet.pinned ? 'Pinned' : 'Spreadsheets';
export const newestFirst = (sheets: readonly Sheet[]): readonly Sheet[] => sheets.toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt));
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

export const fieldsOf = (ids: readonly WorkbookCompatibility['workflows'][number]['requiredWorkbookFields'][number][]): readonly Field[] =>
  [...new Set(ids)].map(key => ({ key, label: spreadsheetField(key).label }));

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
