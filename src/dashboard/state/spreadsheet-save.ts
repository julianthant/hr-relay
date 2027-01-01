import { ERROR_CATALOG } from '../../models/failures/error-catalog.js';
import type { SavedWorkbook } from '../../models/dashboard/workbooks.js';
import type { EditableWorkbook } from '../../rules/spreadsheets/workbook-io.js';
import { copyColumnMapping } from '../../rules/spreadsheets/column-mapping.js';
import { DashboardClientError } from '../client/errors.js';
import { WorkbookSaveRequestError } from '../client/queries/workbook-library-queries.js';
import { spreadsheetSaveMatches, type SpreadsheetSaveResult } from '../surfaces/spreadsheets/spreadsheet-editor-model.js';
import { refreshCatalog } from './spreadsheet-catalog.js';
import { hasLaterEdits, isDraftRefusal, type SpreadsheetDraft } from './spreadsheet-draft.js';
import type { LibraryChangeResult } from './spreadsheet-changes.js';
import { listFiles, rereadDiscard } from './spreadsheet-files.js';
import { advanceRevision, draftKey, errorMessage, moveDraft, publishLibrary, refusedRequest, showDraft, stepDraft, unconfirmedMessage, type SpreadsheetLibrary } from './spreadsheet-library.js';

type SaveIntent = Extract<SpreadsheetDraft, { phase: 'saving' }>['intent'];
type SaveReceipt = Extract<SpreadsheetSaveResult, { state: 'confirmed' }>;
type WriteOutcome = { kind: 'written'; opened: SavedWorkbook } | { kind: 'failed'; error: unknown };
const changedIntent = 'The pending save changed before it could be verified.';
const changedAuthority = 'Save not confirmed. The dashboard authority changed.';
const writtenLibraryId = (written: WriteOutcome | undefined) => written?.kind === 'written' ? written.opened.libraryId : undefined;
const saveReceipt = (opened: SavedWorkbook): SaveReceipt => ({ state: 'confirmed', version: opened.version, readback: opened.workbook });
const confirmsSave = (intent: SaveIntent, libraryId: string, opened: SavedWorkbook) =>
  opened.libraryId === libraryId && opened.version === intent.expectedVersion + 1
  && spreadsheetSaveMatches({ ...intent.draft, libraryId }, saveReceipt(opened));
const definitiveSaveRefusals = new Set([
  'OPERATOR_MUTATION_ORIGIN_REFUSED', 'OPERATOR_MUTATION_MEDIA_TYPE_REFUSED', 'WORKBOOK_NOT_FOUND',
  'WORKBOOK_INVALID', 'WORKBOOK_MAPPING_SAVE_REFUSED', 'WORKBOOK_VERSION_CONFLICT', 'WORKBOOK_METADATA_UNSUPPORTED', 'WORKBOOK_OPERATION_CONFLICT',
]);

async function writeDraft({ client }: SpreadsheetLibrary, intent: SaveIntent): Promise<WriteOutcome> {
  const { libraryId, expectedVersion, worksheetId, draft } = intent;
  try {
    if (!libraryId) return { kind: 'written', opened: await client.workbookCreate(draft) };
    const opened = worksheetId === undefined ? await client.workbookSave(libraryId, expectedVersion, draft)
      : await client.workbookCopyMapping(libraryId, expectedVersion, worksheetId);
    return { kind: 'written', opened };
  } catch (error) { return { kind: 'failed', error }; }
}

function saveFailure(library: SpreadsheetLibrary, { intent, opened }: Extract<SpreadsheetDraft, { phase: 'saving' }>, authority: object, error: unknown): Exclude<SpreadsheetSaveResult, SaveReceipt> | undefined {
  if (error instanceof WorkbookSaveRequestError) return { state: 'refused', reason: ERROR_CATALOG.WORKBOOK_INVALID.text };
  if (refusedRequest(error) && error.code && (!intent.libraryId || definitiveSaveRefusals.has(error.code))) {
    const conflict = error.code === 'WORKBOOK_VERSION_CONFLICT';
    if (conflict && opened) library.conflicts.add(opened);
    return { state: conflict ? 'conflict' : 'refused', reason: errorMessage(error), sent: true };
  }
  if (error instanceof DashboardClientError && error.kind === 'http' && error.status === 500 && error.code === 'WORKBOOK_STORAGE_FAILED') {
    intent.completedAuthority = authority;
  }
  intent.error = error;
  return undefined;
}

function savingDraft(library: SpreadsheetLibrary, key: string, intent: SaveIntent) {
  const current = library.drafts.get(key);
  return current?.phase === 'saving' && current.intent === intent ? current : undefined;
}
const canRefreshCatalog = (library: SpreadsheetLibrary) => library.catalogRead !== undefined || !library.snapshot.catalogLoading;

async function readBackSave(library: SpreadsheetLibrary, key: string, intent: SaveIntent, { libraryId, authority, recovered }: { libraryId: string; authority: object; recovered: boolean }): Promise<SpreadsheetSaveResult> {
  let opened: SavedWorkbook | undefined, error: unknown;
  try {
    if (authority === library.readAuthority) opened = await library.client.workbookOpen(libraryId);
  } catch (cause) { error = cause; }
  const current = savingDraft(library, key, intent);
  if (!current) return { state: 'uncertain', reason: changedIntent };
  if (authority !== library.readAuthority) {
    moveDraft(library, key, { type: 'unknown' });
    return { state: 'uncertain', reason: changedAuthority };
  }
  if (!opened) {
    intent.error = error;
    moveDraft(library, key, { type: 'unknown' });
    return { state: 'uncertain', reason: unconfirmedMessage('Save not confirmed.', error) };
  }
  if ((current.opened && opened.createdAt !== current.opened.createdAt) || !confirmsSave(intent, libraryId, opened)) {
    moveDraft(library, key, { type: 'readback-mismatch' });
    return { state: 'uncertain', reason: 'The library readback does not match the saved draft.' };
  }
  advanceRevision(library, intent.listing, current.opened, opened);
  const confirmed = stepDraft(library, key, { type: 'confirmed', opened, recovered, refreshes: canRefreshCatalog(library) });
  library.aliases.set(libraryId, key);
  showDraft(library, key, confirmed);
  return confirmed.phase === 'edited' ? { state: 'uncertain', reason: 'The original save was confirmed. The current draft still has unsaved changes.' } : saveReceipt(opened);
}
export type ReconcileSaveResult =
  | { state: 'confirmed' | 'reloaded' | 'draft-retained'; version: number }
  | { state: 'discard-available'; current: () => boolean; discard: (confirming: () => boolean) => Promise<boolean> }
  | { state: 'uncertain'; reason: string };

async function readSaveReload(library: SpreadsheetLibrary, previous: SavedWorkbook, intent: SaveIntent, authority: object) {
  const { libraryId } = previous;
  const opened = await library.client.workbookOpen(libraryId);
  const sameWorkbook = opened.libraryId === libraryId && opened.createdAt === previous.createdAt;
  if (!sameWorkbook || opened.version < intent.expectedVersion) return { opened, safe: false };
  if (opened.version > intent.expectedVersion) return { opened, safe: true };
  if (authority !== library.readAuthority || intent.completedAuthority !== authority) return { opened, safe: false };
  const proof = await library.client.workbookSaveState?.(libraryId);
  return { opened, safe: proof?.libraryId === libraryId && proof.createdAt === opened.createdAt
    && proof.version === opened.version && proof.hasQueuedOperation === false };
}

export async function reconcileSave(library: SpreadsheetLibrary, id: string, canEdit: () => boolean): Promise<ReconcileSaveResult> {
  const key = draftKey(library, id), draft = library.drafts.get(key), authority = library.readAuthority;
  if (draft?.phase !== 'unconfirmed' || !draft.opened || !canEdit()) {
    return { state: 'uncertain', reason: 'The pending save is unavailable for reconciliation.' };
  }
  const { libraryId } = draft.opened;
  let read: Awaited<ReturnType<typeof readSaveReload>>;
  try { read = await readSaveReload(library, draft.opened, draft.intent, authority); }
  catch (error) { return { state: 'uncertain', reason: unconfirmedMessage('Could not reload the saved columns.', error) }; }
  const current = () => canEdit() && authority === library.readAuthority && library.drafts.get(key) === draft;
  if (!current()) {
    return { state: 'uncertain', reason: 'Could not verify the current library version. Reload the saved columns again.' };
  }
  const { opened, safe } = read;
  if (!safe) return { state: 'uncertain', reason: 'The earlier column save is still unconfirmed. Reload the saved columns again to check it.' };
  const state = confirmsSave(draft.intent, libraryId, opened) ? 'confirmed' : 'reloaded';
  if (state === 'reloaded' && hasLaterEdits(draft)) {
    if (opened.version <= draft.intent.expectedVersion) return { state: 'uncertain', reason: 'The library version does not match the earlier save. Your later column changes are still pending.' };
    return { state: 'discard-available', current, discard: async confirming => {
      const valid = () => current() && confirming();
      if (!valid()) return false;
      const latest = await rereadDiscard(library, opened);
      if (latest.state !== 'verified' || !valid()) return false;
      showDraft(library, key, stepDraft(library, key, { type: 'reconciled', opened: latest.opened, discardLaterEdits: true }));
      if (canRefreshCatalog(library)) void refreshCatalog(library);
      return true;
    } };
  }
  if (state === 'confirmed') advanceRevision(library, draft.intent.listing, draft.opened, opened);
  const reconciled = stepDraft(library, key, { type: 'reconciled', opened });
  showDraft(library, key, reconciled);
  if (canRefreshCatalog(library)) await refreshCatalog(library);
  return { state: reconciled.dirty ? 'draft-retained' : state, version: opened.version };
}

async function executeSave(library: SpreadsheetLibrary, key: string, intent: SaveIntent, recovering: boolean): Promise<SpreadsheetSaveResult> {
  const { readAuthority: authority } = library;
  const written = recovering ? undefined : await writeDraft(library, intent);
  const current = savingDraft(library, key, intent), failed = written?.kind === 'failed';
  if (!current) return { state: 'uncertain', reason: changedIntent };
  if (authority !== library.readAuthority && !(failed && written.error instanceof WorkbookSaveRequestError)) {
    moveDraft(library, key, { type: 'unknown' });
    return { state: 'uncertain', reason: changedAuthority };
  }
  const refusal = failed ? saveFailure(library, current, authority, written.error) : undefined;
  if (refusal) {
    moveDraft(library, key, { type: 'rejected', reason: refusal.reason });
    return refusal;
  }
  const libraryId = intent.libraryId ?? writtenLibraryId(written);
  if (!libraryId) {
    await listFiles(library);
    if (!savingDraft(library, key, intent)) return { state: 'uncertain', reason: changedIntent };
    moveDraft(library, key, { type: 'unknown' });
    return { state: 'uncertain', reason: authority === library.readAuthority ? unconfirmedMessage('Save not confirmed.', intent.error) : changedAuthority };
  }
  intent.libraryId = libraryId;
  return readBackSave(library, key, intent, { libraryId, authority, recovered: recovering || failed });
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

export async function saveFile(library: SpreadsheetLibrary, id: string, document: EditableWorkbook, worksheetId?: string): Promise<SpreadsheetSaveResult> {
  const key = draftKey(library, id), draft = library.drafts.get(key);
  if (!draft) return { state: 'refused', reason: 'Open a workbook before saving.' };
  const started = Promise.withResolvers<SpreadsheetSaveResult>();
  const next = moveDraft(library, key, { type: 'save-started', document, worksheetId, saving: started.promise, listing: library.listing, readReady: library.readReady,
    libraryPending: library.libraryIntents.has(draft.opened?.libraryId ?? id) });
  if (isDraftRefusal(next)) return { state: 'refused', reason: next.refusal === 'library-pending' ? 'Check the pending library change before saving this spreadsheet.' : ERROR_CATALOG.DASHBOARD_READ_FAILED.text };
  if (next?.phase !== 'saving' && next?.phase !== 'settling') throw new Error('SPREADSHEET_DRAFT_UNAVAILABLE');
  if (next === draft || next.phase === 'settling') return next.saving;
  started.resolve(executeSave(library, key, next.intent, draft.phase === 'unconfirmed'));
  publishLibrary(library);
  return settleSave(library, key, next.saving);
}

export async function copyMapping(library: SpreadsheetLibrary, id: string, worksheetId: string): Promise<LibraryChangeResult> {
  const draft = library.drafts.get(draftKey(library, id));
  if (draft?.phase !== 'saved') return { state: 'refused', message: 'Wait for the column changes to save.' };
  if (!draft.document.sheets.some(sheet => sheet.id === worksheetId && sheet.columnBindings)) {
    return { state: 'refused', message: ERROR_CATALOG.WORKBOOK_INVALID.text };
  }
  const result = await saveFile(library, id, copyColumnMapping(draft.document, worksheetId), worksheetId);
  return result.state === 'confirmed' ? { state: 'confirmed' }
    : { state: result.state === 'uncertain' ? 'uncertain' : 'refused', message: result.reason, ...(result.sent && { sent: result.sent }) };
}
