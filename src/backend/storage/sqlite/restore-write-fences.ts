import { authorityIntegrityError } from "./authority-errors.js";
import { digestSections, hashFenceRows, type FenceDigest } from "./restore-fence-digest.js";
import { createHash } from "node:crypto";
import { createRestoreFenceIndex } from "./readonly-authority-snapshot.js";
import { exclusiveSessionLeaseFromRow } from "./exclusive-session-leases.js";
import { z } from "zod";
import { WriteAttemptRecordSchema, WriteIntentRecordSchema } from "../../../rules/write-safety/write-safety.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";

const Tables = ["deleted_runs", "settings_snapshots", "run_batches", "run_requests", "run_delegations", "delegation_dependencies", "diagnostic_snapshots", "diagnostic_files", "write_intents", "write_attempts", "runs", "run_checkpoints", "gate_results", "run_results", "run_failures", "run_receipts", "artifacts", "run_evidence", "commands", "command_audits"] as const;
type FenceTable = typeof Tables[number] | "timeline_events" | "exclusive_session_leases";
type RestoreWriteFences = Readonly<{ unresolved: readonly string[]; tables: readonly Readonly<{ name: FenceTable; rows: readonly string[] }>[] }>;

type FenceReader = Readonly<{ prepare(sql: string): Readonly<{ all(): readonly unknown[] }> }>;
type FenceRow = Readonly<Record<string, unknown>>;
type FenceStatement = Readonly<{
  all(...values: (string | number)[]): readonly FenceRow[];
  get(...values: (string | number)[]): FenceRow | undefined;
  iterate(...values: (string | number)[]): Iterable<FenceRow>;
  columns(): readonly Readonly<{ name: string }>[];
}>;
type FenceSource = Readonly<{ prepare(sql: string): FenceStatement }>;
type ReadRows = (sql: string, key?: "id" | "cursor") => Iterable<unknown>;
type SummaryParts = Readonly<{
  writes: ReturnType<typeof readWriteState>; parked: readonly string[];
  evidence: "run_evidence" | "timeline_events"; spanFence: boolean; hasOutputs: boolean;
}>;
type RestoreFenceDigest = FenceDigest & Readonly<{ parts: SummaryParts }>;
type FenceSummary = Readonly<{ unresolved: readonly string[]; tables: readonly FenceTable[] }>;

const IntentRow = z.strictObject({ id: z.string(), status: z.string(), generation: z.number().int(), run_id: z.string().nullable(), payload_json: z.string() });
const AttemptRow = z.strictObject({ id: z.string(), intent_id: z.string(), generation: z.number().int(), run_id: z.string(), payload_json: z.string() });
const LifecycleRow = z.strictObject({ id: z.string(), state: z.string(), lifecycle_json: z.string() });
const StoredLifecycle = z.object({ lifecycle: z.object({ state: z.string(), writeIntentId: z.uuid().optional() }) });
const SpanRow = z.strictObject({ cursor: z.number().int(), operation_id: z.string().nullable(), payload_json: z.string() });
const SpanObject = z.record(z.string(), z.unknown());

function fencePayload<T>(schema: z.ZodType<T>, json: string, refusal: string): T {
  try {
    return schema.parse(JSON.parse(json));
  } catch (error) {
    if (error instanceof z.ZodError || error instanceof SyntaxError) throw authorityIntegrityError(refusal);
    throw error;
  }
}

function readWriteState(rows: ReadRows) {
  const unresolved = new Set<string>(), intentIds = new Set<string>();
  let hasWriteEvidence = false;
  for (const raw of rows("SELECT id, status, generation, run_id, payload_json FROM write_intents", "id")) {
    const row = IntentRow.parse(raw);
    const intent = fencePayload(WriteIntentRecordSchema, row.payload_json, "restore-write-fence-record-invalid");
    if (row.id !== intent.writeIntentId || row.status !== intent.status || row.generation !== intent.generation || row.run_id !== ("runId" in intent ? intent.runId : null)) throw new Error("restore-write-fence-record-invalid");
    hasWriteEvidence = true;
    intentIds.add(intent.writeIntentId);
    if (intent.status !== "committed" && intent.status !== "observed-present") unresolved.add(intent.writeIntentId);
  }
  for (const raw of rows("SELECT id, intent_id, generation, run_id, payload_json FROM write_attempts", "id")) {
    const row = AttemptRow.parse(raw);
    const attempt = fencePayload(WriteAttemptRecordSchema, row.payload_json, "restore-write-attempt-record-invalid");
    if (row.id !== attempt.writeAttemptId || row.intent_id !== attempt.writeIntentId || row.generation !== attempt.generation || row.run_id !== attempt.runId) throw new Error("restore-write-attempt-record-invalid");
    hasWriteEvidence = true;
    if (!intentIds.has(attempt.writeIntentId)) unresolved.add(attempt.writeIntentId);
  }
  return { unresolved: [...unresolved], hasWriteEvidence };
}

function readParkedWrites(rows: ReadRows): readonly string[] {
  const parked: string[] = [];
  for (const raw of rows("SELECT id, state, lifecycle_json FROM runs", "id")) {
    const row = LifecycleRow.parse(raw), { lifecycle } = StoredLifecycle.parse(JSON.parse(row.lifecycle_json));
    if (row.state !== lifecycle.state) throw new Error("restore-run-fence-record-invalid");
    if (row.state === "parked-write") parked.push(z.uuid().parse(lifecycle.writeIntentId));
  }
  return parked;
}

export function readUnresolvedRestoreWrites(database: FenceSource): readonly string[] {
  const { unresolved, tables } = readFenceSummary(streamRows(database));
  validateReadableFenceRows(database, tables);
  return unresolved;
}

function hasTransaction(value: unknown): boolean {
  if (value === null || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some(hasTransaction);
  const object = SpanObject.parse(value);
  return typeof object.t === "string" && object.t.startsWith("transaction.") || Object.values(object).some(hasTransaction);
}

function evidenceTable(rows: ReadRows): "run_evidence" | "timeline_events" {
  return Array.from(rows("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='run_evidence'")).length === 1 ? "run_evidence" : "timeline_events";
}

function hasSpanFence(rows: ReadRows, evidence: "run_evidence" | "timeline_events"): boolean {
  for (const raw of rows(`SELECT cursor, operation_id, payload_json FROM ${evidence}`, "cursor")) {
    const row = SpanRow.parse(raw);
    if (row.operation_id !== null || hasTransaction(JSON.parse(row.payload_json))) return true;
  }
  return false;
}

function readSummaryParts(rows: ReadRows, changed: ReadonlySet<string>, prior?: SummaryParts): SummaryParts {
  const kept = (...sources: readonly string[]) => sources.some(source => changed.has(source)) ? undefined : prior;
  const writes = kept("write_intents", "write_attempts")?.writes ?? readWriteState(rows);
  const parked = kept("runs")?.parked ?? readParkedWrites(rows);
  const evidence = evidenceTable(rows);
  const spans = kept(evidence);
  const spanFence = spans?.evidence === evidence ? spans.spanFence : hasSpanFence(rows, evidence);
  const hasOutputs = kept("artifacts")?.hasOutputs
    ?? Array.from(rows("SELECT 1 FROM artifacts WHERE kind='generated' LIMIT 1")).length !== 0;
  return { writes, parked, evidence, spanFence, hasOutputs };
}

function readFenceSummary(rows: ReadRows, parts = readSummaryParts(rows, new Set())): FenceSummary {
  const { writes, parked, evidence, spanFence, hasOutputs } = parts;
  const unresolved = [...new Set([...writes.unresolved, ...parked])].sort();
  const hasTombstones = Array.from(rows("SELECT 1 FROM deleted_runs LIMIT 1")).length !== 0;
  const hasSessionLeases = Array.from(rows("SELECT name FROM sqlite_schema WHERE type='table' AND name='exclusive_session_leases'")).length === 1;
  let hasHeldLease = false;
  if (hasSessionLeases) for (const raw of rows("SELECT * FROM exclusive_session_leases")) {
    if (exclusiveSessionLeaseFromRow(raw).releasedAt === null) hasHeldLease = true;
  }
  const preserve = writes.hasWriteEvidence || parked.length !== 0 || spanFence || hasTombstones || hasOutputs || hasHeldLease;
  const tables = Tables.map((table): FenceTable => table === "run_evidence" ? evidence : table);
  return { unresolved, tables: preserve ? [...tables, ...(hasHeldLease ? ["exclusive_session_leases" as const] : [])] : [] };
}

function fenceTableSelection(table: FenceTable): string {
  return table === "exclusive_session_leases" ? " WHERE released_at IS NULL" : "";
}

export function readRestoreWriteFences(database: FenceReader): RestoreWriteFences {
  const rows = (sql: string, key?: string) => database.prepare(key ? `${sql} ORDER BY ${key}` : sql).all();
  const { unresolved, tables } = readFenceSummary(rows);
  return { unresolved, tables: tables.map(name => ({ name, rows: rows(`SELECT * FROM ${name}`).filter(row =>
    name !== "exclusive_session_leases" || exclusiveSessionLeaseFromRow(row).releasedAt === null).map(row => canonicalJsonStringify(row)).sort() })) };
}

const PrimaryKey = z.tuple([z.strictObject({ name: z.string() })]);
const RowKey = z.union([z.string(), z.number()]);
const quoteColumn = (column: string) => `"${column.replaceAll('"', '""')}"`;

function* pages(database: FenceSource, sql: string, key: string, selection = "") {
  const column = quoteColumn(key), order = ` ORDER BY ${column} LIMIT 256`;
  const first = database.prepare(sql + selection + order);
  const next = database.prepare(sql + selection + (selection ? " AND " : " WHERE ") + column + ">?" + order);
  let after: string | number | undefined;
  for (;;) {
    const rows = after === undefined ? first.iterate() : next.iterate(after);
    let count = 0;
    for (const row of rows) {
      after = RowKey.parse(row[key]);
      yield row;
      count++;
    }
    if (count < 256) return;
  }
}

function streamRows(database: FenceSource): ReadRows {
  return (sql, key) => key ? pages(database, sql, key) : database.prepare(sql).iterate();
}

type WitnessTable = {
  readonly name: FenceTable;
  readonly key: string;
  readonly columns: readonly string[];
  readonly rowCount: number;
};

type ReadAuthority = <Result>(read: (database: FenceSource) => Result) => Result;

export type RestoreWriteFenceProof = Readonly<{
  digest: string;
  assertPreservedBy(database: FenceSource): void;
  assertCurrent(database: FenceSource): void;
  [Symbol.dispose](): void;
}>;

function validateReadableFenceRows(database: FenceSource, tables: readonly FenceTable[]): void {
  for (const table of tables) {
    for (const row of database.prepare(`SELECT * FROM ${table}${fenceTableSelection(table)}`).iterate()) {
      for (const field of Object.values(row)) {
        if (field !== null && typeof field !== "string" && (typeof field !== "number" || !Number.isFinite(field))) {
          throw new Error("canonical-json-invalid");
        }
      }
    }
  }
}

type FenceIndex = ReturnType<typeof createRestoreFenceIndex>;

function indexFenceRows(source: FenceSource, index: Pick<FenceIndex, "append" | "seal">, tables: readonly FenceTable[]): readonly WitnessTable[] {
  const keyOf = source.prepare("SELECT name FROM pragma_table_info(?) WHERE pk > 0");
  const indexed = tables.map((name, tableId) => {
    const key = PrimaryKey.parse(keyOf.all(name))[0].name;
    const sql = `SELECT * FROM ${name}`;
    const columns = source.prepare(sql + " LIMIT 0").columns().map(column => column.name);
    let rowCount = 0;
    for (const row of pages(source, sql, key, fenceTableSelection(name))) {
      index.append(tableId, RowKey.parse(row[key]), canonicalJsonStringify(row));
      rowCount++;
    }
    return { name, key, columns, rowCount };
  });
  index.seal();
  return indexed;
}

function digestFenceProof(tables: readonly WitnessTable[], unresolved: readonly string[], rows: FenceIndex["orderedRows"]): string {
  const hash = createHash("sha256").update('{"tables":[');
  for (const [index, table] of tables.entries()) {
    if (index !== 0) hash.update(",");
    hash.update(`{"name":${JSON.stringify(table.name)},"rows":`);
    hashFenceRows(hash, rows(index));
    hash.update("}");
  }
  return hash.update(`],"unresolved":${canonicalJsonStringify(unresolved)}}`).digest("hex");
}

function compareFenceRows(
  database: FenceSource, witnesses: readonly WitnessTable[], current: FenceSummary,
  rows: FenceIndex["orderedRows"], changed?: string,
): void {
  const isEvidence = (table: FenceTable) => table === "run_evidence" || table === "timeline_events";
  for (const [index, { name: witness, key, columns, rowCount }] of witnesses.entries()) {
    const refusal = changed ?? `restore-would-weaken-write-evidence:${witness}`;
    const name = isEvidence(witness) ? current.tables.find(isEvidence) ?? witness : witness;
    if (changed !== undefined) {
      const count = database.prepare(`SELECT count(*) AS n FROM ${name}${fenceTableSelection(name)}`).get()?.n;
      if (count !== rowCount) throw new Error(refusal);
    }
    if (rowCount === 0) continue;
    if (!current.tables.includes(name)) throw new Error(refusal);
    const candidateColumns = database.prepare(`SELECT * FROM ${name} LIMIT 0`).columns().map(column => column.name);
    if (candidateColumns.length !== columns.length || columns.some(column => !candidateColumns.includes(column))) {
      throw new Error(refusal);
    }
    const lookup = database.prepare(`SELECT * FROM ${name} WHERE ${quoteColumn(key)}=?`);
    for (const row of rows(index)) {
      const candidate = lookup.get(row.key);
      if (candidate === undefined || canonicalJsonStringify(candidate) !== row.canonical) throw new Error(refusal);
    }
  }
}

export function captureRestoreWriteFenceProof(readAuthority: ReadAuthority): RestoreWriteFenceProof {
  let owned: FenceIndex | undefined;
  try {
    return readAuthority(source => {
      const summary = readFenceSummary(streamRows(source));
      const index = createRestoreFenceIndex();
      owned = index;
      const witnesses = indexFenceRows(source, index, summary.tables);
      const rows = index.orderedRows;
      let digest: string | undefined;
      return Object.freeze({
        get digest() { return digest ??= digestFenceProof(witnesses, summary.unresolved, rows); },
        assertPreservedBy(database: FenceSource) {
          const restored = readFenceSummary(streamRows(database));
          validateReadableFenceRows(database, restored.tables);
          const unresolved = new Set(restored.unresolved);
          if (summary.unresolved.some(id => !unresolved.has(id))) throw new Error("restore-would-lose-unresolved-write");
          compareFenceRows(database, witnesses, restored, rows);
        },
        assertCurrent(database: FenceSource) {
          const errorCode = "restore-write-fences-changed";
          const current = readFenceSummary(streamRows(database));
          if (current.tables.length !== summary.tables.length || summary.tables.some((table, position) => current.tables[position] !== table)
            || current.unresolved.length !== summary.unresolved.length || summary.unresolved.some((id, position) => current.unresolved[position] !== id)) {
            throw new Error(errorCode);
          }
          compareFenceRows(database, witnesses, current, rows, errorCode);
        },
        [Symbol.dispose]: index.dispose,
      });
    });
  } catch (error) {
    try { owned?.dispose(); }
    catch (cleanup) { throw new AggregateError([error, cleanup], "restore-fence-proof-capture-failed", { cause: cleanup }); }
    throw error;
  }
}

export function advanceRestoreFenceDigest(source: FenceSource, changed: ReadonlySet<string>, prior?: RestoreFenceDigest): RestoreFenceDigest {
  const rows = streamRows(source), parts = readSummaryParts(rows, changed, prior?.parts);
  const digest = digestSections(readFenceSummary(rows, parts), changed, prior, (name, index) => {
    indexFenceRows(source, index, [name]);
  });
  return { ...digest, parts };
}
