import { useSyncExternalStore } from 'react';
import { ZodError } from 'zod';
import type { createSpreadsheetWiringAdapter, LibraryChangeResult } from '../../../state/spreadsheet-wiring-adapter.js';
import { draftHasUnsavedWork } from '../../../state/spreadsheet-draft.js';
import type { SpreadsheetSaveResult } from '../spreadsheet-editor-model.js';
import type { EditableWorkbook } from '../../../../rules/spreadsheets/workbook-io.js';
import { WorkbookLocalImportRequestSchema, type WorkbookLibraryAction } from '../../../../models/dashboard/workbook-library.js';
import { encodeEditableWorkbook } from '../../../../models/dashboard/workbooks.js';
import { initializeMissingColumnBindings } from '../../../../rules/spreadsheets/column-mapping.js';
import { mappingHeadersOf, withSheetMapping } from './sheets-v2-dataset-model.js';

type Adapter = ReturnType<typeof createSpreadsheetWiringAdapter>;
type Held = { importId: string; document: EditableWorkbook; tags: readonly string[]; running?: Promise<ImportOutcome> };
type ShownTags = ReadonlyMap<string, readonly string[]>;
type Writes = { held?: Held; queue: Promise<unknown>; edits: number; sentRefusals: WeakSet<EditableWorkbook>;
  library: Map<string, Promise<unknown>>; tags: ShownTags; unclear: ReadonlySet<string>; listeners: Set<() => void> };
const sessions = new WeakMap<Adapter, Writes>();
function writesOf(adapter: Adapter): Writes {
  const known = sessions.get(adapter);
  if (known) return known;
  const writes: Writes = { queue: Promise.resolve(), edits: 0, sentRefusals: new WeakSet(), library: new Map(), tags: new Map(), unclear: new Set(), listeners: new Set() };
  sessions.set(adapter, writes);
  return writes;
}

function useWrites<Value>(adapter: Adapter, select: (writes: Writes) => Value): Value {
  const writes = writesOf(adapter);
  const read = () => select(writes);
  const subscribe = (listener: () => void) => {
    writes.listeners.add(listener);
    return () => {
      writes.listeners.delete(listener);
    };
  };
  return useSyncExternalStore(subscribe, read, read);
}

export type ImportOutcome = { state: 'added'; name: string } | { state: 'pending' | 'failed'; reason: string; code?: string };

function localImportRefusal(importId: string, document: EditableWorkbook, tags: readonly string[]): string | undefined {
  try {
    WorkbookLocalImportRequestSchema.parse({ importId, workbook: encodeEditableWorkbook(document), tags });
  } catch (error) {
    if (!(error instanceof ZodError)) throw error;
    return 'Check the name, columns and tags.';
  }
  return undefined;
}

export function importWorkbook(adapter: Adapter, importId: string, document: EditableWorkbook, tags: readonly string[]): Promise<ImportOutcome> {
  const writes = writesOf(adapter);
  if (writes.held?.importId !== importId) {
    if (writes.held?.running) return Promise.resolve({ state: 'pending', reason: 'Another spreadsheet is still being added.' });
    const reason = localImportRefusal(importId, document, tags);
    if (reason) return Promise.resolve({ state: 'failed', reason });
    dropImport(adapter);
  }
  const held = writes.held ??= { importId, document, tags };
  if (held.running) return held.running;
  const running = (async (): Promise<ImportOutcome> => {
    const result = await adapter.importLocal(held.importId, held.document, held.tags);
    if (result.state === 'uncertain') return { state: 'pending', reason: result.message };
    writes.held = undefined;
    if (result.state === 'confirmed') return { state: 'added', name: held.document.name };
    return { state: 'failed', reason: result.message, code: result.code };
  })().finally(() => { held.running = undefined; });
  held.running = running;
  return running;
}
export function dropImport(adapter: Adapter): void {
  const writes = sessions.get(adapter), held = writes?.held;
  if (!writes || !held || held.running) return;
  writes.held = undefined; void adapter.refreshCatalog();
}

function hasMappingColumns(sheet: EditableWorkbook['sheets'][number], patch: Record<string, string | null>): boolean {
  const headers = mappingHeadersOf(sheet);
  return !!sheet.columnBindings && Object.values(patch).every(header => header === null || headers.includes(header));
}

export function editMapping(
  adapter: Adapter,
  id: string,
  { worksheet, patch, canEdit, ready = canEdit }: { worksheet: string; patch: Record<string, string | null> | null; canEdit: () => boolean; ready?: () => boolean },
): Promise<{ result?: SpreadsheetSaveResult; latest: boolean }> {
  if (!canEdit()) return Promise.resolve({ latest: true });
  const draft = adapter.draft(id);
  if (draft?.phase === 'unconfirmed' || draft?.intent?.worksheetId !== undefined) {
    return Promise.resolve({ latest: true, result: { state: 'refused', reason: 'Wait for the pending column change.' } });
  }
  const writes = writesOf(adapter), current = draft?.document;
  const sheet = current?.sheets.find(candidate => candidate.id === worksheet);
  if (!current || !sheet) return Promise.resolve({ latest: true, result: { state: 'refused', reason: 'Open the worksheet before mapping its columns.' } });
  if (patch !== null && !hasMappingColumns(sheet, patch)) {
    return Promise.resolve({ latest: true, result: { state: 'refused', reason: 'Column not found, reopen this spreadsheet' } });
  }
  const document = patch === null ? initializeMissingColumnBindings(current, worksheet) : withSheetMapping(current, worksheet, patch);
  adapter.change(id, document, true);
  const mine = ++writes.edits;
  const turn = writes.queue.then(async () => {
    if (canEdit()) await settleEarlier(adapter, id);
    const latest = adapter.draft(id);
    let result: SpreadsheetSaveResult | undefined;
    if (canEdit() && latest?.document === document && draftHasUnsavedWork(latest)) {
      if (latest.phase === 'edited' && (latest.refused || latest.heldReason)) {
        if (writes.sentRefusals.delete(document)) return { latest: mine === writes.edits };
        result = { state: 'refused', reason: latest.heldReason ?? 'Columns not saved, reopen this spreadsheet' };
      } else result = await adapter.save(id, document, ready);
    }
    if (result && result.state !== 'confirmed' && result.sent) rememberRefusal(writes, adapter.draft(id), document);
    return { result, latest: mine === writes.edits };
  });
  writes.queue = turn;
  return turn;
}

function rememberRefusal(writes: Writes, held: ReturnType<Adapter['draft']>, sent: EditableWorkbook) {
  if (held?.phase === 'edited' && held.refused && held.document !== sent) writes.sentRefusals.add(held.document);
}

export async function closeDraft(
  adapter: Adapter,
  id: string,
  discard: boolean,
  { current = () => true, retainUnconfirmed = false }: { current?: () => boolean; retainUnconfirmed?: boolean } = {},
): Promise<boolean> {
  if (!retainUnconfirmed || adapter.draft(id)?.phase !== 'unconfirmed') await writesOf(adapter).queue;
  if (!current()) return false;
  const draft = adapter.draft(id);
  if (retainUnconfirmed && draft?.phase === 'unconfirmed') return true;
  if (draft && !discard && draftHasUnsavedWork(draft)) return false;
  return adapter.close(id);
}

export function reloadSavedMapping(adapter: Adapter, id: string, canEdit: () => boolean) {
  const writes = writesOf(adapter), draft = adapter.draft(id);
  const turn = writes.queue.then(() => canEdit() && draft?.phase === 'unconfirmed' && adapter.draft(id) === draft
    ? adapter.reconcileSave(id, canEdit) : undefined);
  writes.queue = turn;
  return turn;
}

export function copyMapping(adapter: Adapter, id: string, worksheet: string, canEdit: () => boolean): Promise<LibraryChangeResult> {
  const writes = writesOf(adapter), draft = adapter.draft(id);
  const turn = writes.queue.then(() => canEdit() && draft?.phase === 'saved' && adapter.draft(id) === draft
    ? adapter.copyMapping(id, worksheet, canEdit) : changesUnavailable);
  writes.queue = turn;
  return turn;
}

async function settleEarlier(adapter: Adapter, id: string): Promise<LibraryChangeResult | undefined> {
  await writesOf(adapter).library.get(id);
  return adapter.snapshot().pendingLibraries.includes(id) ? adapter.settleLibrary(id) : undefined;
}

async function sendChange(adapter: Adapter, id: string, change: WorkbookLibraryAction['change']): Promise<LibraryChangeResult> {
  const entry = adapter.snapshot().catalog.find(item => item.libraryId === id);
  if (!entry) return { state: 'refused', message: 'The library changed, try again' };
  const result = await adapter.changeLibrary(entry, change);
  return result.state === 'uncertain' ? adapter.settleLibrary(id) : result;
}

export const changesUnavailable = { state: 'refused', message: 'The library is not ready, try again later' } as const;

export function writeLibrary(adapter: Adapter, id: string, change: WorkbookLibraryAction['change'], canEdit: () => boolean): Promise<LibraryChangeResult> {
  const writes = writesOf(adapter);
  const turn = settleEarlier(adapter, id)
    .then(earlier => earlier?.state === 'uncertain' ? earlier : canEdit() ? sendChange(adapter, id, change) : changesUnavailable);
  writes.library.set(id, turn);
  return turn;
}

function showTags(writes: Writes, id: string, tags?: readonly string[]): void {
  const next = new Map(writes.tags);
  if (tags) next.set(id, tags); else next.delete(id);
  writes.tags = next;
  for (const listener of writes.listeners) listener();
}

export async function writeTags(adapter: Adapter, id: string, { tags, canEdit }: { tags: readonly string[]; canEdit: () => boolean }): Promise<LibraryChangeResult | undefined> {
  const writes = writesOf(adapter);
  showTags(writes, id, tags);
  try {
    const result = await writeLibrary(adapter, id, { kind: 'set-tags', tags: [...tags] }, canEdit);
    return writes.tags.get(id) === tags ? result : undefined;
  } finally {
    if (writes.tags.get(id) === tags) showTags(writes, id);
  }
}

export function showUnclear(adapter: Adapter, id: string, unclear: boolean): void {
  const writes = writesOf(adapter);
  writes.unclear = new Set([...writes.unclear].filter(item => item !== id).concat(unclear ? [id] : []));
  for (const listener of writes.listeners) listener();
}

export const useUnclear = (adapter: Adapter): ReadonlySet<string> => useWrites(adapter, writes => writes.unclear);

export const useShownTags = (adapter: Adapter): ShownTags => useWrites(adapter, writes => writes.tags);
