import { encodeEditableWorkbook } from '../../../models/dashboard/workbooks.js';
import { canonicalJsonStringify } from '../../../rules/validation/canonical-json.js';
import type { createSpreadsheetWiringAdapter } from '../../state/spreadsheet-wiring-adapter.js';
import { draftHasUnsavedWork } from '../../state/spreadsheet-draft.js';
import { exportSheetInWorker, exportSpreadsheetInWorker } from './spreadsheet-import-client.js';
import { spreadsheetSaveMatches, type SpreadsheetSaveResult } from './spreadsheet-editor-model.js';
import type { EditableWorkbook } from '../../../rules/spreadsheets/workbook-io.js';

export type SpreadsheetFileReference = Readonly<{ libraryId: string; version: number; name: string; status: 'Attached' | 'Generated' | 'Updated' }>;
export type SpreadsheetRegistrationRequest = Readonly<{
  operationId: string;
  status: SpreadsheetFileReference['status'];
  workbook: EditableWorkbook;
  base?: Readonly<{ libraryId: string; version: number }>;
}>;
export type SpreadsheetRegistrationResult = { state: 'confirmed'; file: SpreadsheetFileReference } | Exclude<SpreadsheetSaveResult, { state: 'confirmed' }>;
type Adapter = ReturnType<typeof createSpreadsheetWiringAdapter>;
export type SpreadsheetChatRegistrationPort = ReturnType<typeof createSpreadsheetChatRegistrationPort>;
const ports = new WeakMap<Adapter, SpreadsheetChatRegistrationPort>();

type RegistrationOperation = { fingerprint: string; key?: string; pending?: Promise<SpreadsheetRegistrationResult>; confirmed?: SpreadsheetFileReference };
const stopped = <State extends 'refused' | 'conflict' | 'uncertain'>(state: State, reason: string) => ({ state, reason });
const confirmed = (file: SpreadsheetFileReference) => ({ state: 'confirmed' as const, file });

type RegistrationBase = NonNullable<SpreadsheetRegistrationRequest['base']>;

async function stageBaseRegistration(adapter: Adapter, request: SpreadsheetRegistrationRequest, held: RegistrationOperation, base: RegistrationBase): Promise<SpreadsheetRegistrationResult | string> {
  await adapter.open(base.libraryId);
  const draft = adapter.draft(base.libraryId);
  if (!draft?.opened || draft.opened.version !== base.version || draftHasUnsavedWork(draft)) return stopped('conflict', 'The workbook changed or has an unsaved draft. Review it in Spreadsheets before registering this file.');
  if (request.status === 'Attached') {
    if (!spreadsheetSaveMatches(request.workbook, { state: 'confirmed', version: draft.opened.version, readback: draft.opened.workbook })) return stopped('refused', 'The attachment does not match that saved workbook version.');
    const file = { ...base, name: draft.opened.workbook.name, status: request.status };
    adapter.markRegistered(base.libraryId, file.version, file.status);
    held.confirmed = file;
    return confirmed(file);
  }
  held.key = base.libraryId;
  adapter.change(held.key, request.workbook, true);
  return held.key;
}

async function stageRegistration(adapter: Adapter, request: SpreadsheetRegistrationRequest, held: RegistrationOperation): Promise<SpreadsheetRegistrationResult | string> {
  if (request.status === 'Updated' && !request.base || request.workbook.libraryId !== request.base?.libraryId) return stopped('refused', 'An updated spreadsheet needs its exact saved workbook identity and version.');
  await adapter.list();
  if (adapter.snapshot().error) return stopped('refused', adapter.snapshot().error);
  if (request.base) return stageBaseRegistration(adapter, request, held, request.base);
  held.key = adapter.create(request.workbook);
  return held.key;
}

async function saveDraft(adapter: Adapter, request: SpreadsheetRegistrationRequest, key: string): Promise<SpreadsheetSaveResult> {
  const draft = adapter.draft(key);
  if (!draft) return stopped('refused', 'The registration draft is no longer available. Review the library before continuing.');
  const version = (request.base?.version ?? 0) + 1, saveHeld = draft.phase === 'saving' || draft.phase === 'unconfirmed';
  if (!saveHeld && !spreadsheetSaveMatches(request.workbook, { state: 'confirmed', version, readback: draft.document })) return stopped('conflict', 'The registration draft changed. Review it in Spreadsheets before continuing.');
  if (!saveHeld && draft.opened && draft.opened.version > version) return stopped('conflict', 'A newer workbook version is already open. Review it before continuing.');
  return !saveHeld && draft.opened?.version === version
    ? { state: 'confirmed', version, readback: draft.opened.workbook }
    : await adapter.save(key, draft.document);
}

async function saveRegistration(adapter: Adapter, request: SpreadsheetRegistrationRequest, held: RegistrationOperation, key: string): Promise<SpreadsheetRegistrationResult> {
  const result = await saveDraft(adapter, request, key);
  if (result.state !== 'confirmed') return result;
  if (!spreadsheetSaveMatches(request.workbook, result)) return stopped('uncertain', 'The registration readback differs from this file.');
  const libraryId = result.readback.libraryId;
  if (!libraryId) throw new Error('SPREADSHEET_REGISTRATION_ID_UNAVAILABLE');
  adapter.change(key, result.readback, false);
  adapter.markRegistered(key, result.version, request.status);
  const file = { libraryId, version: result.version, name: result.readback.name, status: request.status };
  held.confirmed = file;
  return confirmed(file);
}

async function executeRegistration(adapter: Adapter, request: SpreadsheetRegistrationRequest, held: RegistrationOperation): Promise<SpreadsheetRegistrationResult> {
  let key = held.key;
  if (key === undefined) {
    const staged = await stageRegistration(adapter, request, held);
    if (typeof staged !== 'string') return staged;
    key = staged;
  }
  return saveRegistration(adapter, request, held, key);
}

export function createSpreadsheetChatRegistrationPort(adapter: Adapter) {
  const operations = new Map<string, RegistrationOperation>();
  return {
    register(request: SpreadsheetRegistrationRequest): Promise<SpreadsheetRegistrationResult> {
      if (!request.operationId.trim()) throw new Error('SPREADSHEET_REGISTRATION_ID_REQUIRED');
      const workbook = encodeEditableWorkbook(request.workbook);
      const fingerprint = canonicalJsonStringify(JSON.parse(JSON.stringify({ ...request, workbook })));
      let operation = operations.get(request.operationId);
      if (operation && operation.fingerprint !== fingerprint) return Promise.resolve(stopped('refused', 'This registration belongs to a different workbook draft. Use a new operation identity.'));
      if (!operation) { operation = { fingerprint }; operations.set(request.operationId, operation); }
      if (operation.confirmed) return Promise.resolve(confirmed(operation.confirmed));
      if (operation.pending) return operation.pending;
      const held = operation;
      held.pending = executeRegistration(adapter, request, held).finally(() => { held.pending = undefined; });
      return held.pending;
    },
    async open(file: SpreadsheetFileReference) { return (await adapter.readVersion(file.libraryId, file.version)).workbook; },
    async download(file: SpreadsheetFileReference) {
      return spreadsheetDownload(await this.open(file));
    },
  };
}

async function spreadsheetDownload(document: EditableWorkbook) {
  const csv = /\.csv$/iu.test(document.name);
  if (csv && document.sheets.length !== 1) throw new Error('SPREADSHEET_CSV_REQUIRES_ONE_SHEET');
  const data = csv ? await exportSheetInWorker(document.sheets[0]) : await exportSpreadsheetInWorker(document);
  return { name: document.name, blob: new Blob([data], { type: csv ? 'text/csv;charset=utf-8' : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }) };
}

export function spreadsheetChatRegistrationPort(adapter: Adapter): SpreadsheetChatRegistrationPort {
  let port = ports.get(adapter);
  if (!port) { port = createSpreadsheetChatRegistrationPort(adapter); ports.set(adapter, port); }
  return port;
}
