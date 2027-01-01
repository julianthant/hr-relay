import { ERROR_CATALOG } from '../../models/failures/error-catalog.js';
import type { SavedWorkbook, WorkbookSummary } from '../../models/dashboard/workbooks.js';
import { NOT_MAPPED, spreadsheetEditorField, type RegisteredSpreadsheet } from '../surfaces/spreadsheets/spreadsheet-fields-model.js';
import { spreadsheetSaveMatches } from '../surfaces/spreadsheets/spreadsheet-editor-model.js';
import { isDraftRefusal } from './spreadsheet-draft.js';
import { draftKey, draftRow, libraryRow, moveDraft, publishLibrary, showDraft, withOrigin, type OriginStatus, type SpreadsheetLibrary } from './spreadsheet-library.js';

function summaryRow(id: string, summary: WorkbookSummary): RegisteredSpreadsheet {
  return { id, name: summary.name, typeId: 'local', addedAt: summary.createdAt, version: summary.version, rowCount: summary.rowCount, status: summary.version > 1 ? 'Updated' : undefined,
    sheets: summary.sheets.map(sheet => ({ name: sheet.name, headerRow: sheet.headerRow, columns: [...sheet.columns],
      mapping: sheet.columnBindings?.map((binding, column) => binding.fieldId
        ? spreadsheetEditorField(binding.fieldId, binding.sourceHeader || sheet.columns[column]).label
        : NOT_MAPPED) ?? [],
      bindings: sheet.columnBindings })) };
}

async function requestList(library: SpreadsheetLibrary, signal?: AbortSignal): Promise<void> {
  const { client, drafts } = library, request = ++library.listing;
  library.readReady = false;
  publishLibrary(library, { loading: !library.listed, refreshing: true, error: '' });
  try {
    const records = await (signal ? client.workbookList(signal) : client.workbookList());
    if (signal?.aborted || request !== library.listing) return;
    library.revisions = new Map(records.map(({ libraryId, createdAt, version, savedAt }) => [libraryId, { createdAt, version, savedAt }]));
    const files = records.map(record => {
      const key = draftKey(library, record.libraryId), draft = drafts.get(key);
      return draft ? draftRow(library, key, draft) : withOrigin(library, summaryRow(key, record), record.libraryId);
    });
    for (const [key, draft] of drafts) if (!files.some(file => file.id === key)) files.unshift(draftRow(library, key, draft));
    library.listSettled = request;
    library.listed = true;
    library.readReady = true;
    publishLibrary(library, { files, loading: false, refreshing: false });
  } catch {
    if (!signal?.aborted && request === library.listing) {
      library.listSettled = request;
      publishLibrary(library, { loading: false, refreshing: false, error: ERROR_CATALOG.DASHBOARD_READ_FAILED.text });
    }
  }
}

export function listFiles(library: SpreadsheetLibrary, view?: AbortController, fresh = false): Promise<void> {
  const held = library.pendingList;
  if (!fresh && held && !held.view?.signal.aborted && (view || !held.view)) return held.result;
  held?.view?.abort();
  const result = requestList(library, view?.signal).finally(() => {
    if (library.pendingList?.result === result) library.pendingList = undefined;
  });
  library.pendingList = { result, view };
  return result;
}

async function requestOpen(library: SpreadsheetLibrary, id: string | null, signal?: AbortSignal): Promise<void> {
  const request = ++library.opening;
  const key = id === null ? undefined : draftKey(library, id);
  if (id === null || key === undefined || library.drafts.has(key)) {
    publishLibrary(library, { opening: undefined, openError: '', openFailure: undefined });
    return;
  }
  publishLibrary(library, { opening: id, openError: '', openFailure: undefined });
  try {
    const opened = await (signal ? library.client.workbookOpen(id, signal) : library.client.workbookOpen(id));
    if (signal?.aborted || request !== library.opening) return;
    library.readReady = true;
    if (library.drafts.has(key)) return;
    moveDraft(library, key, { type: 'opened', opened });
    publishLibrary(library, { openError: '', opening: undefined });
  } catch (cause) {
    if (!signal?.aborted && request === library.opening) publishLibrary(library, { openFailure: { id, cause }, openError: ERROR_CATALOG.DASHBOARD_READ_FAILED.text, opening: undefined });
  }
}

type PendingOpen = NonNullable<SpreadsheetLibrary['pendingOpen']>;

async function waitForOpen(library: SpreadsheetLibrary, id: string | null, view: AbortController, held: PendingOpen): Promise<void> {
  const authority = library.readAuthority;
  const { outcome } = held;
  void held.result.then(() => outcome.resolve('finished'), outcome.reject);
  const reason = await outcome.promise;
  if (view.signal.aborted || library.readAuthority !== authority) return;
  if (id !== held.id || reason === 'replaced') await openFile(library, id, view);
}

function startOpen(library: SpreadsheetLibrary, id: string | null, view?: AbortController): Promise<void> {
  const interrupt = view ? new AbortController() : undefined;
  const signal = view && interrupt ? AbortSignal.any([view.signal, interrupt.signal]) : undefined;
  const result = requestOpen(library, id, signal).finally(() => {
    if (library.pendingOpen?.result === result) library.pendingOpen = undefined;
  });
  const held: PendingOpen = { result, view, id, interrupt, outcome: Promise.withResolvers<'finished' | 'replaced'>() };
  library.pendingOpen = held;
  return view ? waitForOpen(library, id, view, held) : result;
}

export function openFile(library: SpreadsheetLibrary, id: string | null, view?: AbortController): Promise<void> {
  const held = library.pendingOpen;
  if (view && held && !held.view && id !== null) return waitForOpen(library, id, view, held);
  if (held) {
    held.outcome.resolve('replaced');
    if (view) held.view?.abort();
    else held.interrupt?.abort();
  }
  return startOpen(library, id, view);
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
    library.opening++;
    library.pendingOpen?.view?.abort();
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
  library.opening++;
  library.pendingList?.view?.abort();
  library.pendingList = undefined;
  library.pendingOpen?.view?.abort();
  library.pendingOpen = undefined;

  for (const key of library.drafts.keys()) closeFile(library, key);
  publishLibrary(library, { loading: false, refreshing: false, opening: undefined });
}
