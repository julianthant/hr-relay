import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { z } from "zod";
import { ASSISTANT_CHAIN_OWNERS, CHANGE_LOG_SCHEMA_VERSION, ChangeEntrySchema, RUN_REFERENCE_SOURCES, RunReferenceSourceSchema, SingletonImageSchema, currentRowKey, expectedRunReferences, singletonChangeKeys, sourceRowWhere, type ChangeEntry, type DependencyKey, type RunReferenceSource, type SingletonImage } from "./authority-change-log.js";
import { AuthorityTableNameSchema, CHANGE_LOG_TABLE, RUN_REFERENCES_TABLE, type AuthorityTableName } from "../../../models/config/authority.js";
import { withoutNativeRecordReadMemo } from "./run-record-row.js";
import { createRunSearchIndex } from "./run-search-index.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION } from "./migrations.js";
import { readIntPragma } from "./authority-connection.js";
import { assertNativeSchema } from "./authority-inspection.js";
import { isAdmissionInterruption, noteInterruption, refusalOf } from "./authority-change-interruption.js";
import { type StoredRow, validatedRowByRow, storedRowContext, validateStoredRow, validateAuthorityFamilies, invariantViolations, validateAuthorityRecordSchemas, assertRunReferences } from "./authority-stored-rows.js";

type Dependents = (database: DatabaseSync, key: DependencyKey) => readonly StoredRow[];

const RowsSchema = z.array(z.record(z.string(), z.unknown()));
function selectRows(database: DatabaseSync, sql: string, ...values: SQLInputValue[]): readonly StoredRow[] {
  return RowsSchema.parse(database.prepare(sql).all(...values));
}

const COLUMN_KEY_KINDS = ["run", "worker", "snapshot", "intent", "command", "chat", "chain", "conversation", "proposal", "session-claim", "watch"] as const;
type ColumnKeys = Readonly<Partial<Record<typeof COLUMN_KEY_KINDS[number], string>>>;

function byColumn(table: AuthorityTableName, columns: ColumnKeys): Dependents {
  return (database, key) => {
    const kind = COLUMN_KEY_KINDS.find(candidate => key.startsWith(`${candidate}:`));
    const column = kind === undefined ? undefined : columns[kind];
    return kind === undefined || column === undefined ? [] : selectRows(database, `SELECT * FROM ${table} WHERE ${column}=?`, key.slice(kind.length + 1));
  };
}

function byRunReference(table: RunReferenceSource): Dependents {
  const join = currentRowKey(table).map((column, index) => `source.${column}=json_extract(reference.row_key,'$[${String(index)}]')`).join(" AND ");
  return (database, key) => key.startsWith("run:")
    ? selectRows(database, `SELECT source.* FROM ${RUN_REFERENCES_TABLE} AS reference JOIN ${table} AS source ON ${join} WHERE reference.run_id=? AND reference.table_name='${table}'`, key.slice(4))
    : [];
}

function tableDependents(database: DatabaseSync, table: AuthorityTableName, key: DependencyKey): readonly StoredRow[] {
  switch (table) {
    case "command_audits": return [...byColumn(table, { command: "command_id" })(database, key), ...byRunReference(table)(database, key)];
    case "write_intents": return [...byColumn(table, { run: "run_id", intent: "id" })(database, key), ...byRunReference(table)(database, key)];
    case "assistant_actions": return byColumn(table, { chat: "chat_id" })(database, key);
    case "assistant_chains": return byColumn(table, { chain: "id", conversation: "conversation_id" })(database, key);
    case "assistant_chain_steps": return byColumn(table, { chain: "chain_id", proposal: "proposal_id", "session-claim": "session_claim_id" })(database, key);
    case "assistant_messages": return byColumn(table, { watch: "id" })(database, key);
    case "assistant_run_watches": return byColumn(table, { conversation: "conversation_id", watch: "id" })(database, key);
    case "run_results": case "run_receipts": case "run_evidence": case "run_search": return byColumn(table, { run: "run_id" })(database, key);
    default: return [];
  }
}

function withAncestorRuns(database: DatabaseSync, runs: Set<string>): void {
  const pending = [...runs];
  for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
    const parent = z.object({ parent_id: z.string().nullable() }).optional().parse(database.prepare("SELECT parent_id FROM runs WHERE id=?").get(id))?.parent_id;
    if (parent != null && !runs.has(parent)) { runs.add(parent); pending.push(parent); }
  }
}

const SourceKeySchema = z.tuple([RunReferenceSourceSchema, z.string()]);
const RunIdRowsSchema = z.array(z.object({ run_id: z.string() }));

function sourceRowRuns(database: DatabaseSync, table: RunReferenceSource, rowKey: string): readonly string[] {
  const stored = RunIdRowsSchema.parse(database.prepare(`SELECT run_id FROM ${RUN_REFERENCES_TABLE} WHERE table_name=? AND row_key=? ORDER BY run_id`).all(table, rowKey));
  const members = z.array(z.union([z.string(), z.number()])).parse(JSON.parse(rowKey));
  const expected = RunIdRowsSchema.parse(database.prepare(`SELECT DISTINCT run_id FROM (${expectedRunReferences(table, sourceRowWhere(table))}) ORDER BY run_id`)
    .all(...RUN_REFERENCE_SOURCES[table].flatMap(() => members)));
  if (canonicalJsonStringify(stored) !== canonicalJsonStringify(expected)) throw new Error(`run-references-mismatch: ${table} ${rowKey}`);
  return stored.map(({ run_id }) => run_id);
}

export function readAuthorityChanges(database: DatabaseSync, after: number, limit = -1): readonly ChangeEntry[] {
  return z.array(ChangeEntrySchema).parse(database.prepare(`SELECT seq,table_name,row_key,op,keys_json FROM ${CHANGE_LOG_TABLE} WHERE seq>? ORDER BY seq LIMIT ?`).all(after, limit));
}

export function readSingletonImage(database: DatabaseSync): SingletonImage {
  return SingletonImageSchema.parse(database.prepare("SELECT search_state,search_generation,profile_id FROM database_states WHERE id=1").get());
}

export function changeLogHighWater(database: DatabaseSync): number {
  return z.object({ seq: z.number().int().nonnegative() }).optional().parse(database.prepare("SELECT seq FROM sqlite_sequence WHERE name=?").get(CHANGE_LOG_TABLE))?.seq ?? 0;
}

function authorityChangeClosure() {
  return { keys: new Set<DependencyKey>(), rows: new Map<string, { table: AuthorityTableName; rowKey: ChangeEntry["rowKey"] }>(), searchRuns: new Set<string>(),
    workbooks: { payloadDigests: new Set<string>(), runVersionIds: new Set<string>() } };
}

function includeAuthorityChange(closure: ReturnType<typeof authorityChangeClosure>, entry: ChangeEntry): void {
  const { table, rowKey } = entry;
  if (table === "run_search") closure.searchRuns.add(String(rowKey[0]));
  for (const key of entry.keys) {
    closure.keys.add(key);
    if (key.startsWith("payload:")) closure.workbooks.payloadDigests.add(key.slice(8));
    if (key.startsWith("version:")) closure.workbooks.runVersionIds.add(key.slice(8));
  }
  if (table === "workbook_payloads") closure.workbooks.payloadDigests.add(String(rowKey[0]));
  if (table === "workbook_run_versions" && entry.op !== "delete") closure.workbooks.runVersionIds.add(String(rowKey[0]));
  const owner = ASSISTANT_CHAIN_OWNERS.find(([name]) => name === table);
  if (owner !== undefined) closure.keys.add(`${owner[1]}:${z.string().min(1).parse(rowKey[0])}`);
  if (table === "assistant_messages" || table === "assistant_run_watches") closure.keys.add(`watch:${z.string().min(1).parse(rowKey[0])}`);
  if (entry.op !== "delete" && table !== RUN_REFERENCES_TABLE && validatedRowByRow(table)) {
    closure.rows.set(`${table}:${JSON.stringify(rowKey)}`, { table, rowKey });
  }
}

export const CHANGE_LOG_PAGE_ENTRIES = 1_000;

function readAuthorityChangePages(database: DatabaseSync, after: number, high: number, observe?: (entry: ChangeEntry) => void) {
  const tail = z.strictObject({ first: z.number().nullable(), last: z.number().nullable() }).parse(database.prepare(`SELECT
    (SELECT seq FROM ${CHANGE_LOG_TABLE} WHERE seq>? ORDER BY seq LIMIT 1) AS first,
    (SELECT seq FROM ${CHANGE_LOG_TABLE} WHERE seq>? ORDER BY seq DESC LIMIT 1) AS last`).get(after, after));
  if (high < after || (high === after ? tail.first !== null : tail.first !== after + 1 || tail.last !== high)) return undefined;

  const closures = [authorityChangeClosure()];
  let cursor = after;
  while (cursor < high) {
    const page = readAuthorityChanges(database, cursor, CHANGE_LOG_PAGE_ENTRIES);
    if (page.length !== Math.min(high - cursor, CHANGE_LOG_PAGE_ENTRIES)) return undefined;
    const closure = cursor === after ? closures[0] : authorityChangeClosure();
    if (closure !== closures[0]) closures.push(closure);
    for (const entry of page) {
      if (entry.seq !== cursor + 1) return undefined;
      includeAuthorityChange(closure, entry);
      observe?.(entry);
      cursor = entry.seq;
    }
  }
  return closures;
}

export const CHANGE_LOG_RETAINED_ENTRIES = 10_000;
export const CHANGE_LOG_PRUNE_INTERVAL_MS = 60_000;

export type ChangeLogReader = { cursor: number; dataVersion: number; schemaCookie: number; singleton: SingletonImage; wholeStore: boolean;
  failed: "authority" | "projection-only" | undefined; settled: Readonly<{ cursor: number; dataVersion: number }> | undefined };

export function changeLogBaseline(database: DatabaseSync): ChangeLogReader {
  return { cursor: changeLogHighWater(database), dataVersion: readIntPragma(database, "data_version"),
    schemaCookie: readIntPragma(database, "schema_version"), singleton: readSingletonImage(database),
    wholeStore: false, failed: undefined, settled: undefined };
}

function unexplainedPeerWrite(reader: ChangeLogReader, high: number, observed: number) {
  return high === reader.cursor && observed !== reader.dataVersion;
}

type AdmissionCheck = Readonly<{ singletonKeys: readonly DependencyKey[]; search: "all" | "progress" | "none"; interrupt: () => void }>;
type Admission = Readonly<{ search: AdmissionCheck["search"]; observed: number; observe?: (entry: ChangeEntry) => void; interrupt: () => void }>;

export function admitChanges(database: DatabaseSync, reader: ChangeLogReader, search: "all" | "progress" | "none", observed: number,
  observe?: (entry: ChangeEntry) => void) {
  return admitChangesInterruptibly(database, reader, { search, observed, observe, interrupt: () => undefined });
}

export function admitChangesInterruptibly(database: DatabaseSync, reader: ChangeLogReader, { search, observed, observe, interrupt }: Admission) {
  const stop = noteInterruption(interrupt);
  const cookie = readIntPragma(database, "schema_version"), schemaMoved = cookie !== reader.schemaCookie;
  const high = changeLogHighWater(database);
  if (schemaMoved || unexplainedPeerWrite(reader, high, observed)) reader.wholeStore = true;
  const closures = reader.wholeStore ? undefined : readAuthorityChangePages(database, reader.cursor, high, observe);
  if (closures === undefined) reader.wholeStore = true;
  const singleton = readSingletonImage(database);
  const check = closures === undefined
    ? (value: typeof search) => { validateAuthorityStore(database, value); }
    : (value: typeof search) => { validateAuthorityChangePages(database, closures, { singletonKeys: singletonChangeKeys(reader.singleton, singleton), search: value, interrupt: stop }); };
  try { check(search); }
  catch (error) {
    if (isAdmissionInterruption(error)) throw error;
    reader.failed = "authority";
    if (search !== "none" && refusalOf(() => { check("none"); }) === undefined) reader.failed = "projection-only";
    throw error;
  }
  if (schemaMoved) {
    try { assertNativeSchema(database, CURRENT_AUTHORITY_SCHEMA_VERSION); }
    catch (error) { reader.failed = "authority"; throw error; }
    reader.schemaCookie = cookie;
  }
  if (search === "none") {
    if (reader.failed === "authority") reader.failed = "projection-only";
    reader.settled = { cursor: high, dataVersion: observed };
    return;
  }
  if (search === "progress") return;
  Object.assign(reader, { cursor: high, dataVersion: observed, singleton, wholeStore: false, failed: undefined, settled: undefined });
  return closures !== undefined;
}

export type AuthorityChangeRoute = "scoped" | "whole";

export function validateAuthorityChanges(database: DatabaseSync, entries: readonly ChangeEntry[], singletonKeys: readonly DependencyKey[],
  search: "all" | "progress" | "none" = "all"): AuthorityChangeRoute {
  const pages = Array.from({ length: Math.max(1, Math.ceil(entries.length / CHANGE_LOG_PAGE_ENTRIES)) }, (_, page) => {
    const closure = authorityChangeClosure();
    for (const entry of entries.slice(page * CHANGE_LOG_PAGE_ENTRIES, (page + 1) * CHANGE_LOG_PAGE_ENTRIES)) includeAuthorityChange(closure, entry);
    return closure;
  });
  return validateAuthorityChangePages(database, pages, { singletonKeys, search, interrupt: () => undefined });
}

function validateAuthorityChangePages(database: DatabaseSync, pages: readonly ReturnType<typeof authorityChangeClosure>[],
  check: AdmissionCheck): AuthorityChangeRoute {
  const searchRuns = new Set(pages.flatMap(page => [...page.searchRuns]));
  return pages.some(page => validateAuthorityChangeClosure(database, { ...page, searchRuns }, check) === "whole") ? "whole" : "scoped";
}

function validateAuthorityChangeClosure(database: DatabaseSync, closure: ReturnType<typeof authorityChangeClosure>,
  check: AdmissionCheck): AuthorityChangeRoute {
  return withoutNativeRecordReadMemo(() => validateStoredChanges(database, closure, check));
}

type ChangedRow = Readonly<{ table: AuthorityTableName; row: StoredRow }>;

function closureUnits(database: DatabaseSync, changed: readonly ChangedRow[], keys: ReadonlySet<DependencyKey>,
  interrupt: () => void): ReadonlyMap<AuthorityTableName, ReadonlyMap<string, StoredRow>> {
  const units = new Map<AuthorityTableName, Map<string, StoredRow>>();
  const addUnit = (table: AuthorityTableName, row: StoredRow) => {
    const rows = units.get(table) ?? new Map<string, StoredRow>();
    units.set(table, rows.set(canonicalJsonStringify(currentRowKey(table).map(column => row[column])), row));
  };
  const singleton = database.prepare("SELECT * FROM database_states WHERE id=1").get();
  if (singleton === undefined) throw new Error("authority-singleton-missing");
  addUnit("database_states", singleton);
  for (const { table, row } of changed) addUnit(table, row);
  for (const key of keys) {
    interrupt();
    for (const table of AuthorityTableNameSchema.options) {
      if (validatedRowByRow(table)) for (const row of tableDependents(database, table, key)) addUnit(table, row);
    }
  }
  return units;
}

function validateStoredChanges(database: DatabaseSync, closure: ReturnType<typeof authorityChangeClosure>,
  { singletonKeys, search, interrupt }: AdmissionCheck): AuthorityChangeRoute {
  interrupt();
  const keys = new Set<DependencyKey>([...closure.keys, ...singletonKeys]);
  const searchReady = z.object({ search_state: z.string() }).parse(database.prepare("SELECT search_state FROM database_states WHERE id=1").get()).search_state === "ready";
  if (keys.has("profile") || (keys.has("search-publication") && searchReady)) {
    validateAuthorityStore(database, search);
    return "whole";
  }
  const context = storedRowContext(database, CURRENT_AUTHORITY_SCHEMA_VERSION);
  const ofKind = (kind: string) => new Set([...keys].flatMap(key => key.startsWith(`${kind}:`) ? [key.slice(kind.length + 1)] : []));
  const runs = ofKind("run");
  for (const source of ofKind("source")) {
    const [table, rowKey] = SourceKeySchema.parse(JSON.parse(source));
    for (const run of sourceRowRuns(database, table, rowKey)) runs.add(run);
  }
  for (const item of ofKind("item")) {
    const [workflow, itemId] = z.tuple([z.string(), z.string()]).parse(JSON.parse(item));
    for (const { id } of z.array(z.object({ id: z.string() })).parse(database.prepare("SELECT id FROM runs WHERE workflow=? AND item_id=?").all(workflow, itemId))) runs.add(id);
  }
  withAncestorRuns(database, runs);
  interrupt();
  for (const run of runs) keys.add(`run:${run}`);
  const changed: ChangedRow[] = [];
  for (const { table, rowKey } of closure.rows.values()) {
    const current = database.prepare(`SELECT * FROM ${table} WHERE ${currentRowKey(table).map(column => `${column}=?`).join(" AND ")}`).get(...rowKey);
    if (current !== undefined) changed.push({ table, row: current });
  }
  for (const [table, rows] of closureUnits(database, changed, keys, interrupt)) {
    if (table === "run_search" && (search !== "all" || !searchReady)) continue;
    for (const row of rows.values()) {
      interrupt();
      validateStoredRow(context, table, row);
    }
  }
  interrupt();
  validateAuthorityFamilies(context, true, new Set([...ofKind("family")].map(family => z.enum(["workbook", "assistant-preference", "settings"]).parse(family))), closure.workbooks);
  const violations = invariantViolations(database, { run: runs, worker: ofKind("worker"), snapshot: ofKind("snapshot"), intent: ofKind("intent"), command: ofKind("command") });
  if (violations.length > 0) throw new Error("current composite authority is invalid");
  if (search === "none") return "scoped";
  interrupt();
  const index = createRunSearchIndex(database);
  if (keys.has("search-publication")) index.validateCoverage();
  else index.validateCoverageOf(runs, closure.searchRuns);
  return "scoped";
}

export function validateAuthorityStore(database: DatabaseSync, search: "all" | "progress" | "none" = "all"): void {
  withoutNativeRecordReadMemo(() => {
    validateAuthorityRecordSchemas(database, search === "all");
    if (readIntPragma(database, "user_version") >= CHANGE_LOG_SCHEMA_VERSION) assertRunReferences(database);
    const violations = invariantViolations(database);
    if (violations.length > 0) throw new Error("current composite authority is invalid");
    if (search !== "none") createRunSearchIndex(database).validateCoverage();
  });
}
