import { useSyncExternalStore, type ChangeEvent, type SetStateAction } from 'react';
import { useDashboardCommandBinding } from '../../../state/client-context-model.js';
import type { WorkbookCompatibility, WorkbookLibraryEntry, WorkbookLibrarySyncStatus } from '../../../../models/dashboard/workbook-library.js';
import { ERROR_CATALOG } from '../../../../models/failures/error-catalog.js';
import { spreadsheetField } from '../../../../models/fields/workbook-fields.js';
import type { EditableWorkbook } from '../../../../rules/spreadsheets/workbook-io.js';
import { formatDayTime } from '../../../lib/date-format.js';

export interface Field { readonly key: string; readonly label: string }
export interface Sheet {
  readonly id: string; readonly name: string; readonly sharePoint: string | null;
  readonly pinned: boolean; readonly tags: readonly string[];
  readonly workflow?: string; readonly run?: { readonly id: string; readonly day: string };
  readonly sync?: WorkbookLibrarySyncStatus;
  readonly updatedAt: string; readonly version: number;
}
export interface ImportDraft { readonly id: string; readonly name: string; readonly tags: readonly string[]; readonly document?: EditableWorkbook; readonly adding?: boolean }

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

export const fieldsOf = (compatibility: WorkbookCompatibility): readonly Field[] =>
  [...new Set(compatibility.workflows.flatMap(workflow => workflow.requiredWorkbookFields))].map(key => ({ key, label: spreadsheetField(key).label }));
