import { ERROR_CATALOG } from '../../models/failures/error-catalog.js';
import type { SavedWorkbook } from '../../models/dashboard/workbooks.js';
import type { EditableWorkbook } from '../../rules/spreadsheets/workbook-io.js';
import { spreadsheetSaveMatches, type SpreadsheetSaveResult } from '../surfaces/spreadsheets/spreadsheet-editor-model.js';
import { refreshCatalog } from './spreadsheet-catalog.js';
import { isDraftRefusal, type SpreadsheetDraft } from './spreadsheet-draft.js';
import { listFiles } from './spreadsheet-files.js';
import { draftKey, errorMessage, moveDraft, publishLibrary, refusedRequest, showDraft, stepDraft, unconfirmedMessage, type SpreadsheetLibrary } from './spreadsheet-library.js';

type SaveIntent = Extract<SpreadsheetDraft, { phase: 'saving' }>['intent'];
type SaveReceipt = Extract<SpreadsheetSaveResult, { state: 'confirmed' }>;

const saveReceipt = (opened: SavedWorkbook): SaveReceipt => ({ state: 'confirmed', version: opened.version, readback: opened.workbook });
const confirmsSave = (intent: SaveIntent, libraryId: string, opened: SavedWorkbook) =>
  opened.libraryId === libraryId && opened.version === intent.expectedVersion + 1
  && spreadsheetSaveMatches({ ...intent.draft, libraryId }, saveReceipt(opened));

async function writeDraft({ client }: SpreadsheetLibrary, intent: SaveIntent): Promise<SavedWorkbook | SpreadsheetSaveResult | undefined> {
  try { return intent.libraryId ? await client.workbookSave(intent.libraryId, intent.expectedVersion, intent.draft) : await client.workbookCreate(intent.draft); }
  catch (error) {
    if (refusedRequest(error) && error.code) return { state: error.code === 'WORKBOOK_VERSION_CONFLICT' ? 'conflict' : 'refused', reason: errorMessage(error) };
    intent.error = error;
    return;
  }
}

async function readBackSave(library: SpreadsheetLibrary, key: string, intent: SaveIntent, { libraryId, authority }: { libraryId: string; authority: object }): Promise<SpreadsheetSaveResult> {
  let opened: SavedWorkbook | undefined, error: unknown;
  try {
    if (authority === library.readAuthority) opened = await library.client.workbookOpen(libraryId);
  } catch (cause) { error = cause; }
  const current = library.drafts.get(key);
  if (current?.phase !== 'saving' || current.intent !== intent) {
    return { state: 'uncertain', reason: 'The pending save changed before it could be verified.' };
  }
  if (authority !== library.readAuthority) {
    moveDraft(library, key, { type: 'unknown' });
    return { state: 'uncertain', reason: 'Save not confirmed. The dashboard authority changed.' };
  }
  if (!opened) {
    intent.error = error;
    moveDraft(library, key, { type: 'unknown' });
    return { state: 'uncertain', reason: unconfirmedMessage('Save not confirmed.', error) };
  }
  if (!confirmsSave(intent, libraryId, opened)) {
    moveDraft(library, key, { type: 'readback-mismatch' });
    return { state: 'uncertain', reason: 'The library readback does not match the saved draft.' };
  }
  const confirmed = stepDraft(library, key, { type: 'confirmed', opened, refreshes: library.catalogRead !== undefined || !library.snapshot.catalogLoading });
  library.aliases.set(libraryId, key);
  showDraft(library, key, confirmed);
  return confirmed.phase === 'edited' ? { state: 'uncertain', reason: 'The original save was confirmed. The current draft still has unsaved changes.' } : saveReceipt(opened);
}

export type ReconcileSaveResult = { state: 'confirmed' | 'reloaded'; version: number } | { state: 'uncertain'; reason: string };

export async function reconcileSave(library: SpreadsheetLibrary, id: string, canEdit: () => boolean): Promise<ReconcileSaveResult> {
  const key = draftKey(library, id), draft = library.drafts.get(key), authority = library.readAuthority;
  if (draft?.phase !== 'unconfirmed' || !draft.opened || !canEdit()) {
    return { state: 'uncertain', reason: 'The pending save is unavailable for reconciliation.' };
  }
  const { libraryId } = draft.opened;
  let opened: SavedWorkbook;
  try { opened = await library.client.workbookOpen(libraryId); }
  catch (error) { return { state: 'uncertain', reason: unconfirmedMessage('Could not reload the saved columns.', error) }; }
  if (!canEdit() || authority !== library.readAuthority || library.drafts.get(key) !== draft
    || opened.libraryId !== libraryId || opened.version < draft.opened.version) {
    return { state: 'uncertain', reason: 'Could not verify the current library version. Reload the saved columns again.' };
  }
  const state = confirmsSave(draft.intent, libraryId, opened) ? 'confirmed' : 'reloaded';
  showDraft(library, key, stepDraft(library, key, { type: 'reconciled', opened }));
  if (library.catalogRead !== undefined || !library.snapshot.catalogLoading) await refreshCatalog(library);
  return { state, version: opened.version };
}

async function executeSave(library: SpreadsheetLibrary, key: string, intent: SaveIntent, recovering: boolean): Promise<SpreadsheetSaveResult> {
  const authority = library.readAuthority;
  const written = recovering ? undefined : await writeDraft(library, intent);
  if (written !== undefined && 'state' in written) {
    moveDraft(library, key, { type: 'rejected' });
    return written;
  }
  const libraryId = written?.libraryId ?? intent.libraryId;
  if (!libraryId) {
    await listFiles(library);
    moveDraft(library, key, { type: 'unknown' });
    return { state: 'uncertain', reason: unconfirmedMessage('Save not confirmed.', intent.error) };
  }
  intent.libraryId = libraryId;
  return readBackSave(library, key, intent, { libraryId, authority });
}

async function settleSave(library: SpreadsheetLibrary, key: string, saving: Promise<SpreadsheetSaveResult>): Promise<SpreadsheetSaveResult> {
  const settling = () => {
    const current = library.drafts.get(key);
    return current?.phase === 'settling' && current.saving === saving;
  };

  try {
    const result = await saving;
    if (settling()) await refreshCatalog(library);
    return result;
  } finally {
    if (settling()) moveDraft(library, key, { type: 'released' });
    publishLibrary(library);
  }
}

export async function saveFile(library: SpreadsheetLibrary, id: string, document: EditableWorkbook): Promise<SpreadsheetSaveResult> {
  const key = draftKey(library, id), draft = library.drafts.get(key);
  if (!draft) return { state: 'refused', reason: 'Open a workbook before saving.' };
  const started = Promise.withResolvers<SpreadsheetSaveResult>();
  const next = moveDraft(library, key, { type: 'save-started', document, saving: started.promise, readReady: library.readReady,
    libraryPending: library.libraryIntents.has(draft.opened?.libraryId ?? id) });
  if (isDraftRefusal(next)) return { state: 'refused', reason: next.refusal === 'library-pending' ? 'Check the pending library change before saving this spreadsheet.' : ERROR_CATALOG.DASHBOARD_READ_FAILED.text };
  if (next?.phase !== 'saving' && next?.phase !== 'settling') throw new Error('SPREADSHEET_DRAFT_UNAVAILABLE');
  if (next === draft || next.phase === 'settling') return next.saving;
  started.resolve(executeSave(library, key, next.intent, draft.phase === 'unconfirmed'));
  publishLibrary(library);
  return settleSave(library, key, next.saving);
}
