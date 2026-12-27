import { ERROR_CATALOG } from '../../models/failures/error-catalog.js';
import type { SavedWorkbook } from '../../models/dashboard/workbooks.js';
import { spreadsheetSaveMatches } from '../surfaces/spreadsheets/spreadsheet-editor-model.js';
import { beginRead, discardReads, libraryRead } from './spreadsheet-demand.js';
import { draftHoldsSave, isDraftRefusal } from './spreadsheet-draft.js';
import { draftKey, draftRow, libraryRow, moveDraft, publishLibrary, showDraft, summaryRow, withOrigin, type OriginStatus, type SpreadsheetLibrary } from './spreadsheet-library.js';

async function requestList(library: SpreadsheetLibrary, passive: boolean) {
  const group = beginRead(library, 'list', passive);
  const { client, drafts } = library, request = ++library.listing;
  library.readReady = false;
  publishLibrary(library, { loading: !library.listed, refreshing: true, error: '' });
  try {
    const revisions = Array.from(drafts.values(), draft => draft.opened);
    const records = await libraryRead(group, signal => client.workbookList(signal));
    if (request !== library.listing) return;
    const summaries = new Map(records.map(record => [record.libraryId, record]));
    for (const opened of revisions) {
      if (!opened) continue;
      const record = summaries.get(opened.libraryId);
      if (record?.createdAt === opened.createdAt && record.version === opened.version && record.savedAt === opened.savedAt) library.staleMappings.delete(opened);
      else library.staleMappings.add(opened);
    }
    const files = records.map(record => {
      const key = draftKey(library, record.libraryId), draft = drafts.get(key);
      return draft ? draftRow(library, key, draft) : withOrigin(library, summaryRow(key, record), record.libraryId);
    });
    for (const [key, draft] of drafts) if (!files.some(file => file.id === key)) files.unshift(draftRow(library, key, draft));
    library.listed = true;
    library.readReady = true;
    publishLibrary(library, { files, loading: false, refreshing: false });
    return records;
  } catch {
    if (request === library.listing) publishLibrary(library, { loading: false, refreshing: false, error: ERROR_CATALOG.DASHBOARD_READ_FAILED.text });
    return undefined;
  } finally {
    if (request === library.listing) library.passive.list = undefined;
  }
}

export function listFiles(library: SpreadsheetLibrary, mode: 'passive' | 'command' | 'refresh' = 'refresh') {
  if (library.pendingList && (mode === 'passive' || (mode === 'command' && !library.passive.list))) return library.pendingList;
  const listing: ReturnType<typeof requestList> = requestList(library, mode === 'passive').finally(() => { if (library.pendingList === listing) library.pendingList = undefined; });
  library.pendingList = listing;
  return listing;
}

export function prepareMapping(library: SpreadsheetLibrary, id: string) {
  const key = draftKey(library, id), panel = library.panelOpen, authority = library.readAuthority;
  const document = library.drafts.get(key)?.document;
  const current = () => library.readAuthority === authority && draftKey(library, id) === key && library.panelOpen === panel
    && (!panel || (panel.id === id && !panel.controller.signal.aborted && library.drafts.get(key)?.document === document));
  return async () => {
    const draft = library.drafts.get(key);
    if (!current() || !draft?.opened || library.libraryIntents.has(draft.opened.libraryId)) return;
    const { opened } = draft;
    if (draftHoldsSave(draft)) return () => current() && library.drafts.get(key) === draft;
    const pending = library.pendingList && listFiles(library, 'command');
    const revision = library.listing;
    if (pending && !await pending) return;
    return () => current() && library.listing === revision && library.readReady && library.drafts.get(key) === draft
      && !library.staleMappings.has(opened) && !library.libraryIntents.has(opened.libraryId);
  };
}

const cleared = { opening: undefined, openError: '', openFailure: undefined };

export function releasePanel(library: SpreadsheetLibrary, owner: object) {
  if (library.panelOpen?.owner !== owner) return;
  library.panelOpen.controller.abort();
  library.panelOpen = undefined;
  publishLibrary(library, { ...cleared, opening: library.ordinaryOpen?.id });
}

async function readPanel(library: SpreadsheetLibrary, id: string, signal: AbortSignal) {
  await Promise.resolve();
  signal.throwIfAborted();
  return library.client.workbookOpen(id, signal);
}

function acquirePanel(library: SpreadsheetLibrary, id: string, owner: object) {
  library.panelOpen?.controller.abort();
  const controller = new AbortController();
  const panel = { id, owner, controller };
  library.panelOpen = panel;
  window.addEventListener('pagehide', event => {
    if (!event.persisted) releasePanel(library, owner);
  }, { signal: controller.signal });
  return panel;
}

export async function openPanel(library: SpreadsheetLibrary, id: string, owner: object) {
  if (library.panelOpen?.owner === owner && library.panelOpen.id === id && library.snapshot.opening === id) return;
  const { controller } = acquirePanel(library, id, owner);
  const key = draftKey(library, id);
  if (library.ordinaryOpen && draftKey(library, library.ordinaryOpen.id) === key) library.ordinaryOpen = undefined;
  if (library.drafts.has(key)) return publishLibrary(library, cleared);
  publishLibrary(library, { ...cleared, opening: id });
  try {
    const opened = await readPanel(library, id, controller.signal);
    if (controller.signal.aborted) return;
    acceptOpen(library, key, opened);
    publishLibrary(library, cleared);
  } catch (cause) {
    if (!controller.signal.aborted) publishLibrary(library, openFailure(id, cause));
  }
}

function acceptOpen(library: SpreadsheetLibrary, key: string, opened: SavedWorkbook) {
  library.readReady = true;
  if (!library.drafts.has(key)) moveDraft(library, key, { type: 'opened', opened });
}

function openFailure(id: string, cause: unknown) {
  return { opening: undefined, openFailure: { id, cause }, openError: ERROR_CATALOG.DASHBOARD_READ_FAILED.text };
}

function finishOpen(library: SpreadsheetLibrary, request: { id: string }) {
  const selected = library.panelOpen === request;
  if (library.ordinaryOpen === request) library.ordinaryOpen = undefined;
  else if (!selected) return 'superseded';
  return selected || !library.panelOpen ? 'visible' : 'background';
}

export async function openFile(library: SpreadsheetLibrary, id: string | null): Promise<void> {
  library.ordinaryOpen = undefined;
  const key = id === null ? undefined : draftKey(library, id);
  if (id === null || key === undefined || library.drafts.has(key)) {
    if (!library.panelOpen) publishLibrary(library, cleared);
    return;
  }
  const panel = library.panelOpen;
  const selected = panel && draftKey(library, panel.id) === key;
  const request = selected ? acquirePanel(library, panel.id, panel.owner) : { id };
  library.ordinaryOpen = request;
  if (!panel || selected) publishLibrary(library, { ...cleared, opening: request.id });
  let opened: SavedWorkbook;
  try {
    opened = await library.client.workbookOpen(id);
  } catch (cause) {
    if (finishOpen(library, request) === 'visible') publishLibrary(library, openFailure(request.id, cause));
    return;
  }
  const target = finishOpen(library, request);
  if (target === 'superseded') return;
  acceptOpen(library, key, opened);
  publishLibrary(library, target === 'visible' ? cleared : {});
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

export function closeFile(library: SpreadsheetLibrary, id: string, mode: 'close' | 'refresh' = 'close'): boolean {
  const key = draftKey(library, id), draft = library.drafts.get(key);
  if (draft && isDraftRefusal(moveDraft(library, key, { type: 'closed' }))) return false;
  if (library.ordinaryOpen?.id === id) {
    library.ordinaryOpen = undefined;
    if (!library.panelOpen) publishLibrary(library, cleared);
  }
  if (mode === 'close' && library.panelOpen?.id === id) releasePanel(library, library.panelOpen.owner);
  if (!draft) return true;
  const { opened } = draft, { files } = library.snapshot;
  if (opened) {
    library.aliases.delete(opened.libraryId);
    const reopened = withOrigin(library, libraryRow(opened.libraryId, opened.workbook, opened.createdAt, opened.version), opened.libraryId);
    publishLibrary(library, { files: files.map(file => file.id === key ? reopened : file) });
  } else publishLibrary(library, { files: files.filter(file => file.id !== key) });
  return true;
}

export function discardFiles(library: SpreadsheetLibrary): void {
  discardReads(library);
  library.listing++;
  library.ordinaryOpen = undefined;
  if (library.panelOpen) releasePanel(library, library.panelOpen.owner);
  library.pendingList = undefined;

  for (const key of library.drafts.keys()) closeFile(library, key);
  publishLibrary(library, { loading: false, refreshing: false, opening: undefined });
}
