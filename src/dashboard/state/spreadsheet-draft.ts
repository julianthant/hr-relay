import type { SavedWorkbook } from '../../models/dashboard/workbooks.js';
import type { EditableWorkbook } from '../../rules/spreadsheets/workbook-io.js';
import { spreadsheetSaveMatches, type SpreadsheetSaveResult } from '../surfaces/spreadsheets/spreadsheet-editor-model.js';

type SaveIntent = { draft: EditableWorkbook; expectedVersion: number; readonly listing: number; libraryId?: string; worksheetId?: string; error?: unknown; completedAuthority?: object };
type Saving = Promise<SpreadsheetSaveResult>;
export type SpreadsheetDraft =
  | { readonly phase: 'saved'; readonly document: EditableWorkbook; readonly opened: SavedWorkbook; readonly dirty: false; readonly intent?: undefined; readonly saving?: undefined }
  | {
      readonly phase: 'edited';
      readonly document: EditableWorkbook;
      readonly opened?: SavedWorkbook;
      readonly dirty: true;
      readonly refused?: true;
      readonly heldReason?: string;
      readonly intent?: undefined;
      readonly saving?: undefined;
    }
  | { readonly phase: 'saving'; readonly document: EditableWorkbook; readonly opened?: SavedWorkbook; readonly dirty: boolean; readonly intent: SaveIntent; readonly saving: Saving }
  | { readonly phase: 'unconfirmed'; readonly document: EditableWorkbook; readonly opened?: SavedWorkbook; readonly dirty: boolean; readonly intent: SaveIntent; readonly saving?: undefined }
  | { readonly phase: 'settling'; readonly document: EditableWorkbook; readonly opened: SavedWorkbook; readonly dirty: boolean; readonly intent?: undefined; readonly saving: Saving };

export type DraftEvent =
  | { readonly type: 'opened'; readonly opened: SavedWorkbook }
  | { readonly type: 'created'; readonly document: EditableWorkbook }
  | { readonly type: 'changed'; readonly document: EditableWorkbook; readonly dirty: boolean }
  | {
      readonly type: 'save-started';
      readonly document: EditableWorkbook;
      readonly worksheetId?: string;
      readonly saving: Saving;
      readonly listing: number;
      readonly readReady: boolean;
      readonly libraryPending: boolean;
    }
  | { readonly type: 'rejected'; readonly reason?: string }
  | { readonly type: 'unknown' | 'readback-mismatch' | 'released' | 'closed' | 'library-settled' }
  | { readonly type: 'reconciled'; readonly opened: SavedWorkbook; readonly discardLaterEdits?: true }
  | { readonly type: 'confirmed'; readonly opened: SavedWorkbook; readonly refreshes: boolean; readonly recovered?: boolean };
export type DraftRefusal = { readonly refusal: 'read-not-ready' | 'library-pending' | 'save-held' | 'out-of-phase' };

const refuse = (refusal: DraftRefusal['refusal']): DraftRefusal => ({ refusal });
export const isDraftRefusal = (next: SpreadsheetDraft | undefined | DraftRefusal): next is DraftRefusal => next !== undefined && 'refusal' in next;
export const draftHasUnsavedWork = (draft: SpreadsheetDraft) => draft.dirty || draft.intent !== undefined;
export const draftHoldsSave = (draft: SpreadsheetDraft) => draft.intent !== undefined || draft.saving !== undefined;

const matchesOpened = (document: EditableWorkbook, opened: SavedWorkbook) => spreadsheetSaveMatches(document, { state: 'confirmed', version: opened.version, readback: opened.workbook });
export function hasLaterEdits({ document, intent, opened }: Extract<SpreadsheetDraft, { phase: 'saving' | 'unconfirmed' }>): boolean {
  const baseline = intent.worksheetId === undefined ? intent.draft : opened?.workbook;
  return baseline !== undefined && !spreadsheetSaveMatches(document, { state: 'confirmed', version: intent.expectedVersion + 1, readback: baseline });
}

const settled = (document: EditableWorkbook, opened: SavedWorkbook | undefined, dirty: boolean): SpreadsheetDraft =>
  !dirty && opened ? { phase: 'saved', document, opened, dirty: false } : { phase: 'edited', document, opened, dirty: true };

function rejectSave({ document, opened, dirty }: SpreadsheetDraft, heldReason?: string): SpreadsheetDraft {
  const next = settled(document, opened, dirty);
  return next.phase === 'edited' ? { ...next, refused: true, heldReason } : next;
}

type SettlementEvent = Exclude<DraftEvent, { readonly type: 'opened' | 'created' | 'changed' | 'save-started' | 'reconciled' }>;

function startDraft(event: DraftEvent): SpreadsheetDraft | DraftRefusal {
  if (event.type === 'opened') return { phase: 'saved', document: event.opened.workbook, opened: event.opened, dirty: false };
  if (event.type === 'created') return { phase: 'edited', document: event.document, dirty: true };
  return refuse('out-of-phase');
}

function changeDraft(draft: SpreadsheetDraft, event: Extract<DraftEvent, { type: 'changed' }>): SpreadsheetDraft {
  const { document } = event;
  if (draft.phase === 'saving' || draft.phase === 'unconfirmed') return { ...draft, document, dirty: true };
  const dirty = event.dirty || !draft.opened || !matchesOpened(document, draft.opened);
  return draft.phase === 'settling' ? { ...draft, document, dirty } : settled(document, draft.opened, dirty);
}

function startSave(draft: SpreadsheetDraft, event: Extract<DraftEvent, { type: 'save-started' }>): SpreadsheetDraft | DraftRefusal {
  if (event.libraryPending) return refuse('library-pending');
  if (draft.phase === 'saving' || draft.phase === 'settling') return draft;
  if (draft.phase === 'unconfirmed') return { ...draft, phase: 'saving', saving: event.saving };
  if (!event.readReady) return refuse('read-not-ready');
  return { phase: 'saving', document: draft.document, opened: draft.opened, dirty: draft.dirty, saving: event.saving,
    intent: { draft: structuredClone(event.document), listing: event.listing, libraryId: draft.opened?.libraryId, expectedVersion: draft.opened?.version ?? 0, worksheetId: event.worksheetId } };
}

function confirmSave(draft: Extract<SpreadsheetDraft, { phase: 'saving' }>, { opened, refreshes, recovered }: Extract<DraftEvent, { type: 'confirmed' }>): SpreadsheetDraft {
  const current = draft.intent.worksheetId !== undefined && !hasLaterEdits(draft) ? opened.workbook : draft.document;
  const document = current.libraryId === undefined ? { ...current, libraryId: opened.libraryId } : current;
  if (!matchesOpened(document, opened)) {
    const heldReason = recovered ? 'Later column changes are still unsaved' : undefined;
    return { phase: 'edited', document, opened, dirty: true, heldReason };
  }
  return refreshes ? { phase: 'settling', document, opened, dirty: false, saving: draft.saving } : { phase: 'saved', document, opened, dirty: false };
}

function settleDraft(draft: SpreadsheetDraft, event: SettlementEvent): SpreadsheetDraft | DraftRefusal {
  if (event.type === 'released') return draft.phase === 'settling' ? settled(draft.document, draft.opened, draft.dirty) : refuse('out-of-phase');
  if (draft.phase !== 'saving') return refuse('out-of-phase');
  if (event.type === 'confirmed') return confirmSave(draft, event);
  return event.type === 'rejected' ? rejectSave(draft, event.reason)
    : { phase: 'unconfirmed', document: draft.document, opened: draft.opened, dirty: draft.dirty, intent: draft.intent };
}

export function draftTransition(draft: SpreadsheetDraft | undefined, event: DraftEvent): SpreadsheetDraft | undefined | DraftRefusal {
  if (draft === undefined) return startDraft(event);
  switch (event.type) {
    case 'opened': return draft;
    case 'created': return refuse('out-of-phase');
    case 'changed': return changeDraft(draft, event);
    case 'save-started': return startSave(draft, event);
    case 'closed': return draftHoldsSave(draft) ? refuse('save-held') : undefined;
    case 'reconciled': {
      if (draft.phase !== 'unconfirmed') return refuse('out-of-phase');
      const retain = !event.discardLaterEdits && hasLaterEdits(draft) && !matchesOpened(draft.document, event.opened);
      return settled(retain ? draft.document : event.opened.workbook, event.opened, retain);
    }
    case 'library-settled': return draft.phase === 'saved' ? undefined : draft;
    default: return settleDraft(draft, event);
  }
}
