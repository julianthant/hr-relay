import { ERROR_CATALOG } from '../../models/failures/error-catalog.js';
import type { SavedWorkbook } from '../../models/dashboard/workbooks.js';
import { spreadsheetSaveMatches } from '../surfaces/spreadsheets/spreadsheet-editor-model.js';
import { isDraftRefusal } from './spreadsheet-draft.js';
import { draftKey, draftRow, libraryRow, moveDraft, publishLibrary, showDraft, summaryRow, withOrigin, type OriginStatus, type SpreadsheetLibrary } from './spreadsheet-library.js';

async function requestList(library: SpreadsheetLibrary): Promise<void> {
  const { client, drafts } = library, request = ++library.listing;
  library.readReady = false;
  publishLibrary(library, { loading: !library.listed, refreshing: true, error: '' });
  try {
    const records = await client.workbookList();
    if (request !== library.listing) return;
    const files = records.map(record => {
      const key = draftKey(library, record.libraryId), draft = drafts.get(key);
      return draft ? draftRow(library, key, draft) : withOrigin(library, summaryRow(key, record), record.libraryId);
    });
    for (const [key, draft] of drafts) if (!files.some(file => file.id === key)) files.unshift(draftRow(library, key, draft));
    library.listed = true;
    library.readReady = true;
    publishLibrary(library, { files, loading: false, refreshing: false });
  } catch {
    if (request === library.listing) publishLibrary(library, { loading: false, refreshing: false, error: ERROR_CATALOG.DASHBOARD_READ_FAILED.text });
  }
}

export function listFiles(library: SpreadsheetLibrary): Promise<void> {
  if (library.pendingList !== undefined) return library.pendingList;
  const listing: Promise<void> = requestList(library).finally(() => { if (library.pendingList === listing) library.pendingList = undefined; });
  library.pendingList = listing;
  return listing;
}

function invalidateOpen(library: SpreadsheetLibrary) {
  library.opening++;
  library.panelOpen?.controller.abort();
  library.panelOpen = undefined;
}

export function releasePanel(library: SpreadsheetLibrary, owner: object) {
  if (library.panelOpen?.owner !== owner) return;
  invalidateOpen(library);
  publishLibrary(library, { opening: undefined });
}

function beginPanelOpen(library: SpreadsheetLibrary, owner: object) {
  const controller = new AbortController();
  library.panelOpen = { owner, controller };
  window.addEventListener('pagehide', event => {
    if (!event.persisted) releasePanel(library, owner);
  }, { signal: controller.signal });
  return controller;
}

async function readPanel(library: SpreadsheetLibrary, id: string, signal: AbortSignal) {
  await Promise.resolve();
  signal.throwIfAborted();
  return library.client.workbookOpen(id, signal);
}

export function openPanel(library: SpreadsheetLibrary, id: string, owner: object) {
  if (library.panelOpen?.owner === owner && library.snapshot.opening === id) return;
  return openFile(library, id, owner);
}

export async function openFile(library: SpreadsheetLibrary, id: string | null, owner?: object): Promise<void> {
  invalidateOpen(library);
  const request = library.opening;
  const key = id === null ? undefined : draftKey(library, id);
  if (id === null || key === undefined || library.drafts.has(key)) {
    publishLibrary(library, { opening: undefined, openError: '', openFailure: undefined });
    return;
  }
  const controller = owner && beginPanelOpen(library, owner);
  publishLibrary(library, { opening: id, openError: '', openFailure: undefined });
  try {
    const opened = controller ? await readPanel(library, id, controller.signal) : await library.client.workbookOpen(id);
    if (request !== library.opening) return;
    library.readReady = true;
    if (library.drafts.has(key)) return;
    moveDraft(library, key, { type: 'opened', opened });
    publishLibrary(library, { openError: '', opening: undefined });
  } catch (cause) {
    if (request === library.opening) publishLibrary(library, { openFailure: { id, cause }, openError: ERROR_CATALOG.DASHBOARD_READ_FAILED.text, opening: undefined });
  } finally {
    if (controller && request === library.opening) {
      library.panelOpen = undefined;
      controller.abort();
    }
  }
}

export async function readFileVersion({ client }: SpreadsheetLibrary, libraryId: string, version: number): Promise<SavedWorkbook> {
  const saved = await client.workbookOpen(libraryId);
  if (saved.version !== version) throw new Error('SPREADSHEET_CHANGED_SINCE_SAVED');
  return saved;
}

export async function rereadDiscard(library: SpreadsheetLibrary, offered: SavedWorkbook): Promise<{ state: 'verified'; opened: SavedWorkbook } | { state: 'uncertain' }> {
  try {
    const latest = await library.client.workbookOpen(offered.libraryId);
    if (latest.libraryId === offered.libraryId && latest.createdAt === offered.createdAt
      && latest.version === offered.version && latest.savedAt === offered.savedAt
      && spreadsheetSaveMatches(offered.workbook, { state: 'confirmed', version: latest.version, readback: latest.workbook })) return { state: 'verified', opened: latest };
  } catch { return { state: 'uncertain' }; }
  return { state: 'uncertain' };
}

export function markFileRegistered(library: SpreadsheetLibrary, id: string, version: number, status: OriginStatus): void {
  const key = draftKey(library, id), draft = library.drafts.get(key);
  if (!draft || draft.opened?.version !== version || draft.dirty) throw new Error('SPREADSHEET_REGISTRATION_UNCONFIRMED');
  library.origins.set(draft.opened.libraryId, { version, status });
  showDraft(library, key, draft);
}

export function closeFile(library: SpreadsheetLibrary, id: string): boolean {
  if (library.snapshot.opening === id) {
    invalidateOpen(library);
    publishLibrary(library, { opening: undefined });
  }
  const key = draftKey(library, id), draft = library.drafts.get(key);
  if (!draft) return true;
  if (isDraftRefusal(moveDraft(library, key, { type: 'closed' }))) return false;
  const { opened } = draft, { files } = library.snapshot;
  if (opened) {
    library.aliases.delete(opened.libraryId);
    const reopened = withOrigin(library, libraryRow(opened.libraryId, opened.workbook, opened.createdAt, opened.version), opened.libraryId);
    publishLibrary(library, { files: files.map(file => file.id === key ? reopened : file) });
  } else publishLibrary(library, { files: files.filter(file => file.id !== key) });
  return true;
}

export function discardFiles(library: SpreadsheetLibrary): void {
  library.listing++;
  invalidateOpen(library);
  library.pendingList = undefined;

  for (const key of library.drafts.keys()) closeFile(library, key);
  publishLibrary(library, { loading: false, refreshing: false, opening: undefined });
}
