import type { DashboardClientError } from '../client/errors.js';
import type { SavedWorkbook, WorkbookType } from '../../models/dashboard/workbooks.js';
import type { WorkbookLibraryAction, WorkbookLibraryActionResult, WorkbookLibraryEntry } from '../../models/dashboard/workbook-library.js';
import { canonicalJsonStringify } from '../../rules/validation/canonical-json.js';
import { refreshCatalog } from './spreadsheet-catalog.js';
import { draftHasUnsavedWork, draftHoldsSave, draftTransition } from './spreadsheet-draft.js';
import { closeFile, listFiles, openFile } from './spreadsheet-files.js';
import { draftKey, errorMessage, moveDraft, publishLibrary, refusedRequest, showDraft, stepDraft, unconfirmedMessage, type SpreadsheetLibrary } from './spreadsheet-library.js';

export type LibraryChangeResult = Readonly<{ state: 'confirmed' }> | Readonly<{ state: 'refused' | 'uncertain' | 'recorded'; message: string }>;

const DATA_CHANGES: ReadonlySet<WorkbookLibraryAction['change']['kind']> = new Set(['link', 'unlink', 'sync', 'remove', 'rename', 'metadata']);
const same = (left: unknown, right: unknown) => canonicalJsonStringify(left) === canonicalJsonStringify(right);
const showPendingTypes = (library: SpreadsheetLibrary) => publishLibrary(library, { pendingTypes: [...library.typeIntents.values()] });
const showPendingLibraries = (library: SpreadsheetLibrary) => publishLibrary(library, { pendingLibraries: [...library.libraryIntents.keys()] });

async function putType(library: SpreadsheetLibrary, type: WorkbookType): Promise<LibraryChangeResult | undefined> {
  library.typeIntents.set(type.id, structuredClone(type));
  showPendingTypes(library);
  try { await library.client.workbookPutType(type); }
  catch (error) {
    if (refusedRequest(error) && error.code) {
      library.typeIntents.delete(type.id);
      showPendingTypes(library);
      return { state: 'refused', message: errorMessage(error) };
    }
  }
  return undefined;
}

export async function saveType(library: SpreadsheetLibrary, type: WorkbookType): Promise<LibraryChangeResult> {
  const retained = library.typeIntents.get(type.id), authority = library.readAuthority;
  if (retained && !same(retained, type)) return { state: 'refused', message: 'Check the pending type change before editing it again.' };
  const refused = retained ? undefined : await putType(library, type);
  if (refused !== undefined) return refused;
  try {
    const refreshed = authority === library.readAuthority ? await refreshCatalog(library) : undefined;
    if (!refreshed?.types?.some(current => same(current, type)) || authority !== library.readAuthority) return { state: 'uncertain', message: 'Type change not confirmed.' };
    library.typeIntents.delete(type.id);
    showPendingTypes(library);
    return { state: 'confirmed' };
  } catch (error) { return { state: 'uncertain', message: unconfirmedMessage('The type change is unconfirmed.', error) }; }
}

function changeShows({ change }: WorkbookLibraryAction, { result }: WorkbookLibraryActionResult, current: WorkbookLibraryEntry | undefined): boolean {
  if (result.removed) return current === undefined;
  return current !== undefined && same(current.state, result)
    && (change.kind !== 'rename' || current.name === change.name)
    && (change.kind !== 'metadata' || same(current.metadata, change.metadata));
}

async function reopenSettledDraft(library: SpreadsheetLibrary, libraryId: string, removed: boolean | undefined): Promise<void> {
  const draft = library.drafts.get(draftKey(library, libraryId));
  if (draft === undefined || draftTransition(draft, { type: 'library-settled' }) !== undefined) return;
  closeFile(library, libraryId);
  if (!removed) await openFile(library, libraryId);
}

interface RetainedChange {
  readonly libraryId: string;
  readonly action: WorkbookLibraryAction;
  readonly authority: object;
}

async function retainedRecord({ client }: SpreadsheetLibrary, { libraryId, action }: RetainedChange): Promise<WorkbookLibraryActionResult | LibraryChangeResult> {
  const status = await client.workbookLibraryActionStatus(libraryId, action.operationId);
  if (status.state === 'absent') return { state: 'uncertain', message: 'Library change not confirmed.' };
  return status.state === 'retired' ? { state: 'refused', message: status.message } : status.record;
}

async function confirmRecord(library: SpreadsheetLibrary, { libraryId, action, authority }: RetainedChange, record: WorkbookLibraryActionResult): Promise<LibraryChangeResult> {
  if (record.libraryId !== libraryId || !same(record.action, action)) return { state: 'uncertain', message: 'The library result does not match the retained change.' };
  const refreshed = authority === library.readAuthority ? await refreshCatalog(library) : undefined;
  if (refreshed === undefined || authority !== library.readAuthority) return { state: 'uncertain', message: 'Library changed. Reload it to see the result.' };
  if (refreshed.state === 'failed') throw refreshed.error;
  const shown = changeShows(action, record, refreshed.catalog.find(entry => entry.libraryId === libraryId));
  library.libraryIntents.delete(libraryId);
  showPendingLibraries(library);
  await reopenSettledDraft(library, libraryId, record.result.removed);
  await listFiles(library);
  return shown ? { state: 'confirmed' } : { state: 'recorded', message: 'The change was recorded. The library has changed again; review its current version.' };
}

export async function settleLibrary(library: SpreadsheetLibrary, libraryId: string, known?: WorkbookLibraryActionResult): Promise<LibraryChangeResult> {
  const action = library.libraryIntents.get(libraryId);
  if (action === undefined) return { state: 'refused', message: 'There is no retained library change to check.' };
  const change = { libraryId, action, authority: library.readAuthority };
  try {
    const record = known ?? await retainedRecord(library, change);
    return 'state' in record ? record : await confirmRecord(library, change, record);
  } catch (error) { return { state: 'uncertain', message: unconfirmedMessage('The library change is unconfirmed.', error) }; }
}

function changeRefusal(library: SpreadsheetLibrary, entry: WorkbookLibraryEntry, change: WorkbookLibraryAction['change']): string | undefined {
  const { snapshot, drafts } = library, current = snapshot.catalog.find(candidate => candidate.libraryId === entry.libraryId);
  if (snapshot.catalogLoading || snapshot.catalogRefreshing || snapshot.catalogError || current?.state.revision !== entry.state.revision || current.version !== entry.version) return 'The library changed. Refresh it and review the action again.';
  const draft = drafts.get(draftKey(library, entry.libraryId));
  return DATA_CHANGES.has(change.kind) && draft && (draftHasUnsavedWork(draft) || draftHoldsSave(draft)) ? 'Save or close the open draft before changing this spreadsheet.' : undefined;
}

async function settleRefusedChange(library: SpreadsheetLibrary, libraryId: string, operationId: string, refusal: DashboardClientError): Promise<LibraryChangeResult> {
  try {
    const status = await library.client.workbookLibraryActionStatus(libraryId, operationId);
    if (status.state === 'recorded') return settleLibrary(library, libraryId, status.record);
    if (status.state === 'retired') return { state: 'refused', message: status.message };
    library.libraryIntents.delete(libraryId);
    showPendingLibraries(library);
    await refreshCatalog(library);
    return { state: 'refused', message: errorMessage(refusal) };
  } catch { return { state: 'uncertain', message: 'Library change not confirmed.' }; }
}

export async function changeLibrary(library: SpreadsheetLibrary, entry: WorkbookLibraryEntry, change: WorkbookLibraryAction['change']): Promise<LibraryChangeResult> {
  const { libraryId } = entry;
  if (library.libraryIntents.has(libraryId)) return { state: 'uncertain', message: 'Check the pending library change before changing this file again.' };
  const refusal = changeRefusal(library, entry, change);
  if (refusal !== undefined) return { state: 'refused', message: refusal };
  const action: WorkbookLibraryAction = { operationId: crypto.randomUUID(), expectedRevision: entry.state.revision, expectedVersion: entry.version, change };
  library.libraryIntents.set(libraryId, action);
  showPendingLibraries(library);
  try { return await settleLibrary(library, libraryId, await library.client.workbookLibraryAction(libraryId, action)); }
  catch (error) {
    return refusedRequest(error) && error.code ? settleRefusedChange(library, libraryId, action.operationId, error) : settleLibrary(library, libraryId);
  }
}

export async function addLibrary(library: SpreadsheetLibrary, write: () => Promise<unknown>): Promise<LibraryChangeResult> {
  try { await write(); }
  catch (error) {
    if (refusedRequest(error) && error.code) return { state: 'refused', message: errorMessage(error) };
    return { state: 'uncertain', message: unconfirmedMessage('The spreadsheet may not have been added. Check the list before trying again.', error) };
  }
  await refreshCatalog(library);
  await listFiles(library);
  return { state: 'confirmed' };
}

export async function copyMapping(library: SpreadsheetLibrary, id: string, worksheetId: string): Promise<LibraryChangeResult> {
  const key = draftKey(library, id), draft = library.drafts.get(key);
  if (draft?.phase !== 'saved') return { state: 'refused', message: 'Wait for the column changes to save.' };
  let saved: SavedWorkbook;
  try { saved = await library.client.workbookCopyMapping(draft.opened.libraryId, draft.opened.version, worksheetId); }
  catch (error) { return { state: refusedRequest(error) ? 'refused' : 'uncertain', message: errorMessage(error) }; }
  if (library.drafts.get(key) !== draft) return { state: 'uncertain', message: 'The columns changed while they were copied. Open the spreadsheet again.' };
  moveDraft(library, key, { type: 'closed' });
  showDraft(library, key, stepDraft(library, key, { type: 'opened', opened: saved }));
  await refreshCatalog(library);
  return { state: 'confirmed' };
}
