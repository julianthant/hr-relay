import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import sqlite, { constants } from "node:sqlite";
import { installShutdownMutationObserver } from "../../../../support/helpers/backend/shutdown-mutation-observer.js";
import { checkSqliteIntegrity, normalizedNativeSchema } from "../../../../../src/backend/storage/sqlite/authority-inspection.js";
import { assertRunReferences } from "../../../../../src/backend/storage/sqlite/authority-stored-rows.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION, SQLITE_MIGRATIONS } from "../../../../../src/backend/storage/sqlite/migrations.js";
import { createRunSearchIndex } from "../../../../../src/backend/storage/sqlite/run-search-index.js";
import { RUN_SEARCH_FTS_MISMATCH_SQL } from "../../../../../src/backend/storage/sqlite/run-search-fts.js";
import { execMigrationStatement } from "../../../../../src/backend/storage/sqlite/worker-custody-migration.js";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

const Phase = { id: z.number().int().positive(), phase: z.enum(["start", "finish"]), status: z.enum(["pending", "returned", "threw"]) };
const Actions = z.array(z.strictObject({ action: z.number().int(), table: z.string().nullable(), column: z.string().nullable(), database: z.string().nullable() }));
const Sql = z.strictObject({ ...Phase, kind: z.literal("sql"), sql: z.string(), database: z.string().nullable(),
  connection: z.number().int().positive(), wal: z.strictObject({ before: z.string(), after: z.string().optional() }).optional(),
  method: z.enum(["exec", "prepare", "get", "all", "run", "iterate", "tag-get", "tag-all", "tag-run", "tag-iterate"]),
  mutations: Actions, transactions: Actions });
type SqlEvent = z.infer<typeof Sql>;
const File = z.strictObject({ ...Phase, kind: z.literal("file"), operation: z.enum(["open", "write", "replace"]), path: z.string(), bytes: z.string().optional() });
const Connection = z.strictObject({ kind: z.literal("connection"), connection: z.number().int().positive(),
  literalMemory: z.boolean(), database: z.string().nullable(), journalMode: z.string() });
const Event = z.union([Sql, File, Connection, z.strictObject({ kind: z.enum(["installed", "finalized", "interval-open", "interval-closed"]) })]);
const normalize = (sql: string) => sql.replace(/\s+/gu, " ").trim();

function readTrace(barrier: string, writer: "parent" | "helper") {
  const lines = readFileSync(join(barrier, writer + "-native-events"), "utf8").trim().split("\n");
  const parsed = z.array(Event).safeParse(lines.map((line): unknown => JSON.parse(line)));
  assert.ok(parsed.success, "validated native shutdown trace");
  const events = parsed.data;
  assert.equal(events[0]?.kind, "installed", "observer installed before entry");
  assert.equal(events.at(-1)?.kind, "finalized", "observer retained through exit listeners");
  let sequence = 0;
  const starts = new Map<number, z.infer<typeof Sql> | z.infer<typeof File>>();
  for (const event of events) {
    if (!("phase" in event)) continue;
    if (event.phase === "start") {
      assert.equal(event.status, "pending");
      assert.ok(event.id > sequence, "ordered native attempts");
      sequence = event.id;
      assert.ok(!starts.has(event.id), "unique native attempt");
      starts.set(event.id, event);
    } else {
      const start = starts.get(event.id);
      assert.ok(start !== undefined, "native completion has an observed attempt");
      starts.delete(event.id);
      const stable = (value: z.infer<typeof Sql> | z.infer<typeof File>) => value.kind === "sql"
        ? { kind: value.kind, method: value.method, sql: value.sql, database: value.database, connection: value.connection }
        : { kind: value.kind, operation: value.operation, path: value.path, bytes: value.bytes };
      assert.ok(isDeepStrictEqual(stable(start), stable(event)), "native completion matches its attempt");
      assert.equal(event.status, "returned", "no failed native execution or publication attempt");
    }
  }
  assert.equal(starts.size, 0, "no unfinished native attempts");
  return events;
}

export function assertShutdownNativeEvidence(barrier: string, held: boolean, publications: string[], paths: readonly [string, string, string]) {
  assertHelperTrace(barrier, paths[2]);
  const parent = readTrace(barrier, "parent");
  if (!held) assert.equal(publications.length, 3, "three authenticated publication images");
  assert.equal(parent.filter(event => event.kind === "interval-open").length, 1);
  assert.equal(parent.filter(event => event.kind === "interval-closed").length, 1);
  assert.equal(parent[1]?.kind, "interval-open", "trace begins at the original SIGINT baseline");
  assert.equal(parent.at(-2)?.kind, "interval-closed", "trace ends after the helper-close snapshot");
  const writes = parent.filter(event => event.kind === "sql" && event.phase === "finish" && event.mutations.length > 0);
  assert.ok(writes.every(event => event.kind === "sql" && event.database === paths[2]), "only the owned authority database is mutated");
  const expected = held ? [] : [
    "INSERT INTO commands(id,family,actor_id,parent_id,target_id,request_digest,request_json,state,outcome_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?, ?,NULL,?,?)",
    "INSERT INTO command_audits (id, command_id, code, payload_json, created_at) VALUES (?, ?, ?, ?, ?)",
    "UPDATE commands SET state=?,outcome_json=?,updated_at=? WHERE id=? AND outcome_json IS NULL",
    "UPDATE database_states SET authority_generation=authority_generation+1,updated_at=?,search_state='invalid',search_generation=NULL WHERE id=1",
    "UPDATE database_states SET search_generation=?,search_state=? WHERE id=1",
    "DELETE FROM search_dirty; DELETE FROM search_ocr_dirty",
  ];
  assert.ok(isDeepStrictEqual(writes.map(event => event.kind === "sql" ? normalize(event.sql) : "unexpected"), expected),
    "exact native parent mutation executions, including cached statements and failed attempts");
  assert.equal(parent.filter(event => event.kind === "sql" && event.phase === "finish" && normalize(event.sql) === "BEGIN IMMEDIATE").length, 1,
    "one real outer parent write transaction");
  const files = parent.filter(event => event.kind === "file" && event.phase === "finish");
  const stages = files.filter(event => event.kind === "file" && event.operation === "write");
  assert.ok(isDeepStrictEqual(stages.map(event => event.kind === "file" ? event.bytes : undefined), held ? [] : publications),
    "exact canonical role-authenticated pending pin, witness and settled pin bytes");
  const replacements = files.filter(event => event.kind === "file" && event.operation === "replace");
  assert.ok(isDeepStrictEqual(replacements.map(event => event.kind === "file" ? event.path : undefined),
    held ? [] : [paths[0], paths[1], paths[0]]), "exact witness publication targets");
  const opens = files.filter(event => event.kind === "file" && event.operation === "open");
  const stagePaths = stages.flatMap(event => event.kind === "file" ? [event.path] : []);
  const openPaths = opens.flatMap(event => event.kind === "file" ? [event.path] : []);
  assert.ok(stagePaths.every(path => /^\.stopped-store\.[0-9a-f-]{36}\.tmp$/u.test(basename(path))), "private witness staging only");
  assert.ok(isDeepStrictEqual(stagePaths.map(path => dirname(path)), held ? [] : [dirname(paths[0]), dirname(paths[1]), dirname(paths[0])]),
    "stages belong to the exact owned publication roots");
  assert.equal(new Set(stagePaths).size, stages.length, "fresh stage for each publication");
  assert.equal(new Set(openPaths).size, opens.length, "one open attempt per observed stage");
  assert.ok(openPaths.every(path => stagePaths.includes(path)), "every writable stage open belongs to an exact publication");
  if (process.platform === "win32") assert.equal(opens.length, stages.length, "explicit Windows descriptor staging");
  const order = parent.flatMap(event => {
    if (event.kind === "file" && event.phase === "finish" && event.operation !== "open") return [event.operation];
    if (event.kind === "sql" && event.phase === "finish" && normalize(event.sql) === "COMMIT") return ["commit"];
    return [];
  });
  const firstStage = order.indexOf("write"), lastStage = order.lastIndexOf("replace");
  if (!held) assert.ok(isDeepStrictEqual(order.slice(firstStage, lastStage + 1),
    ["write", "replace", "commit", "write", "replace", "write", "replace"]), "pending pin precedes commit and witness settlement");
}

function signature({ method, phase, sql, mutations, transactions }: SqlEvent) {
  return { method, phase, sql, mutations, transactions };
}

type Trace = ReturnType<typeof readTrace>;
type Signature = ReturnType<typeof signature>;

function inspectionAction(event: SqlEvent) {
  return event.mutations.length > 0 || event.sql === "PRAGMA quick_check(1)" || event.sql === "PRAGMA foreign_key_check";
}

function startupControl() {
  const directory = mkdtempSync(join(tmpdir(), "relay-shutdown-reference-"));
  try {
    const path = join(directory, "control.db");
    {
      using seed = new sqlite.DatabaseSync(path);
      seed.exec("BEGIN");
      for (const migration of SQLITE_MIGRATIONS) {
        for (const statement of migration.statements) execMigrationStatement(seed, statement);
      }
      seed.exec(`PRAGMA user_version = ${String(CURRENT_AUTHORITY_SCHEMA_VERSION)}; COMMIT`);
    }
    const events: SqlEvent[] = [];
    using _observer = installShutdownMutationObserver(sqlite, event => {
      if (event.kind === "sql") events.push(Sql.parse(event));
    });
    {
      using database = new sqlite.DatabaseSync(":memory:");
      for (const migration of SQLITE_MIGRATIONS) {
        for (const statement of migration.statements) execMigrationStatement(database, statement);
      }
      normalizedNativeSchema(database);
    }
    const replay = events.splice(0);
    assert.ok(replay.every(event => event.database === null && !event.transactions.length
      && event.mutations.every(item => item.action !== constants.SQLITE_ATTACH && item.action !== constants.SQLITE_DETACH)),
    "isolated reference has no transaction or attachment");
    using control = new sqlite.DatabaseSync(path, { readOnly: true });
    const image = () => [normalizedNativeSchema(control), control.prepare("SELECT total_changes() AS changes").get()];
    const before = image();
    control.exec("BEGIN");
    checkSqliteIntegrity(control);
    assertRunReferences(control);
    control.prepare(RUN_SEARCH_FTS_MISMATCH_SQL).get();
    control.prepare("SELECT count(*) AS count FROM artifacts f,json_each(f.payload_json,'$.updates') u WHERE f.kind='generated' AND json_extract(u.value,'$.record.state')='pending'").get();
    const inspection = events.splice(0).filter(inspectionAction).map(signature);
    control.exec("COMMIT");
    createRunSearchIndex(control).installTracking();
    assert.ok(isDeepStrictEqual(before, image()), "read-only reference preserves main schema and changes");
    const tracking = events.filter(inspectionAction).map(signature);
    assert.ok(inspection.length > 0 && tracking.length > 0, "reference requires both inspection and tracking");
    assert.ok([...inspection, ...tracking].every(event => !event.mutations.some(item => item.action === constants.SQLITE_PRAGMA)),
      "read-only control cannot authorize writable pragmas");
    return { replay: replay.map(signature), inspection, tracking };
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

function databaseLocation(database: string | null, owned: string) {
  return database === owned ? "owned" : database === null ? "unlocated" : "foreign";
}

function counts(events: SqlEvent[], owned: string) {
  const totals = new Map<string, number>();
  for (const event of events) {
    const location = databaseLocation(event.database, owned);
    for (const item of [...event.mutations, ...event.transactions]) {
      const schema = item.database === "main" || item.database === "temp" ? item.database : item.database === null ? "none" : "other";
      const action = [constants.SQLITE_INSERT, constants.SQLITE_UPDATE, constants.SQLITE_DELETE, constants.SQLITE_PRAGMA,
        constants.SQLITE_ATTACH, constants.SQLITE_TRANSACTION, constants.SQLITE_CREATE_TEMP_TRIGGER].includes(item.action) ? String(item.action) : "other";
      const key = [event.phase, location, schema, action].join("/");
      totals.set(key, (totals.get(key) ?? 0) + 1);
    }
  }
  return JSON.stringify(Object.fromEntries(totals));
}

function assertHelperTrace(barrier: string, owned: string) {
  const helper = readTrace(barrier, "helper");
  assert.equal(helper.filter(event => event.kind === "file").length, 0, "no helper authority mutation or witness attempt through exit");
  const closure: unknown = JSON.parse(readFileSync(join(barrier, "admission-closed"), "utf8"));
  const response = z.tuple([z.literal("request-admission"), z.union([z.literal("ready"),
    z.strictObject({ kind: z.literal("failed"), stage: z.literal("profile-registry"), registryRefusal: z.literal("observation-changed") })])]);
  assert.ok(typeof closure === "object" && closure !== null && "received" in closure, "helper admission evidence required");
  const received = response.safeParse(closure.received);
  assert.ok(received.success, "helper admission outcome required");
  if (received.data[1] !== "ready") {
    assert.equal(helper.length, 2, "helper refusal precedes all native opens and attempts");
    return;
  }
  assertColdOpen(helper, owned);
}

function maskedOpens(opens: z.infer<typeof Connection>[], owned: string) {
  return opens.map(({ database, literalMemory, journalMode }, index) => {
    const mode = ["wal", "memory", "delete", "truncate", "persist", "off"].includes(journalMode) ? journalMode : "other";
    return [index + 1, databaseLocation(database, owned), literalMemory, mode].join("/");
  }).join(" ");
}

function assertColdOpen(helper: Trace, owned: string) {
  const opens = helper.filter(event => event.kind === "connection");
  const [authority, memory] = opens;
  const valid = opens.length === 2 && authority?.database === owned && !authority.literalMemory && authority.journalMode === "wal"
    && memory?.literalMemory && memory.database === null && memory.journalMode === "memory" && memory.connection !== authority.connection;
  assert.ok(valid, valid ? undefined : "helper isolated replay requires exactly one owned WAL and one literal memory open " + maskedOpens(opens, owned));
  const sql = helper.filter(event => event.kind === "sql");
  const replay = sql.filter(event => event.connection === memory.connection);
  const file = sql.filter(event => event.connection === authority.connection);
  assert.ok(file.length + replay.length === sql.length && file.every(event => event.database === owned)
    && replay.every(event => event.database === null), "helper native operations belong to observed opens");
  assert.ok(helper[1] === authority, "helper authority opens before execution");
  const expected = startupControl();
  const span = assertReplay(helper, replay, owned, expected.replay);
  assertOwnedStartup(file, owned, expected, span);
}

type Span = { first: number; last: number };

function assertReplay(helper: Trace, replay: SqlEvent[], owned: string, expected: Signature[]): Span {
  const [first] = replay, last = replay.at(-1);
  const [authority, memory] = helper.filter(event => event.kind === "connection");
  assert.ok(authority !== undefined && memory !== undefined, "helper opens required");
  const prior = helper[helper.indexOf(memory) - 1];
  assert.ok(first !== undefined && last !== undefined && prior?.kind === "sql" && prior.phase === "finish"
    && prior.connection === authority.connection && prior.sql === expected.at(-1)?.sql && prior.method === "all"
    && helper.indexOf(first) === helper.indexOf(memory) + 1 && helper.indexOf(last) - helper.indexOf(first) + 1 === replay.length
    && isDeepStrictEqual(replay.map(signature), expected), "helper isolated replay differs from current migrations " + counts(replay, owned));
  return { first: first.id, last: last.id };
}

function pragma(sql: string, table: string, column: string) {
  return { method: "exec", phase: "finish", sql, mutations: [{ action: constants.SQLITE_PRAGMA, table, column, database: null }] };
}

function assertPragmas(file: SqlEvent[], owned: string) {
  const actions = file.filter(event => event.mutations.some(item => item.action === constants.SQLITE_PRAGMA));
  const expected = [
    pragma("PRAGMA foreign_keys = ON", "foreign_keys", "ON"),
    pragma("PRAGMA secure_delete = ON", "secure_delete", "ON"),
    pragma("PRAGMA journal_mode = WAL", "journal_mode", "WAL"),
    pragma("PRAGMA synchronous = FULL", "synchronous", "FULL"),
    pragma("PRAGMA journal_size_limit = 8388608", "journal_size_limit", "8388608"),
    pragma("PRAGMA busy_timeout = 5000", "busy_timeout", "5000"),
    pragma("PRAGMA wal_autocheckpoint=0", "wal_autocheckpoint", "0"),
  ];
  if (file.some(event => event.transactions.length > 0 && event.sql === "PRAGMA busy_timeout=0; BEGIN")) {
    expected.push(pragma("PRAGMA busy_timeout=0; BEGIN", "busy_timeout", "0"));
  }
  const observed = actions.map(({ method, phase, sql, mutations }) => ({ method, phase, sql, mutations }));
  assert.ok(isDeepStrictEqual(observed, expected), "no helper authority mutation outside exact pragma custody " + counts(actions, owned));
  return actions;
}

function assertOwnedStartup(file: SqlEvent[], owned: string, expected: ReturnType<typeof startupControl>, span: Span) {
  const configurations = file.filter(event => event.phase === "finish" && event.sql === "PRAGMA journal_mode = WAL");
  const [wal] = configurations;
  assert.ok(configurations.length === 1 && wal?.method === "exec" && wal.wal?.before === "wal" && wal.wal.after === "wal"
    && wal.mutations.length === 1 && wal.mutations[0]?.action === constants.SQLITE_PRAGMA
    && wal.mutations[0].table === "journal_mode" && wal.mutations[0].column === "WAL", "helper authority-open WAL mode remains unchanged");
  const pragmas = assertPragmas(file, owned);
  const residual = file.filter(event => inspectionAction(event) && !pragmas.includes(event));
  assert.ok(isDeepStrictEqual(residual.map(signature), [...expected.inspection, ...expected.tracking]),
    "no helper authority mutation or witness attempt through exit " + counts(residual, owned));
  const { begin, commit, closing } = assertTransactions(file, wal, span);
  const inspection = residual.slice(0, expected.inspection.length), tracking = residual.slice(expected.inspection.length);
  assert.ok(pragmas.every(event => event.id < begin.id || event === closing)
    && inspection.every(event => span.last < event.id && event.id < commit.id)
    && tracking.every(event => commit.id < event.id && (closing === undefined || event.id < closing.id)),
  "helper startup order requires custody, replay, inspection, commit, tracking then optional closing");
}

function assertTransactions(file: SqlEvent[], wal: SqlEvent, { first, last }: Span) {
  const transactions = file.filter(event => event.transactions.length > 0);
  const [begin, commit, closing] = transactions;
  const statements = ["BEGIN", "COMMIT", "PRAGMA busy_timeout=0; BEGIN", "ROLLBACK"];
  assert.ok((transactions.length === 2 || transactions.length === 4) && begin !== undefined && commit !== undefined
    && wal.id < begin.id && begin.id < first && last < commit.id && transactions.every((event, index) => event.method === "exec"
      && event.phase === "finish" && event.sql === statements[index] && event.transactions.length === 1
      && event.transactions[0]?.action === constants.SQLITE_TRANSACTION), "no helper outer write transaction attempt");
  assert.equal(file.filter(event => /(?:^|;)\s*BEGIN\s+(?:IMMEDIATE|EXCLUSIVE)\b/iu.test(event.sql)).length,
    0, "no helper outer write transaction attempt");
  return { begin, commit, closing };
}
