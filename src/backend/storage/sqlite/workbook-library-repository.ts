import { randomUUID } from "node:crypto";
import { WorkflowWorkbookSelectionInputSchema, WorkflowWorkbookSelectionRecordSchema, WorkbookLibraryStateSchema, WorkbookLibraryEntrySchema, PredecessorWorkbookSnapshotSchema, PredecessorWorkbookStateSchema, PredecessorWorkbookActionRecordSchema, WorkbookLibraryActionSchema, WorkbookLibraryActionRecordSchema, WorkbookLibraryActionResultSchema, WorkbookLibrarySyncRecordSchema, type WorkbookLibrarySyncRecord, type WorkbookLibraryState, type WorkbookLibraryActionRecord } from "../../../models/dashboard/workbook-library.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { sha256Hex } from "../../../rules/validation/sha256.js";
import { applyMasterChange, replaceWorkbookContent, WorkbookOwnershipSchema, type WorkbookReplayContext } from "../../workbooks/master-changes.js";
import { WorkbookTypeSchema, WorkbookMetadataSchema, WorkbookReferenceWriteAuthoritySchema, WorkbookOperationSchema, WorkbookOperationReceiptSchema, decodeEditableWorkbook } from "../../../models/dashboard/workbooks.js";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { deepFreeze } from "../../../rules/validation/immutability.js";
import { WorkbookLibraryError } from "../../workbooks/workbook-library-error.js";
import { type WorkbookLibraryRepository } from "../../workbooks/workbook-library-service.js";
import { decodeSavedWorkbook, encodeSavedWorkbook, EditableWorkbookWireSchema, SavedWorkbookSchema, SavedWorkbookWireSchema, type EditableWorkbookWire, type SavedWorkbook } from "../../../models/dashboard/workbooks.js";
import { WorkbookOperationRecordSchema } from "../../../models/dashboard/workbooks.js";
import { IsoInstantSchema, WorkflowIdSchema } from "../../../rules/identity/ids.js";
import { parseWorkbookRow, payloadJson, removeUnreferencedWorkbookPayloads, stored } from "./workbook-storage-shared.js";
import { SchemaBoundCanonicalValueSchema } from "../../../models/validation/schema-bound-value.js";
import { parseCurrentRunWorkbookReference } from "../../../models/dashboard/workbooks.js";
import { WORKBOOK_NO_VERSIONS_SCHEMA_VERSION } from "../../../models/config/authority-schema-versions.js";
const WorkbookDigestSchema = z.string().regex(/^[0-9a-f]{64}$/u);
const WorkbookReferenceSchema = z.looseObject({ workbookDigest: WorkbookDigestSchema });
const WorkbookPayloadRowSchema = z.strictObject({ digest: WorkbookDigestSchema, payload_json: z.string() });
const workbookCacheCharacters = 32 * 1024 * 1024;
/** Reads a stored row's payload back into the record it was written from; the caller parses it strictly. */
function withWorkbook(database: DatabaseSync, json: string): Record<string, unknown> {
  const { workbookDigest, ...envelope } = WorkbookReferenceSchema.parse(JSON.parse(json));
  const row = database.prepare('SELECT payload_json FROM workbook_payloads WHERE digest=?').get(workbookDigest);
  if (row === undefined) throw new WorkbookLibraryError('WORKBOOK_STORAGE_CORRUPT');
  return { ...envelope, workbook: JSON.parse(z.strictObject({ payload_json: z.string() }).parse(row).payload_json) };
}
const savedPayloadJson = (database: DatabaseSync, record: SavedWorkbook) => payloadJson(database, encodeSavedWorkbook(record));
/** Reads a stored row's payload into the record it was written from. */
type PayloadReader = (json: string) => Record<string, unknown>;
type SavedWorkbookReader = (json: string) => SavedWorkbook;
/** Before schema 38 each row embeds its workbook. */
const embeddedPayload: PayloadReader = json => z.record(z.string(), z.unknown()).parse(JSON.parse(json));

const SnapshotRowSchema = z.strictObject({ id: z.string(), workbook_id: z.string(), payload_json: z.string() });
function selectionFromRow(value: unknown) {
  const row = z.object({ workflow_id: z.string(), revision: z.number(), accepted_command_id: z.string(), used_at: z.string(), payload_json: z.string() }).parse(value);
  const record = WorkflowWorkbookSelectionRecordSchema.parse(JSON.parse(row.payload_json));
  const columns = { workflow_id: record.workflowId, revision: record.revision, accepted_command_id: record.acceptedCommandId, used_at: record.usedAt };
  for (const [column, expected] of Object.entries(columns)) if (row[column as keyof typeof columns] !== expected) throw new Error(`workflow_workbook_selections-row-${column}-mismatch`);
  return record;
}
function fromRow(read: SavedWorkbookReader, value: unknown): SavedWorkbook {
  try {
    const row = parseWorkbookRow(value), record = read(row.payload_json);
    if (record.libraryId !== row.id || record.version !== row.version || record.createdAt !== row.created_at || record.savedAt !== row.saved_at) throw new Error('workbook-column-conflict');
    return record;
  } catch (cause) { throw new WorkbookLibraryError('WORKBOOK_STORAGE_CORRUPT', { cause }); }
}
function storage<T>(work: () => T): T {
  try { return work(); } catch (cause) {
    if (cause instanceof WorkbookLibraryError) throw cause;
    throw new WorkbookLibraryError('WORKBOOK_STORAGE_FAILED', { cause });
  }
}

function readWorkbookType(database: DatabaseSync, id: string) {
  const row = database.prepare('SELECT payload_json FROM workbook_types WHERE id=?').get(id);
  return row === undefined ? undefined : stored(() => WorkbookTypeSchema.parse(JSON.parse(PayloadRow.parse(row).payload_json)));
}

const PayloadRow = z.strictObject({ payload_json: z.string() });
const QueueRow = z.object({ sequence: z.number(), operation_id: z.string(), digest: z.string(), request_json: z.string(), receipt_json: z.string().nullable() });

function readLibraryState<T extends WorkbookLibraryState>(database: DatabaseSync, id: string, schema: z.ZodType<T>, pinTags = true): T {
  const row = PayloadRow.parse(database.prepare('SELECT payload_json FROM workbook_library_state WHERE id=?').get(id));
  let value: unknown = JSON.parse(row.payload_json);
  if (!pinTags) {
    if (typeof value !== 'object' || value === null || 'pinned' in value || 'tags' in value)
      throw new WorkbookLibraryError('WORKBOOK_STORAGE_CORRUPT');
    value = { ...value, pinned: false, tags: [] };
  }
  const state = schema.parse(value);
  if (state.libraryId !== id) throw new WorkbookLibraryError('WORKBOOK_STORAGE_CORRUPT');
  return state;
}

function readLibraryActionRecord(database: DatabaseSync, id: string, operationId: string,
  format: 'current' | 'predecessor' | 'before-pin-tags' = 'current'): WorkbookLibraryActionRecord | undefined {
  const raw = database.prepare('SELECT id,workbook_id,operation_id,digest,payload_json FROM workbook_library_actions WHERE workbook_id=? AND operation_id=?').get(id, operationId);
  if (raw === undefined) return undefined;
  return stored(() => {
    const row = z.strictObject({ id: z.string(), workbook_id: z.string(), operation_id: z.string(), digest: z.string(), payload_json: z.string() }).parse(raw);
    const value = z.looseObject({ result: z.looseObject({}) }).parse(JSON.parse(row.payload_json));
    const schema = format === 'current' ? WorkbookLibraryActionRecordSchema : PredecessorWorkbookActionRecordSchema;
    if (format === 'before-pin-tags' && ('pinned' in value.result || 'tags' in value.result))
      throw new WorkbookLibraryError('WORKBOOK_STORAGE_CORRUPT');
    const record = schema.parse(format === 'before-pin-tags' ? { ...value, result: { ...value.result, pinned: false, tags: [] } } : value);
    if (record.libraryId !== row.workbook_id || record.action.operationId !== row.operation_id
      || row.id !== JSON.stringify([record.libraryId, record.action.operationId])
      || sha256Hex(canonicalJsonStringify(record.action)) !== row.digest) throw new WorkbookLibraryError('WORKBOOK_STORAGE_CORRUPT');
    return record;
  });
}

function workbookInUse(database: DatabaseSync, id: string, at: string) {
  return database.prepare(`SELECT 1 FROM runs,json_each(runs.lifecycle_json,'$.input.workbookReferences') reference
      WHERE runs.state<>'terminal' AND json_extract(reference.value,'$.value.snapshot.libraryId')=?
    UNION ALL
    SELECT 1 FROM run_requests,json_each(run_requests.payload_json,'$.planned') planned,json_each(planned.value,'$.workbookReferences') reference
      WHERE json_type(run_requests.payload_json,'$.consumedBy') IS NULL AND json_extract(run_requests.payload_json,'$.expiresAt')>?
        AND json_extract(reference.value,'$.value.snapshot.libraryId')=?
    UNION ALL SELECT 1 FROM workbook_operations WHERE workbook_id=? AND receipt_json IS NULL LIMIT 1`).get(id, at, id, id) !== undefined;
}

export const WorkbookReplayContextSchema = z.strictObject({ witnesses: z.array(z.strictObject({
  sheetId: z.string().min(1), rowId: z.string().min(1), keyFieldId: z.string().min(1), key: z.string().min(1),
})), captured: z.boolean() });

function currentWriteContext(database: DatabaseSync, id: string) {
  const row = z.strictObject({ ownership_json: z.string(), sync_context_json: z.string(), payload_json: z.string() })
    .parse(database.prepare('SELECT ownership_json,sync_context_json,payload_json FROM workbook_library WHERE id=?').get(id));
  return { ownership: WorkbookOwnershipSchema.parse(JSON.parse(row.ownership_json)),
    context: WorkbookReplayContextSchema.parse(JSON.parse(row.sync_context_json)),
    payloadDigest: WorkbookReferenceSchema.parse(JSON.parse(row.payload_json)).workbookDigest };
}

function writeCurrentWorkbook(database: DatabaseSync, input: Readonly<{
  before: SavedWorkbook; at: string; workbook: EditableWorkbookWire; ownership: z.infer<typeof WorkbookOwnershipSchema>;
  context: WorkbookReplayContext; metadata: z.infer<typeof WorkbookMetadataSchema>; previousType: string;
}>) {
  const { before, at, workbook, ownership, context, metadata, previousType } = input, id = before.libraryId;
  let changes = 0;
  if (previousType !== metadata.typeId) {
    const old = readWorkbookType(database, previousType);
    if (old?.defaultWorkbookId === id) {
      database.prepare('UPDATE workbook_types SET payload_json=? WHERE id=?')
        .run(canonicalJsonStringify({ ...old, defaultWorkbookId: null }), old.id);
      changes++;
    }
  }
  const updated = SavedWorkbookSchema.parse({ ...before, version: before.version + 1, savedAt: at, workbook: decodeEditableWorkbook(workbook) });
  const write = database.prepare('UPDATE workbook_library SET version=?,saved_at=?,payload_json=?,metadata_json=?,ownership_json=?,sync_context_json=? WHERE id=? AND version=?')
    .run(updated.version, at, savedPayloadJson(database, updated), canonicalJsonStringify(metadata),
      canonicalJsonStringify(ownership), canonicalJsonStringify(context), id, before.version);
  if (write.changes !== 1) throw new WorkbookLibraryError('WORKBOOK_STORAGE_CORRUPT');
  return changes + 1;
}

/** Today's workbook operation queue. A null receipt_json is queued. */
export type WorkbookOperationState = 'queued' | z.infer<typeof WorkbookOperationReceiptSchema>['state'];
type WorkbookOperationPhase = 'absent' | WorkbookOperationState;
type WorkbookOperationEvent = 'enqueue-same' | 'enqueue-other' | 'settle' | 'bind-resolution';
type WorkbookOperationCell = 'queued' | 'replay' | 'replay-with-receipt' | 'operation-conflict' | 'not-queued' | 'receipt' | 'already-settled' | 'admitted';
const WORKBOOK_OPERATION_TRANSITIONS = deepFreeze({
  absent: { 'enqueue-same': 'queued', 'enqueue-other': 'queued', settle: 'not-queued', 'bind-resolution': 'operation-conflict' },
  queued: { 'enqueue-same': 'replay', 'enqueue-other': 'operation-conflict', settle: 'receipt', 'bind-resolution': 'operation-conflict' },
  applied: { 'enqueue-same': 'replay-with-receipt', 'enqueue-other': 'operation-conflict', settle: 'already-settled', 'bind-resolution': 'operation-conflict' },
  refused: { 'enqueue-same': 'replay-with-receipt', 'enqueue-other': 'operation-conflict', settle: 'already-settled', 'bind-resolution': 'operation-conflict' },
  'resolve-required': { 'enqueue-same': 'replay-with-receipt', 'enqueue-other': 'operation-conflict', settle: 'already-settled', 'bind-resolution': 'admitted' },
} as const satisfies Record<WorkbookOperationPhase, Record<WorkbookOperationEvent, WorkbookOperationCell>>);
function transitionWorkbookOperation(phase: WorkbookOperationPhase, event: WorkbookOperationEvent): WorkbookOperationCell {
  return WORKBOOK_OPERATION_TRANSITIONS[phase][event];
}
for (const phase of ['absent', 'queued', 'applied', 'resolve-required', 'refused'] as const) {
  if (WORKBOOK_OPERATION_TRANSITIONS[phase] === undefined) throw new Error(`workbook-operation-table-incomplete:${phase}`);
}

/** A stored row's JSON characters, counting the workbook payload its digest names. */
function storedCharacters(database: DatabaseSync, json: string): number {
  const { workbookDigest } = WorkbookReferenceSchema.parse(JSON.parse(json));
  const row = z.strictObject({ size: z.number().int() }).parse(database.prepare('SELECT length(payload_json) AS size FROM workbook_payloads WHERE digest=?').get(workbookDigest));
  return json.length + row.size;
}
/** Least recently used entries, kept while their stored JSON totals at most `limit` characters. */
function storedSizeCache<Value extends Readonly<{ characters: number }>>(limit: number) {
  const entries = new Map<string, Value>();
  let size = 0;
  const drop = (key: string) => {
    const value = entries.get(key);
    if (value === undefined) return;
    entries.delete(key);
    size -= value.characters;
  };
  return {
    get(key: string) {
      const value = entries.get(key);
      if (value !== undefined) { entries.delete(key); entries.set(key, value); }
      return value;
    },
    set(key: string, value: Value) {
      drop(key);
      entries.set(key, value);
      size += value.characters;
      for (const oldest of entries.keys()) { if (size <= limit) break; drop(oldest); }
    },
  };
}

type WorkbookLibraryRepositoryDeps = Readonly<{
  database: DatabaseSync;
  mutate<T>(work: () => Readonly<{ result: T; changes: number }>): T;
  read<T>(work: () => T): T;
  changeKey?(): Readonly<{ authorityGeneration: number; dataVersion: number; totalChanges: number }> | undefined;
  /** Stored JSON characters each decode cache keeps across change keys; 32 MiB by default. */
  decodedCacheCharacters?: number;
}>;

export function createWorkbookLibraryRepository(deps: WorkbookLibraryRepositoryDeps): WorkbookLibraryRepository {
  return workbookLibraryRepository(deps);
}

function workbookLibraryRepository(deps: WorkbookLibraryRepositoryDeps): WorkbookLibraryRepository {
  const { database } = deps;
  const readSaved: SavedWorkbookReader = json => decodeSavedWorkbook(withWorkbook(database, json));
  const decodedCacheCharacters = deps.decodedCacheCharacters ?? workbookCacheCharacters;
  const decodedRecords = storedSizeCache<{ row: ReturnType<typeof parseWorkbookRow>; record: SavedWorkbook; characters: number }>(decodedCacheCharacters);
  let cache: {
    key: string;
    records: Map<string, SavedWorkbook>;
    list?: readonly SavedWorkbook[];
    catalog?: readonly z.infer<typeof WorkbookLibraryEntrySchema>[];
  } | undefined;
  const readCache = () => {
    const change = deps.changeKey?.();
    if (change === undefined) return undefined;
    const key = `${change.authorityGeneration}:${change.dataVersion}:${change.totalChanges}`;
    if (cache?.key !== key) cache = { key, records: new Map() };
    return cache;
  };
  const cachedFromRow = (value: unknown) => stored(() => {
    const entry = readCache(), row = parseWorkbookRow(value);
    const cached = entry?.records.get(row.id);
    if (cached !== undefined) return cached;
    const previous = decodedRecords.get(row.id);
    if (entry !== undefined && previous !== undefined && row.id === previous.row.id && row.version === previous.row.version
      && row.created_at === previous.row.created_at && row.saved_at === previous.row.saved_at && row.payload_json === previous.row.payload_json) {
      entry.records.set(row.id, previous.record);
      return previous.record;
    }
    const record = fromRow(readSaved, row);
    if (entry === undefined) return record;
    // Frozen Dates still have setters; each cell read gets its own Date.
    const frozen = deepFreeze({ ...record, workbook: { ...record.workbook,
      sheets: record.workbook.sheets.map(sheet => ({ ...sheet, rows: sheet.rows.map(row => ({ ...row,
        cells: row.cells.map(cell => {
          const value = cell.value;
          if (!(value instanceof Date)) return cell;
          const time = value.getTime();
          return { ...cell, get value() { return Object.freeze(new Date(time)); } };
        }),
      })) })),
    } });
    entry.records.set(row.id, frozen);
    decodedRecords.set(row.id, { row, record: frozen, characters: storedCharacters(database, row.payload_json) });
    return frozen;
  });
  const lastUsed = (workflowId: string) => stored(() => {
    const id = WorkflowIdSchema.parse(workflowId);
    const row = database.prepare('SELECT * FROM workflow_workbook_selections WHERE workflow_id=?').get(id);
    return row === undefined ? undefined : selectionFromRow(row);
  });
  const current = (id: string) => {
    const cached = readCache()?.records.get(id);
    if (cached !== undefined) return cached;
    const row = database.prepare('SELECT * FROM workbook_library WHERE id=?').get(id);
    return row === undefined ? undefined : cachedFromRow(row);
  };
  const required = (id: string) => {
    const record = current(id);
    if (!record) throw new WorkbookLibraryError('WORKBOOK_NOT_FOUND');
    return record;
  };
  const metadata = (id: string) => stored(() => WorkbookMetadataSchema.parse(JSON.parse(z.object({ metadata_json: z.string() }).parse(database.prepare('SELECT metadata_json FROM workbook_library WHERE id=?').get(id)).metadata_json)));
  const libraryState = (id: string) => stored(() => readLibraryState(database, id, WorkbookLibraryStateSchema));
  const listCurrent = () => {
    const cached = readCache();
    if (cached?.list !== undefined) return cached.list;
    const records = database.prepare('SELECT * FROM workbook_library ORDER BY saved_at DESC,id').all().map(cachedFromRow).filter(record => !libraryState(record.libraryId).removed);
    if (cached === undefined) return records;
    cached.list = Object.freeze(records);
    return cached.list;
  };
  const lastSync = (id: string): WorkbookLibrarySyncRecord | undefined => stored(() => {
    const row = z.strictObject({ sync_json: z.string().nullable() }).parse(database.prepare('SELECT sync_json FROM workbook_library_state WHERE id=?').get(id));
    return row.sync_json === null ? undefined : WorkbookLibrarySyncRecordSchema.parse(JSON.parse(row.sync_json));
  });
  const putLibraryState = (state: WorkbookLibraryState) => {
    const value = WorkbookLibraryStateSchema.parse(state);
    if (database.prepare('UPDATE workbook_library_state SET payload_json=? WHERE id=?').run(canonicalJsonStringify(value), value.libraryId).changes !== 1) throw new WorkbookLibraryError('WORKBOOK_STORAGE_CORRUPT');
  };
  const receipt = (value: unknown) => stored(() => WorkbookOperationReceiptSchema.parse(JSON.parse(z.string().parse(value))));
  const phaseOf = (row: { receipt_json: string | null }): WorkbookOperationPhase => row.receipt_json === null ? 'queued' : receipt(row.receipt_json).state;
  const operationRecord = (id: string, value: unknown) => stored(() => {
    const row = QueueRow.parse(value), operation = WorkbookOperationSchema.parse(JSON.parse(row.request_json));
    const settled = receipt(row.receipt_json);
    if (operation.operationId !== row.operation_id || sha256Hex(canonicalJsonStringify(operation)) !== row.digest
      || settled.libraryId !== id || settled.operationId !== operation.operationId || settled.sequence !== row.sequence
      || settled.at !== operation.at || canonicalJsonStringify(settled.source) !== canonicalJsonStringify(operation.source)) {
      throw new WorkbookLibraryError('WORKBOOK_STORAGE_CORRUPT');
    }
    return WorkbookOperationRecordSchema.parse({ libraryId: id, operation, receipt: settled });
  });
  const enqueueWork = (id: string, value: unknown) => {
    required(id);
    const operation = WorkbookOperationSchema.parse(value), json = canonicalJsonStringify(JSON.parse(JSON.stringify(operation))), digest = sha256Hex(json);
    if (operation.change.kind === 'version' || operation.source.kind === 'run-reference' && !WorkbookReferenceWriteAuthoritySchema.safeParse(operation.source.authority).success)
      throw new WorkbookLibraryError('WORKBOOK_INVALID');
    const existing = database.prepare('SELECT * FROM workbook_operations WHERE workbook_id=? AND operation_id=?').get(id, operation.operationId);
    if (existing !== undefined) {
      const row = QueueRow.parse(existing);
      const cell = transitionWorkbookOperation(phaseOf(row), row.digest === digest ? 'enqueue-same' : 'enqueue-other');
      if (cell === 'operation-conflict') throw new WorkbookLibraryError('WORKBOOK_OPERATION_CONFLICT');
      if (cell === 'replay' || cell === 'replay-with-receipt') return { result: row.sequence, changes: 0 };
      throw new Error(`workbook-operation-enqueue-${cell}`);
    }
    if (operation.change.kind === 'patch' && operation.change.resolves !== undefined) {
      const binding = operation.change.resolves;
      const raw = database.prepare('SELECT * FROM workbook_operations WHERE workbook_id=? AND operation_id=?').get(id, binding.operationId);
      const phase = raw === undefined ? 'absent' : phaseOf(QueueRow.parse(raw));
      const cell = transitionWorkbookOperation(phase, 'bind-resolution');
      if (cell === 'operation-conflict') throw new WorkbookLibraryError('WORKBOOK_OPERATION_CONFLICT');
      if (cell !== 'admitted') throw new Error(`workbook-operation-bind-${cell}`);
      const original = operationRecord(id, raw);
      if ((operation.source.kind !== 'run' && operation.source.kind !== 'run-reference')
        || original.operation.change.kind !== 'patch' && original.operation.change.kind !== 'add'
        || canonicalJsonStringify(original.operation.source) !== canonicalJsonStringify(operation.source)
        || original.operation.change.key !== operation.change.key
        || canonicalJsonStringify(original.operation.change.values) !== canonicalJsonStringify(operation.change.values)
        || sha256Hex(canonicalJsonStringify(original.receipt)) !== binding.receiptDigest
        || operation.change.selection === undefined || operation.change.expectedVersion !== operation.change.selection.expectedVersion
        || database.prepare("SELECT 1 FROM workbook_operations WHERE workbook_id=? AND json_extract(request_json,'$.change.resolves.operationId')=? AND json_extract(receipt_json,'$.state')='applied'").get(id, binding.operationId) !== undefined) {
        throw new WorkbookLibraryError('WORKBOOK_OPERATION_CONFLICT');
      }
    } else if (transitionWorkbookOperation('absent', 'enqueue-same') !== 'queued') throw new Error('workbook-operation-enqueue-refused');
    const inserted = database.prepare('INSERT INTO workbook_operations(workbook_id,operation_id,digest,request_json) VALUES(?,?,?,?)').run(id, operation.operationId, digest, json);
    return { result: Number(inserted.lastInsertRowid), changes: 1 };
  };
  const enqueue = (id: string, value: unknown) => storage(() => deps.mutate(() => enqueueWork(id, value)));
  const drainWork = (id: string) => {
    let changes = 0;
    const queued = database.prepare('SELECT * FROM workbook_operations WHERE workbook_id=? AND receipt_json IS NULL ORDER BY sequence LIMIT 1').all(id).map(row => QueueRow.parse(row));
    if (queued.length === 0) {
      const sample = database.prepare('SELECT receipt_json FROM workbook_operations WHERE workbook_id=? LIMIT 1').get(id);
      const phase = sample === undefined ? 'absent' : phaseOf(z.object({ receipt_json: z.string().nullable() }).parse(sample));
      const cell = transitionWorkbookOperation(phase, 'settle');
      if (cell === 'not-queued' || cell === 'already-settled') return { result: false, changes: 0 };
      throw new Error(`workbook-operation-settle-${cell}`);
    }
    for (const row of queued) {
      if (transitionWorkbookOperation('queued', 'settle') !== 'receipt') throw new Error('workbook-operation-settle-refused');
      const operation = WorkbookOperationSchema.parse(JSON.parse(row.request_json));
      if (sha256Hex(canonicalJsonStringify(JSON.parse(JSON.stringify(operation)))) !== row.digest) throw new WorkbookLibraryError('WORKBOOK_STORAGE_CORRUPT');
      const before = required(id), meta = metadata(id);
      const { ownership, context, payloadDigest } = currentWriteContext(database, id);
      const applied = applyMasterChange({ workbook: encodeSavedWorkbook(before).workbook, ownership, version: before.version,
        type: operation.source.kind === 'run-reference' ? undefined : readWorkbookType(database, meta.typeId),
        operation, libraryId: id, sequence: row.sequence, context });
      let result = applied.receipt;
      const nextMeta = operation.change.kind === 'metadata' ? operation.change.metadata : meta;
      if (Date.parse(operation.at) < Date.parse(before.savedAt) || operation.change.kind === 'metadata' && !readWorkbookType(database, nextMeta.typeId))
        result = { ...result, state: 'refused', reason: 'invalid', version: before.version, changes: [] };
      if (result.state === 'applied') {
        const state = libraryState(id);
        if (state.removed || operation.change.kind === 'version') throw new WorkbookLibraryError('WORKBOOK_STORAGE_CORRUPT');
        changes += writeCurrentWorkbook(database, { before, at: operation.at, workbook: applied.workbook, ownership: applied.ownership,
          context, metadata: nextMeta, previousType: meta.typeId });
        changes += removeUnreferencedWorkbookPayloads(database, payloadDigest);
        putLibraryState({ ...state, revision: state.revision + 1 });
        result = { ...result, version: before.version + 1 };
        changes++;
      }
      const settled = database.prepare('UPDATE workbook_operations SET receipt_json=? WHERE sequence=? AND receipt_json IS NULL').run(canonicalJsonStringify(WorkbookOperationReceiptSchema.parse(result)), row.sequence);
      if (settled.changes !== 1) throw new Error('workbook-operation-settle-raced');
      changes++;
    }
    return { result: queued.length > 0, changes };
  };
  const drain = (id: string) => {
    while (storage(() => deps.mutate(() => drainWork(id)))) { /* Each transaction settles only the admitted head. */ }
  };
  const operation = (id: string, value: unknown) => {
    const sequence = enqueue(id, value); drain(id);
    return storage(() => deps.read(() => receipt(z.object({ receipt_json: z.string() }).parse(database.prepare('SELECT receipt_json FROM workbook_operations WHERE sequence=?').get(sequence)).receipt_json)));
  };
  const repository: WorkbookLibraryRepository = {
    lastUsed: workflowId => storage(() => deps.read(() => lastUsed(workflowId))),
    rememberLastUsed: value => storage(() => deps.mutate(() => {
      const input = WorkflowWorkbookSelectionInputSchema.parse(value);
      const prior = lastUsed(input.workflowId);
      if (prior?.acceptedCommandId === input.acceptedCommandId) {
        if (prior.usedAt !== input.usedAt || canonicalJsonStringify(prior.sources) !== canonicalJsonStringify(input.sources)) {
          throw new WorkbookLibraryError('WORKBOOK_OPERATION_CONFLICT');
        }
        return { result: prior, changes: 0 };
      }
      const record = WorkflowWorkbookSelectionRecordSchema.parse({ ...input, revision: (prior?.revision ?? 0) + 1 });
      database.prepare(`INSERT INTO workflow_workbook_selections(workflow_id,revision,accepted_command_id,used_at,payload_json) VALUES(?,?,?,?,?)
        ON CONFLICT(workflow_id) DO UPDATE SET revision=excluded.revision,accepted_command_id=excluded.accepted_command_id,used_at=excluded.used_at,payload_json=excluded.payload_json`)
        .run(record.workflowId, record.revision, record.acceptedCommandId, record.usedAt, canonicalJsonStringify(record));
      return { result: record, changes: 1 };
    })),
    catalog: () => storage(() => deps.read(() => {
      const cached = readCache();
      if (cached?.catalog !== undefined) return cached.catalog;
      const catalog = database.prepare('SELECT * FROM workbook_library ORDER BY saved_at DESC,id').all().flatMap(raw => {
        const current = cachedFromRow(raw), state = libraryState(current.libraryId);
        if (state.removed) return [];
        const meta = metadata(current.libraryId), workbookType = readWorkbookType(database, meta.typeId);
        if (workbookType === undefined) throw new WorkbookLibraryError('WORKBOOK_STORAGE_CORRUPT');
        const last = meta.sharePoint === null ? undefined : lastSync(current.libraryId);
        const sync = meta.sharePoint === null ? {} : { sync: last === undefined || last.url !== meta.sharePoint.url ? { state: 'idle' }
          : { state: 'idle', lastFinishedAt: last.finishedAt, lastResult: last.result, ...(last.result === 'failed' ? { lastFailureCode: last.code } : {}) } };
        return [WorkbookLibraryEntrySchema.parse({ libraryId: current.libraryId, version: current.version, name: current.workbook.name, updatedAt: current.savedAt,
          worksheets: current.workbook.sheets.map(sheet => ({ id: sheet.id, name: sheet.name })),
          rowCount: current.workbook.sheets.reduce((count, sheet) => count + sheet.rows.length - (sheet.headerRow ?? 1), 0),
          state, metadata: meta, type: workbookType, ...sync })];
      });
      if (cached !== undefined) cached.catalog = deepFreeze(catalog);
      return catalog;
    })),
    libraryState: id => storage(() => deps.read(() => libraryState(id))),
    atomically: work => storage(() => deps.mutate(() => ({ result: work(), changes: 0 }))),
    recordSync: (id, value) => storage(() => deps.mutate(() => {
      const record = WorkbookLibrarySyncRecordSchema.parse(value);
      const changes = Number(database.prepare('UPDATE workbook_library_state SET sync_json=? WHERE id=?').run(canonicalJsonStringify(record), id).changes);
      if (changes !== 1) throw new WorkbookLibraryError('WORKBOOK_NOT_FOUND');
      return { result: undefined, changes };
    })),
    libraryActionRecord: (id, operationId) => storage(() => deps.read(() => readLibraryActionRecord(database, id, operationId))),
    libraryAction: (id, value, atValue, sharePointWorkbook) => {
      const parsed = WorkbookLibraryActionSchema.safeParse(value);
      if (!parsed.success) throw new WorkbookLibraryError('WORKBOOK_INVALID', { cause: parsed.error });
      const action = parsed.data;
      return storage(() => deps.mutate(() => {
        const at = IsoInstantSchema.parse(atValue);
        const replay = readLibraryActionRecord(database, id, action.operationId);
        if (replay !== undefined) {
          if (canonicalJsonStringify(replay.action) !== canonicalJsonStringify(action)) throw new WorkbookLibraryError('WORKBOOK_OPERATION_CONFLICT');
          return { result: WorkbookLibraryActionResultSchema.parse(replay), changes: 0 };
        }
        const state = libraryState(id), before = required(id), change = action.change;
        if (state.removed) throw new WorkbookLibraryError('WORKBOOK_NOT_FOUND');
        if (state.revision !== action.expectedRevision || before.version !== action.expectedVersion) throw new WorkbookLibraryError('WORKBOOK_VERSION_CONFLICT');
        let next = structuredClone(state), changes = 0;
        const apply = (operation: z.infer<typeof WorkbookOperationSchema>) => {
          changes += enqueueWork(id, operation).changes;
          let drained;
          do { drained = drainWork(id); changes += drained.changes; } while (drained.result);
          const result = receipt(z.object({ receipt_json: z.string() }).parse(database.prepare('SELECT receipt_json FROM workbook_operations WHERE workbook_id=? AND operation_id=?').get(id, operation.operationId)).receipt_json);
          if (result.state !== 'applied') throw new WorkbookLibraryError(result.reason === 'metadata-unsupported' ? 'WORKBOOK_METADATA_UNSUPPORTED' : 'WORKBOOK_INVALID');
          next = libraryState(id);
        };
        if (change.kind === 'sync') {
          if (sharePointWorkbook === undefined || metadata(id).sharePoint === null) throw new WorkbookLibraryError('WORKBOOK_SYNC_LINK_REQUIRED');
          apply({ operationId: `library:${action.operationId}`, source: { kind: 'sync', syncId: action.operationId }, at,
            change: { kind: 'sync', expectedVersion: before.version, workbook: sharePointWorkbook } });
        } else if (change.kind === 'rename') {
          apply({ operationId: `library:${action.operationId}`, source: { kind: 'operator' }, at,
            change: { kind: 'save', expectedVersion: before.version, workbook: encodeSavedWorkbook({ ...before, workbook: { ...before.workbook, name: change.name } }).workbook } });
        } else if (change.kind === 'metadata') {
          apply({ operationId: `library:${action.operationId}`, source: { kind: 'operator' }, at,
            change: { kind: 'metadata', expectedVersion: before.version, metadata: change.metadata } });
        } else if (change.kind === 'pin' || change.kind === 'unpin') {
          next.pinned = change.kind === 'pin';
        } else if (change.kind === 'set-tags') {
          next.tags = change.tags;
        } else if (change.kind === 'link' || change.kind === 'unlink') {
          apply({ operationId: `library:${action.operationId}`, source: { kind: 'operator' }, at,
            change: { kind: 'metadata', expectedVersion: before.version, metadata: { ...metadata(id), sharePoint: change.kind === 'unlink' ? null : { url: change.url, verifiedAt: at } } } });
        } else {
          if (workbookInUse(database, id, at)) throw new WorkbookLibraryError('WORKBOOK_LIBRARY_IN_USE');
          next.removed = true;
          const workbookType = readWorkbookType(database, metadata(id).typeId);
          if (workbookType?.defaultWorkbookId === id) {
            database.prepare('UPDATE workbook_types SET payload_json=? WHERE id=?').run(canonicalJsonStringify({ ...workbookType, defaultWorkbookId: null }), workbookType.id);
            changes++;
          }
        }
        next.revision = state.revision + 1;
        putLibraryState(next);
        const result = WorkbookLibraryActionResultSchema.parse({ libraryId: id, action, at, result: next });
        database.prepare('INSERT INTO workbook_library_actions(id,workbook_id,operation_id,digest,payload_json) VALUES(?,?,?,?,?)')
          .run(JSON.stringify([id, action.operationId]), id, action.operationId, sha256Hex(canonicalJsonStringify(action)), canonicalJsonStringify(result));
        return { result, changes: changes + 2 };
      }));
    },
    create: (recordValue, origin = { kind: 'local' }) => storage(() => deps.mutate(() => {
      const record = SavedWorkbookSchema.parse(recordValue);
      if (record.version !== 1 || current(record.libraryId)) throw new WorkbookLibraryError('WORKBOOK_VERSION_CONFLICT');
      const json = savedPayloadJson(database, record);
      database.prepare('INSERT INTO workbook_library(id,version,created_at,saved_at,payload_json) VALUES(?,?,?,?,?)').run(record.libraryId, record.version, record.createdAt, record.savedAt, json);
      database.prepare('INSERT INTO workbook_creations(id,payload_json) VALUES(?,?)').run(record.libraryId, json);
      const state = WorkbookLibraryStateSchema.parse({ libraryId: record.libraryId, revision: 1, removed: false, pinned: false, tags: [], origin });
      database.prepare('INSERT INTO workbook_library_state(id,payload_json) VALUES(?,?)').run(record.libraryId, canonicalJsonStringify(state));
      return { result: required(record.libraryId), changes: 3 };
    })),
    read: id => storage(() => deps.read(() => {
      const record = current(id);
      return record === undefined || libraryState(id).removed ? undefined : record;
    })),
    creation: id => storage(() => deps.read(() => {
      const row = database.prepare('SELECT payload_json FROM workbook_creations WHERE id=?').get(id);
      return row === undefined ? undefined : stored(() => readSaved(z.object({ payload_json: z.string() }).parse(row).payload_json));
    })),
    list: () => storage(() => deps.read(listCurrent)),
    listWithType: () => storage(() => deps.read(() =>
      listCurrent().map(record => ({ record, typeId: metadata(record.libraryId).typeId })))),
    save: (record, expectedVersion) => {
      const result = operation(record.libraryId, { operationId: randomUUID(), source: { kind: 'operator' }, at: record.savedAt,
        change: { kind: 'save', expectedVersion, workbook: encodeSavedWorkbook(record).workbook } });
      if (result.state !== 'applied') throw new WorkbookLibraryError(result.reason === 'version-conflict' ? 'WORKBOOK_VERSION_CONFLICT' : 'WORKBOOK_INVALID');
      return SavedWorkbookSchema.parse(record);
    },
    types: () => storage(() => deps.read(() => database.prepare('SELECT payload_json FROM workbook_types ORDER BY id').all().map(row => WorkbookTypeSchema.parse(JSON.parse(z.object({ payload_json: z.string() }).parse(row).payload_json))))),
    putType: value => storage(() => deps.mutate(() => {
      const record = WorkbookTypeSchema.parse(value);
      if (record.defaultWorkbookId !== null && metadata(record.defaultWorkbookId).typeId !== record.id) throw new WorkbookLibraryError('WORKBOOK_INVALID');
      if (!record.fields.length) throw new WorkbookLibraryError('WORKBOOK_INVALID');
      const before = readWorkbookType(database, record.id);
      if (before && (before.keyFieldId !== record.keyFieldId || canonicalJsonStringify(before.fields) !== canonicalJsonStringify(record.fields))
        && (record.id === 'general' || database.prepare("SELECT 1 FROM workbook_operations WHERE json_extract(request_json,'$.change.metadata.typeId')=? LIMIT 1").get(record.id))) throw new WorkbookLibraryError('WORKBOOK_TYPE_IN_USE');
      database.prepare('INSERT INTO workbook_types(id,payload_json) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET payload_json=excluded.payload_json').run(record.id, canonicalJsonStringify(record));
      return { result: record, changes: 1 };
    })),
    metadata: id => storage(() => deps.read(() => { required(id); return metadata(id); })),
    enqueue, drain, operation,
    hasQueuedOperation: (id: string) => storage(() => deps.read(() => { required(id); return database.prepare('SELECT 1 FROM workbook_operations WHERE workbook_id=? AND receipt_json IS NULL LIMIT 1').get(id) !== undefined; })),
    journal: id => storage(() => deps.read(() => { required(id); return database.prepare('SELECT receipt_json FROM workbook_operations WHERE workbook_id=? AND receipt_json IS NOT NULL ORDER BY sequence').all(id).map(row => receipt(row.receipt_json)); })),
    runOperations: runId => storage(() => deps.read(() => database.prepare("SELECT * FROM workbook_operations WHERE json_extract(request_json,'$.source.kind') IN ('run','run-reference') AND json_extract(request_json,'$.source.runId')=? ORDER BY sequence").all(runId)
      .map(raw => { const row = z.object({ workbook_id: z.string() }).parse(raw); return operationRecord(row.workbook_id, raw); }))),
  };
  return repository;
}

function readPredecessorSnapshot(database: DatabaseSync, id: string, snapshotId: string) {
  const row = SnapshotRowSchema.parse(database.prepare('SELECT id,workbook_id,payload_json FROM workbook_library_snapshots WHERE id=?').get(snapshotId));
  const snapshot = PredecessorWorkbookSnapshotSchema.parse(withWorkbook(database, row.payload_json));
  if (snapshot.id !== row.id || id !== row.workbook_id || snapshot.libraryId !== id)
    throw new WorkbookLibraryError('WORKBOOK_STORAGE_CORRUPT');
  return snapshot;
}

function readPredecessorSettlement(database: DatabaseSync, id: string, sequence: number) {
  const row = QueueRow.parse(database.prepare('SELECT * FROM workbook_operations WHERE workbook_id=? AND sequence=?').get(id, sequence));
  const operation = WorkbookOperationSchema.parse(JSON.parse(row.request_json));
  const settled = WorkbookOperationReceiptSchema.parse(JSON.parse(z.string().parse(row.receipt_json)));
  if (operation.operationId !== row.operation_id || sha256Hex(canonicalJsonStringify(operation)) !== row.digest
    || settled.libraryId !== id || settled.operationId !== operation.operationId || settled.sequence !== sequence
    || settled.at !== operation.at || canonicalJsonStringify(settled.source) !== canonicalJsonStringify(operation.source))
    throw new WorkbookLibraryError('WORKBOOK_STORAGE_CORRUPT');
  return { operation, settled };
}

function predecessorBaseline(database: DatabaseSync, live: SavedWorkbook) {
  const id = live.libraryId;
  const readSaved = (json: string) => decodeSavedWorkbook(withWorkbook(database, json));
  const creationRow = PayloadRow.parse(database.prepare('SELECT payload_json FROM workbook_creations WHERE id=?').get(id));
  const creation = readSaved(creationRow.payload_json);
  const retained = database.prepare("SELECT workbook_id AS id,version,created_at,saved_at,payload_json FROM workbook_library_history WHERE workbook_id=? AND provenance='migration' ORDER BY version DESC LIMIT 1").get(id);
  const baseline = retained === undefined ? creation : fromRow(readSaved, retained);
  if (creation.libraryId !== id || creation.version !== 1 || creation.createdAt !== live.createdAt || baseline.createdAt !== live.createdAt)
    throw new WorkbookLibraryError('WORKBOOK_STORAGE_CORRUPT');
  return baseline;
}

/** Proves the predecessor's live ownership and extracts its captured row keys before the journal's snapshots disappear. */
function replayPredecessorMaster(database: DatabaseSync, before: SavedWorkbook) {
  const id = before.libraryId;
  let record = encodeSavedWorkbook(predecessorBaseline(database, before)), ownership = WorkbookOwnershipSchema.parse({}), typeId = 'general';
  const context: WorkbookReplayContext = { witnesses: [], captured: false };
  for (const row of database.prepare('SELECT sequence FROM workbook_operations WHERE workbook_id=? ORDER BY sequence').iterate(id)) {
    const sequence = z.number().parse(row.sequence), { operation, settled } = readPredecessorSettlement(database, id, sequence);
    if (settled.state !== 'applied') {
      if (settled.version !== record.version) throw new WorkbookLibraryError('WORKBOOK_STORAGE_CORRUPT');
      continue;
    }
    const type = operation.source.kind === 'run-reference' ? undefined : readWorkbookType(database, typeId);
    if ((operation.source.kind !== 'run-reference' && !type) || Date.parse(operation.at) < Date.parse(record.savedAt))
      throw new WorkbookLibraryError('WORKBOOK_STORAGE_CORRUPT');
    const applied = applyMasterChange({ workbook: record.workbook, ownership, version: record.version, type, operation, libraryId: id, sequence, context });
    const advances = operation.change.kind !== 'version';
    const expected = { ...applied.receipt, version: record.version + Number(advances) };
    if (applied.receipt.state !== 'applied' || canonicalJsonStringify(expected) !== canonicalJsonStringify(settled))
      throw new WorkbookLibraryError('WORKBOOK_STORAGE_CORRUPT');
    if (operation.change.kind === 'metadata') {
      typeId = operation.change.metadata.typeId;
      if (!readWorkbookType(database, typeId)) throw new WorkbookLibraryError('WORKBOOK_STORAGE_CORRUPT');
    }
    if (advances) record = { ...record, version: expected.version, savedAt: operation.at, workbook: applied.workbook };
    ownership = applied.ownership;
  }
  if (canonicalJsonStringify(record) !== canonicalJsonStringify(encodeSavedWorkbook(before)))
    throw new WorkbookLibraryError('WORKBOOK_STORAGE_CORRUPT');
  return { context, ownership, typeId };
}

function promotePredecessorWorkbook(database: DatabaseSync, before: SavedWorkbook, now: string) {
  const id = before.libraryId;
  const { selectedVersionId, versions, ...state } = readLibraryState(database, id, PredecessorWorkbookStateSchema);
  const selected = versions.find(version => version.id === selectedVersionId);
  if (!selected) throw new WorkbookLibraryError('WORKBOOK_STORAGE_CORRUPT');
  const snapshot = readPredecessorSnapshot(database, id, selected.snapshotId);
  const { ownership, context, typeId } = replayPredecessorMaster(database, before);
  const raw = z.strictObject({ metadata_json: z.string(), ownership_json: z.string() })
    .parse(database.prepare('SELECT metadata_json,ownership_json FROM workbook_library WHERE id=?').get(id));
  const metadata = WorkbookMetadataSchema.parse(JSON.parse(raw.metadata_json));
  if (typeId !== metadata.typeId || canonicalJsonStringify(ownership) !== canonicalJsonStringify(WorkbookOwnershipSchema.parse(JSON.parse(raw.ownership_json))))
    throw new WorkbookLibraryError('WORKBOOK_STORAGE_CORRUPT');
  const master = encodeSavedWorkbook(before).workbook, workbook = { ...snapshot.workbook, name: before.workbook.name };
  if (canonicalJsonStringify(master) === canonicalJsonStringify(workbook)) {
    database.prepare('UPDATE workbook_library SET sync_context_json=? WHERE id=?').run(canonicalJsonStringify(context), id);
  } else {
    const replaced = replaceWorkbookContent(master, workbook, ownership, context.witnesses);
    context.witnesses = replaced.witnesses;
    const at = Date.parse(now) > Date.parse(before.savedAt) ? now : before.savedAt;
    writeCurrentWorkbook(database, { before, at, workbook: replaced.workbook, ownership, context, metadata, previousType: typeId });
  }
  database.prepare('UPDATE workbook_library_state SET payload_json=? WHERE id=?').run(canonicalJsonStringify(WorkbookLibraryStateSchema.parse(state)), id);
}

/** Runs transactionally after adding the sync context column and before dropping the predecessor tables. */
export function migrateWorkbookCurrentContent(database: DatabaseSync, now: string) {
  if (database.prepare('SELECT 1 FROM workbook_operations WHERE receipt_json IS NULL LIMIT 1').get() !== undefined)
    throw new Error('workbook-no-versions-unsettled-operation');
  const activeReferences = database.prepare(`SELECT reference.value AS bound
    FROM runs,json_each(runs.lifecycle_json,'$.input.workbookReferences') reference WHERE runs.state<>'terminal'`);
  for (const { bound } of activeReferences.iterate()) {
    const reference = SchemaBoundCanonicalValueSchema.parse(JSON.parse(z.string().parse(bound)));
    if (parseCurrentRunWorkbookReference(reference) === undefined) throw new Error('workbook-no-versions-active-historical-reference');
  }
  validateWorkbookLibrary(database, { version: WORKBOOK_NO_VERSIONS_SCHEMA_VERSION - 1 });
  const read = (json: string) => decodeSavedWorkbook(withWorkbook(database, json));
  for (const raw of database.prepare('SELECT id,version,created_at,saved_at,payload_json FROM workbook_library ORDER BY id').all())
    promotePredecessorWorkbook(database, fromRow(read, raw), now);
}

function validateWorkbookPayload(raw: unknown) {
  const { digest, payload_json: json } = WorkbookPayloadRowSchema.parse(raw);
  if (sha256Hex(json) !== digest) throw new WorkbookLibraryError('WORKBOOK_STORAGE_CORRUPT');
  const workbook = EditableWorkbookWireSchema.parse(JSON.parse(json));
  if (canonicalJsonStringify(workbook) !== json) throw new WorkbookLibraryError('WORKBOOK_STORAGE_CORRUPT');
  return { digest, characters: json.length, workbook };
}

/** Payloads and references read in one transaction see the same immutable image. Keep every envelope check. */
function workbookInspectionReaders(database: DatabaseSync) {
  type NativeWorkbook = ReturnType<typeof decodeEditableWorkbook>;
  type InspectedPayload = ReturnType<typeof validateWorkbookPayload> & { native?: NativeWorkbook };
  const cache = storedSizeCache<InspectedPayload>(workbookCacheCharacters);
  const wireProofs = new WeakSet<object>(), nativeProofs = new WeakSet<object>();
  const wireSchema = z.custom<EditableWorkbookWire>(value => typeof value === 'object' && value !== null && wireProofs.has(value));
  const savedWire = SavedWorkbookWireSchema.safeExtend({ workbook: wireSchema });
  const savedNative = SavedWorkbookSchema.safeExtend({ workbook: z.custom<NativeWorkbook>(value => typeof value === 'object' && value !== null && nativeProofs.has(value)) });
  const snapshot = PredecessorWorkbookSnapshotSchema.safeExtend({ workbook: wireSchema });
  const rowByDigest = database.prepare('SELECT digest,payload_json FROM workbook_payloads WHERE digest=?');
  const remember = (raw: unknown): InspectedPayload => {
    const entry = validateWorkbookPayload(raw);
    wireProofs.add(entry.workbook);
    cache.set(entry.digest, entry);
    return entry;
  };
  const read = (json: string) => {
    const { workbookDigest, ...envelope } = WorkbookReferenceSchema.parse(JSON.parse(json));
    const payload = cache.get(workbookDigest) ?? remember(rowByDigest.get(workbookDigest));
    return { envelope, payload };
  };
  return {
    remember,
    saved: (json: string): SavedWorkbook => {
      const { envelope, payload } = read(json);
      const record = savedWire.parse({ ...envelope, workbook: payload.workbook });
      const workbook = payload.native ??= decodeEditableWorkbook(record.workbook);
      nativeProofs.add(workbook);
      return Object.freeze(savedNative.parse({ ...record, workbook }));
    },
    snapshot(json: string) {
      const { envelope, payload } = read(json);
      return snapshot.parse({ ...envelope, workbook: payload.workbook });
    },
  };
}

/** Validates the library in the stored schema's layout. */
export function validateWorkbookLibrary(database: DatabaseSync, options: Readonly<{ version?: number; payloadDigests?: ReadonlySet<string> }> = {}): number {
  const { version = WORKBOOK_NO_VERSIONS_SCHEMA_VERSION, payloadDigests } = options;
  const layout = { master: version >= 13, catalog: version >= 18, pinTags: version >= 30, syncStatus: version >= 36,
    payloads: version >= 38, current: version >= WORKBOOK_NO_VERSIONS_SCHEMA_VERSION };
  const read: PayloadReader = layout.payloads ? json => withWorkbook(database, json) : embeddedPayload;
  const inspected = layout.payloads && payloadDigests === undefined && database.isTransaction ? workbookInspectionReaders(database) : undefined;
  const readSaved: SavedWorkbookReader = inspected?.saved ?? (json => decodeSavedWorkbook(read(json)));
  const records = database.prepare('SELECT * FROM workbook_library ORDER BY id').all().map(raw => fromRow(readSaved, raw));
  if (!layout.master) return validatePreMasterHistory(database, records, readSaved);
  let count = database.prepare('SELECT * FROM workbook_types').all().map(raw => {
    const row = z.strictObject({ id: z.string(), payload_json: z.string() }).parse(raw);
    if (WorkbookTypeSchema.parse(JSON.parse(row.payload_json)).id !== row.id) throw new WorkbookLibraryError('WORKBOOK_STORAGE_CORRUPT');
    return row.id;
  }).length;
  const payloadRows = !layout.payloads ? [] : payloadDigests === undefined ? database.prepare('SELECT digest,payload_json FROM workbook_payloads ORDER BY digest').iterate()
    : [...payloadDigests].flatMap(digest => database.prepare('SELECT digest,payload_json FROM workbook_payloads WHERE digest=?').all(digest));
  for (const raw of payloadRows) {
    if (inspected === undefined) validateWorkbookPayload(raw);
    else inspected.remember(raw);
    count++;
  }
  for (const record of records) {
    count += validateWorkbookMaster(database, record, readSaved, layout.current);
    if (!layout.catalog) continue;
    if (layout.current) {
      count += validateWorkbookCatalogue(database, readLibraryState(database, record.libraryId, WorkbookLibraryStateSchema), layout);
    } else {
      const state = readLibraryState(database, record.libraryId, PredecessorWorkbookStateSchema, layout.pinTags);
      count += validatePredecessorSnapshots(database, state, inspected?.snapshot ?? (json => PredecessorWorkbookSnapshotSchema.parse(read(json))));
      count += validateWorkbookCatalogue(database, state, layout);
    }
  }
  return count;
}

function validatePreMasterHistory(database: DatabaseSync, records: SavedWorkbook[], readSaved: SavedWorkbookReader) {
  return records.reduce((total, record) => {
    const history = database.prepare('SELECT workbook_id AS id,version,created_at,saved_at,payload_json FROM workbook_library_history WHERE workbook_id=? ORDER BY version').all(record.libraryId).map(raw => fromRow(readSaved, raw));
    if (history.length !== record.version || history.some((entry, index) => entry.version !== index + 1)
      || canonicalJsonStringify(encodeSavedWorkbook(history[history.length - 1])) !== canonicalJsonStringify(encodeSavedWorkbook(record)))
      throw new WorkbookLibraryError('WORKBOOK_STORAGE_CORRUPT');
    return total + 1 + history.length;
  }, 0);
}

function validateWorkbookMaster(database: DatabaseSync, record: SavedWorkbook, readSaved: SavedWorkbookReader, current: boolean) {
  const id = record.libraryId, row = PayloadRow.parse(database.prepare('SELECT payload_json FROM workbook_creations WHERE id=?').get(id));
  const creation = readSaved(row.payload_json);
  const data = z.object({ metadata_json: z.string(), ownership_json: z.string() })
    .parse(database.prepare('SELECT metadata_json,ownership_json FROM workbook_library WHERE id=?').get(id));
  const { typeId } = WorkbookMetadataSchema.parse(JSON.parse(data.metadata_json));
  if (creation.libraryId !== id || creation.version !== 1 || creation.createdAt !== record.createdAt || !readWorkbookType(database, typeId))
    throw new WorkbookLibraryError('WORKBOOK_STORAGE_CORRUPT');
  if (current) currentWriteContext(database, id);
  else WorkbookOwnershipSchema.parse(JSON.parse(data.ownership_json));
  let count = 2;
  if (!current) {
    const history = database.prepare('SELECT workbook_id AS id,version,created_at,saved_at,payload_json,name,provenance FROM workbook_library_history WHERE workbook_id=?').all(id);
    for (const row of history) {
      z.object({ name: z.string().min(1), provenance: z.enum(['operator', 'migration']) }).parse(row);
      fromRow(readSaved, row);
    }
    count += history.length;
  }
  for (const row of database.prepare('SELECT * FROM workbook_operations WHERE workbook_id=? ORDER BY sequence').iterate(id)) {
    const { receipt_json: receipt, sequence, operation_id: operationId, request_json: json, digest } = QueueRow.parse(row);
    const operation = WorkbookOperationSchema.parse(JSON.parse(json));
    if (operation.operationId !== operationId || sha256Hex(canonicalJsonStringify(operation)) !== digest)
      throw new WorkbookLibraryError('WORKBOOK_STORAGE_CORRUPT');
    if (receipt === null) continue;
    const settled = WorkbookOperationReceiptSchema.parse(JSON.parse(receipt));
    if (settled.sequence !== sequence || settled.libraryId !== id || settled.operationId !== operationId || settled.version > record.version)
      throw new WorkbookLibraryError('WORKBOOK_STORAGE_CORRUPT');
    count++;
  }
  return count;
}

function validatePredecessorSnapshots(database: DatabaseSync, state: z.infer<typeof PredecessorWorkbookStateSchema>,
  readSnapshot: (json: string) => z.infer<typeof PredecessorWorkbookSnapshotSchema>) {
  const rows = database.prepare('SELECT id,workbook_id,payload_json FROM workbook_library_snapshots WHERE workbook_id=? ORDER BY id').all(state.libraryId);
  const ids = new Set<string>();
  for (const raw of rows) {
    const row = SnapshotRowSchema.parse(raw), snapshot = readSnapshot(row.payload_json);
    if (snapshot.id !== row.id || snapshot.libraryId !== row.workbook_id || snapshot.libraryId !== state.libraryId)
      throw new WorkbookLibraryError('WORKBOOK_STORAGE_CORRUPT');
    ids.add(snapshot.id);
  }
  if (state.versions.some(version => !ids.has(version.snapshotId))) throw new WorkbookLibraryError('WORKBOOK_STORAGE_CORRUPT');
  return rows.length;
}

function validateWorkbookCatalogue(database: DatabaseSync, state: WorkbookLibraryState,
  layout: Readonly<{ syncStatus: boolean; current: boolean; pinTags: boolean }>) {
  const id = state.libraryId;
  if (layout.syncStatus) {
    const sync = z.strictObject({ sync_json: z.string().nullable() }).parse(database.prepare('SELECT sync_json FROM workbook_library_state WHERE id=?').get(id)).sync_json;
    if (sync !== null) WorkbookLibrarySyncRecordSchema.parse(JSON.parse(sync));
  }
  const actions = database.prepare('SELECT operation_id FROM workbook_library_actions WHERE workbook_id=? ORDER BY id').all(id);
  for (const raw of actions) {
    const operationId = z.strictObject({ operation_id: z.string() }).parse(raw).operation_id;
    const action = readLibraryActionRecord(database, id, operationId,
      layout.current ? 'current' : layout.pinTags ? 'predecessor' : 'before-pin-tags');
    if (action === undefined || action.result.revision > state.revision) throw new WorkbookLibraryError('WORKBOOK_STORAGE_CORRUPT');
  }
  return 1 + actions.length;
}
