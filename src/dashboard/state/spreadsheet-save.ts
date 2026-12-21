import { ERROR_CATALOG } from '../../models/failures/error-catalog.js';
import type { SavedWorkbook } from '../../models/dashboard/workbooks.js';
import type { EditableWorkbook } from '../../rules/spreadsheets/workbook-io.js';
import { DashboardClientError } from '../client/errors.js';
import { WorkbookSaveRequestError } from '../client/queries/workbook-library-queries.js';
import { spreadsheetSaveMatches, type SpreadsheetSaveResult } from '../surfaces/spreadsheets/spreadsheet-editor-model.js';
import { refreshCatalog } from './spreadsheet-catalog.js';
import { isDraftRefusal, type SpreadsheetDraft } from './spreadsheet-draft.js';
import { listFiles } from './spreadsheet-files.js';
import { draftKey, errorMessage, moveDraft, publishLibrary, refusedRequest, showDraft, stepDraft, unconfirmedMessage, type SpreadsheetLibrary } from './spreadsheet-library.js';

type SaveIntent = Extract<SpreadsheetDraft, { phase: 'saving' }>['intent'];
type SaveReceipt = Extract<SpreadsheetSaveResult, { state: 'confirmed' }>;
type WriteOutcome = { kind: 'written'; opened: SavedWorkbook } | { kind: 'failed'; error: unknown };

const changedIntent = 'The pending save changed before it could be verified.';
const changedAuthority = 'Save not confirmed. The dashboard authority changed.';

const saveReceipt = (opened: SavedWorkbook): SaveReceipt => ({ state: 'confirmed', version: opened.version, readback: opened.workbook });
const confirmsSave = (intent: SaveIntent, libraryId: string, opened: SavedWorkbook) =>
  opened.libraryId === libraryId && opened.version === intent.expectedVersion + 1
  && spreadsheetSaveMatches({ ...intent.draft, libraryId }, saveReceipt(opened));
const definitiveSaveRefusals = new Set([
  'OPERATOR_MUTATION_ORIGIN_REFUSED', 'OPERATOR_MUTATION_MEDIA_TYPE_REFUSED', 'WORKBOOK_NOT_FOUND',
  'WORKBOOK_INVALID', 'WORKBOOK_MAPPING_SAVE_REFUSED', 'WORKBOOK_VERSION_CONFLICT', 'WORKBOOK_METADATA_UNSUPPORTED', 'WORKBOOK_OPERATION_CONFLICT',
]);

async function writeDraft({ client }: SpreadsheetLibrary, intent: SaveIntent): Promise<WriteOutcome> {
  try {
    const opened = intent.libraryId ? await client.workbookSave(intent.libraryId, intent.expectedVersion, intent.draft) : await client.workbookCreate(intent.draft);
    return { kind: 'written', opened };
  } catch (error) { return { kind: 'failed', error }; }
}

function saveFailure(intent: SaveIntent, authority: object, error: unknown): SpreadsheetSaveResult | undefined {
  if (error instanceof WorkbookSaveRequestError) return { state: 'refused', reason: ERROR_CATALOG.WORKBOOK_INVALID.text };
  if (refusedRequest(error) && error.code && (!intent.libraryId || definitiveSaveRefusals.has(error.code))) {
    return { state: error.code === 'WORKBOOK_VERSION_CONFLICT' ? 'conflict' : 'refused', reason: errorMessage(error) };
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

async function readBackSave(library: SpreadsheetLibrary, key: string, intent: SaveIntent, { libraryId, authority }: { libraryId: string; authority: object }): Promise<SpreadsheetSaveResult> {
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
  const confirmed = stepDraft(library, key, { type: 'confirmed', opened, refreshes: library.catalogRead !== undefined || !library.snapshot.catalogLoading });
  library.aliases.set(libraryId, key);
  showDraft(library, key, confirmed);
  return confirmed.phase === 'edited' ? { state: 'uncertain', reason: 'The original save was confirmed. The current draft still has unsaved changes.' } : saveReceipt(opened);
}

export type ReconcileSaveResult = { state: 'confirmed' | 'reloaded'; version: number } | { state: 'uncertain'; reason: string };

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
  if (!canEdit() || authority !== library.readAuthority || library.drafts.get(key) !== draft) {
    return { state: 'uncertain', reason: 'Could not verify the current library version. Reload the saved columns again.' };
  }
  const { opened, safe } = read;
  if (!safe) return { state: 'uncertain', reason: 'The earlier column save is still unconfirmed. Reload the saved columns again to check it.' };
  const state = confirmsSave(draft.intent, libraryId, opened) ? 'confirmed' : 'reloaded';
  showDraft(library, key, stepDraft(library, key, { type: 'reconciled', opened }));
  if (library.catalogRead !== undefined || !library.snapshot.catalogLoading) await refreshCatalog(library);
  return { state, version: opened.version };
}

async function executeSave(library: SpreadsheetLibrary, key: string, intent: SaveIntent, recovering: boolean): Promise<SpreadsheetSaveResult> {
  const authority = library.readAuthority;
  const written = recovering ? undefined : await writeDraft(library, intent);
  if (!savingDraft(library, key, intent)) return { state: 'uncertain', reason: changedIntent };
  const error = written?.kind === 'failed' ? written.error : undefined;
  if (authority !== library.readAuthority && !(error instanceof WorkbookSaveRequestError)) {
    moveDraft(library, key, { type: 'unknown' });
    return { state: 'uncertain', reason: changedAuthority };
  }
  if (written?.kind === 'failed') {
    const refusal = saveFailure(intent, authority, error);
    if (refusal) {
      moveDraft(library, key, { type: 'rejected' });
      return refusal;
    }
  }
  const libraryId = written?.kind === 'written' ? written.opened.libraryId : intent.libraryId;
  if (!libraryId) {
    await listFiles(library);
    if (!savingDraft(library, key, intent)) return { state: 'uncertain', reason: changedIntent };
    moveDraft(library, key, { type: 'unknown' });
    return { state: 'uncertain', reason: authority === library.readAuthority ? unconfirmedMessage('Save not confirmed.', intent.error) : changedAuthority };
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
