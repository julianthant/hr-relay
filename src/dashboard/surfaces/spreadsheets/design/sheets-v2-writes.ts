import type { createSpreadsheetWiringAdapter, LibraryChangeResult } from '../../../state/spreadsheet-wiring-adapter.js';
import { draftHasUnsavedWork } from '../../../state/spreadsheet-draft.js';
import type { SpreadsheetSaveResult } from '../spreadsheet-editor-model.js';
import type { EditableWorkbook } from '../../../../rules/spreadsheets/workbook-io.js';
import { withMapping } from './sheets-v2-model.js';
import { spreadsheetRowsWithoutEid } from '../spreadsheet-column-import-model.js';

type Adapter = ReturnType<typeof createSpreadsheetWiringAdapter>;
type Held = { importId: string; document: EditableWorkbook; tags: readonly string[]; running?: Promise<ImportOutcome> };
type Writes = { held?: Held; queue: Promise<unknown>; edits: number };
const sessions = new WeakMap<Adapter, Writes>();
const writesOf = (adapter: Adapter): Writes => { let writes = sessions.get(adapter); if (!writes) { writes = { queue: Promise.resolve(), edits: 0 }; sessions.set(adapter, writes); } return writes; };

export type ImportOutcome = { state: 'added'; name: string; rowsWithoutEid: number } | { state: 'pending' | 'failed'; reason: string };

/** Retry the exact import request after a lost response, including after page navigation. */
export function importWorkbook(adapter: Adapter, importId: string, document: EditableWorkbook, tags: readonly string[]): Promise<ImportOutcome> {
  const writes = writesOf(adapter);
  if (writes.held && writes.held.importId !== importId) {
    if (writes.held.running) return Promise.resolve({ state: 'pending', reason: 'Another spreadsheet is still being added.' });
    dropImport(adapter);
  }
  const held = writes.held ??= { importId, document, tags };
  if (held.running) return held.running;
  const running = (async (): Promise<ImportOutcome> => {
    const result = await adapter.importLocal(held.importId, held.document, held.tags);
    if (result.state === 'uncertain') return { state: 'pending', reason: result.message };
    writes.held = undefined;
    if (result.state === 'confirmed') return { state: 'added', name: held.document.name, rowsWithoutEid: spreadsheetRowsWithoutEid(held.document) };
    return { state: 'failed', reason: result.message };
  })().finally(() => { held.running = undefined; });
  held.running = running;
  return running;
}
/** Forgets an unconfirmed import that is not saving; if it did land, the refreshed library shows it. */
export function dropImport(adapter: Adapter): void {
  const writes = sessions.get(adapter), held = writes?.held;
  if (!writes || !held || held.running) return;
  writes.held = undefined; void adapter.refreshCatalog();
}
export const pendingImportName = (adapter: Adapter): string | undefined => sessions.get(adapter)?.held?.document.name;

/** Mapping edits apply to the draft at once; saves run one at a time and each sends the newest draft until it is confirmed. */
export function editMapping(adapter: Adapter, id: string, worksheet: string, patch: Record<string, string | null>): Promise<{ result?: SpreadsheetSaveResult; latest: boolean }> {
  const writes = writesOf(adapter), current = adapter.draft(id)?.document;
  if (!current) return Promise.resolve({ latest: true });
  adapter.change(id, { ...current, sheets: current.sheets.map(item => item.id === worksheet ? withMapping(item, patch) : item) }, true);
  const mine = ++writes.edits;
  const turn = writes.queue.then(async () => {
    let result: SpreadsheetSaveResult | undefined;
    for (let attempt = 0; attempt < 5; attempt++) {
      const latest = adapter.draft(id);
      if (!latest || !draftHasUnsavedWork(latest)) break; // an earlier turn already saved this edit
      result = await adapter.save(id, latest.document);
      const after = adapter.draft(id);
      // Recovering an earlier save leaves newer edits unsent: send them next.
      if (result.state !== 'uncertain' || after?.phase !== 'edited') break;
    }
    return { result, latest: mine === writes.edits };
  });
  writes.queue = turn;
  return turn;
}

/** True once every edit is saved and the draft was closed; a draft with unsaved edits stays open. */
export async function closeDraft(adapter: Adapter, id: string, discard: boolean, current = () => true): Promise<boolean> {
  await writesOf(adapter).queue;
  if (!current()) return false;
  const draft = adapter.draft(id);
  if (draft && !discard && draftHasUnsavedWork(draft)) return false;
  adapter.close(id);
  return true;
}

/** "Use for all" runs after the mapping saves queued before it, so the library copies the columns as saved. */
export function copyMapping(adapter: Adapter, id: string, worksheet: string): Promise<LibraryChangeResult> {
  const writes = writesOf(adapter), turn = writes.queue.then(() => adapter.copyMapping(id, worksheet));
  writes.queue = turn;
  return turn;
}
