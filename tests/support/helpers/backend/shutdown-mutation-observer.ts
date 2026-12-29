import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename } from "node:path";
import type { DatabaseSync, StatementSync, SQLTagStore } from "node:sqlite";

type SQLite = typeof import("node:sqlite");
type Mutation = { action: number; table: string | null; column: string | null; database: string | null };
type Phase = { id: number; phase: "start" | "finish"; status: "pending" | "returned" | "threw" };
type Authorization = { mutations: Mutation[]; transactions: Mutation[] };
type Method = "exec" | "prepare" | "get" | "all" | "run" | "iterate" | "tag-get" | "tag-all" | "tag-run" | "tag-iterate";
type SqlDetails = Authorization & { kind: "sql"; method: Method; sql: string; database: string | null; connection: number;
  wal?: { before: string; after?: string } };
type FileDetails = { kind: "file"; operation: "open" | "write" | "replace"; path: string; bytes?: string };
type Details = SqlDetails | FileDetails;
export type ShutdownMutationEvent = { kind: "installed" | "finalized" }
  | { kind: "close"; connection: number }
  | { kind: "connection"; connection: number; readOnly: boolean; literalMemory: boolean; database: string | null; journalMode: string } | (Phase & Details);
type Authorizer = Parameters<DatabaseSync["setAuthorizer"]>[0];
type State = { sqlite: SQLite; record(event: ShutdownMutationEvent): void; restores: (() => void)[]; sequence: number;
  statements: WeakMap<StatementSync, Authorization & { database: DatabaseSync }>; descriptors: Map<number, string>;
  authorizers: WeakMap<DatabaseSync, Authorizer>; connections: WeakMap<DatabaseSync, number>;
  authorize: DatabaseSync["setAuthorizer"]; readMode(database: DatabaseSync): string };

function readPragma(name: string | null, value: string | null) {
  if (name === "quick_check" && value === "1") return true;
  return value === null && ["application_id", "user_version", "schema_version", "journal_mode", "data_version", "foreign_keys",
    "foreign_key_check", "synchronous", "busy_timeout", "page_count", "page_size", "freelist_count", "query_only", "wal_autocheckpoint"].includes(name ?? "");
}

function observeAuthorization<Result>(state: State, database: DatabaseSync, run: () => Result, { mutations, transactions }: Authorization): Result {
  const { constants } = state.sqlite;
  const previous = state.authorizers.get(database) ?? null;
  const authorize: NonNullable<Authorizer> = previous ?? (() => constants.SQLITE_OK);
  state.authorize.call(database, new Proxy(authorize, {
    apply(target, _receiver: unknown, args: Parameters<typeof authorize>) {
      const [action, table, column, source] = args;
      const read = [constants.SQLITE_READ, constants.SQLITE_SELECT, constants.SQLITE_FUNCTION,
        constants.SQLITE_RECURSIVE, constants.SQLITE_TRANSACTION, constants.SQLITE_SAVEPOINT].includes(action);
      if (action === constants.SQLITE_TRANSACTION || action === constants.SQLITE_SAVEPOINT) transactions.push({ action, table, column, database: source });
      if (!read && (action !== constants.SQLITE_PRAGMA || !readPragma(table, column))) mutations.push({ action, table, column, database: source });
      return target(...args);
    },
  }));
  try { return run(); }
  finally { state.authorize.call(database, previous); }
}

function installConnections(state: State, close: DatabaseSync["close"]) {
  const { sqlite } = state;
  const { DatabaseSync } = sqlite;
  let sequence = 0;
  patch(state, sqlite, "DatabaseSync", new Proxy(DatabaseSync, {
    construct(target, args: ConstructorParameters<typeof DatabaseSync>, receiver: typeof DatabaseSync) {
      const database = Reflect.construct(target, args, receiver);
      const connection = ++sequence;
      state.connections.set(database, connection);
      state.record({ kind: "connection", connection, readOnly: args[1]?.readOnly === true,
        literalMemory: args[0] === ":memory:", database: database.location(), journalMode: state.readMode(database) });
      return database;
    },
  }));
  patch(state, DatabaseSync.prototype, "close", function(this: DatabaseSync, ...args: Parameters<typeof close>) {
    const connection = state.connections.get(this);
    Reflect.apply(close, this, args);
    if (connection !== undefined) state.record({ kind: "close", connection });
  });
  patch(state, DatabaseSync.prototype, "setAuthorizer", function(this: DatabaseSync, ...args: [Authorizer]) {
    connectionOf(state, this);
    const result: unknown = Reflect.apply(state.authorize, this, args);
    state.authorizers.set(this, args[0]);
    return result;
  });
}

function connectionOf(state: State, database: DatabaseSync) {
  const connection = state.connections.get(database);
  if (connection === undefined) throw new Error("shutdown-observer-install-before-connections-required");
  return connection;
}

function witnessPath(path: unknown): path is string {
  return typeof path === "string" && /^(?:\.stopped-store\..*\.tmp|stopped-store-.*\.(?:pin|json))$/u.test(basename(path));
}

function iterable(value: unknown): value is Iterable<unknown> {
  return typeof value === "object" && value !== null && Symbol.iterator in value && typeof value[Symbol.iterator] === "function";
}

function patch(state: State, target: object, name: string, replacement: unknown) {
  const descriptor = Object.getOwnPropertyDescriptor(target, name);
  if (descriptor === undefined && !Reflect.has(target, name)) throw new Error("shutdown-observer-native-method-missing");
  Object.defineProperty(target, name, { ...(descriptor ?? { configurable: true, writable: true }), value: replacement });
  state.restores.push(() => {
    if (descriptor === undefined) Reflect.deleteProperty(target, name);
    else Object.defineProperty(target, name, descriptor);
  });
}

function attempt<Result>(state: State, event: Details, work: () => Result): Result {
  const id = ++state.sequence;
  const start = event.kind === "sql" ? { ...event, mutations: [...event.mutations], transactions: [...event.transactions] } : event;
  state.record({ ...start, id, phase: "start", status: "pending" });
  try {
    const result = work();
    state.record({ ...event, id, phase: "finish", status: "returned" });
    return result;
  } catch (error) {
    state.record({ ...event, id, phase: "finish", status: "threw" });
    throw error;
  }
}

function iterateAttempt(state: State, event: SqlDetails, work: () => unknown) {
  const id = ++state.sequence;
  state.record({ ...event, id, phase: "start", status: "pending" });
  let result: unknown;
  try { result = work(); }
  catch (error) {
    state.record({ ...event, id, phase: "finish", status: "threw" });
    throw error;
  }
  if (!iterable(result)) throw new Error("shutdown-observer-iterator-required");
  const iterator = result;
  return (function* () {
    let status: "returned" | "threw" = "returned";
    try { yield* iterator; }
    catch (error) {
      status = "threw";
      throw error;
    }
    finally { state.record({ ...event, id, phase: "finish", status }); }
  })();
}

function installSqlPreparation(state: State) {
  const { DatabaseSync } = state.sqlite;
  // eslint-disable-next-line @typescript-eslint/unbound-method -- forwards the native receiver.
  const prepare = DatabaseSync.prototype.prepare;
  patch(state, DatabaseSync.prototype, "prepare", function(this: DatabaseSync, ...args: Parameters<typeof prepare>) {
    connectionOf(state, this);
    const proof: Authorization = { mutations: [], transactions: [] };
    try {
      const statement = observeAuthorization(state, this, () => Reflect.apply(prepare, this, args), proof);
      state.statements.set(statement, { database: this, ...proof });
      if (proof.mutations.some(item => item.action === state.sqlite.constants.SQLITE_PRAGMA)) {
        return attempt(state, { kind: "sql", method: "prepare", sql: statement.sourceSQL, database: this.location(),
          connection: connectionOf(state, this), ...proof }, () => statement);
      }
      return statement;
    } catch (error) {
      const sql = args[0];
      if (typeof sql !== "string") throw new Error("shutdown-observer-sql-required", { cause: error });
      return attempt(state, { kind: "sql", method: "prepare", sql, database: this.location(), connection: connectionOf(state, this), ...proof }, () => { throw error; });
    }
  });
  // eslint-disable-next-line @typescript-eslint/unbound-method -- forwards the native receiver.
  const exec = DatabaseSync.prototype.exec;
  patch(state, DatabaseSync.prototype, "exec", function(this: DatabaseSync, ...args: Parameters<typeof exec>) {
    const sql = args[0];
    if (typeof sql !== "string") throw new Error("shutdown-observer-sql-required");
    const proof: Authorization = { mutations: [], transactions: [] };
    const event: SqlDetails = { kind: "sql", method: "exec", sql, database: this.location(), connection: connectionOf(state, this), ...proof };
    return attempt(state, event, () => {
      if (sql.replace(/\s+/gu, " ").trim() === "PRAGMA journal_mode = WAL") event.wal = { before: state.readMode(this) };
      const result: unknown = observeAuthorization(state, this, () => Reflect.apply(exec, this, args), proof);
      if (event.wal !== undefined) event.wal.after = state.readMode(this);
      return result;
    });
  });
}

function installStatementExecution(state: State) {
  const { StatementSync } = state.sqlite;
  for (const method of ["run", "get", "all", "iterate"] as const) {
    const execute = StatementSync.prototype[method];
    patch(state, StatementSync.prototype, method, function(this: StatementSync, ...args: unknown[]) {
      const proof = state.statements.get(this);
      if (proof === undefined) throw new Error("shutdown-observer-unobserved-statement");
      const event: SqlDetails = { ...proof, kind: "sql", method, sql: this.sourceSQL, database: proof.database.location(),
        connection: connectionOf(state, proof.database) };
      const run = (): unknown => Reflect.apply(execute, this, args);
      return method === "iterate" ? iterateAttempt(state, event, run) : attempt(state, event, run);
    });
  }
}

function tagStore(value: unknown): value is SQLTagStore {
  return typeof value === "object" && value !== null && ["run", "get", "all", "iterate"].every(key => typeof Reflect.get(value, key) === "function");
}

function installTaggedExecution(state: State) {
  const { DatabaseSync } = state.sqlite;
  using probe = new DatabaseSync(":memory:");
  const prototype: unknown = Reflect.getPrototypeOf(probe.createTagStore());
  if (!tagStore(prototype)) throw new Error("shutdown-observer-tag-prototype-required");
  for (const method of ["run", "get", "all", "iterate"] as const) {
    const execute = prototype[method];
    patch(state, prototype, method, function(this: SQLTagStore, ...args: unknown[]) {
      const template = args[0];
      if (!Array.isArray(template) || template.some(part => typeof part !== "string")) throw new Error("shutdown-observer-template-required");
      const sql = template.join("?");
      const statement = this.db.prepare(sql), proof = state.statements.get(statement);
      if (proof === undefined) throw new Error("shutdown-observer-unobserved-tag-statement");
      const event: SqlDetails = { ...proof, kind: "sql", method: `tag-${method}`, sql, database: this.db.location(), connection: connectionOf(state, this.db) };
      const run = (): unknown => Reflect.apply(execute, this, args);
      return method === "iterate" ? iterateAttempt(state, event, run) : attempt(state, event, run);
    });
  }
}

function installFileDescriptors(state: State) {
  const { openSync, closeSync } = fs;
  patch(state, fs, "openSync", function(...args: Parameters<typeof openSync>) {
    const [path, flags] = args;
    const write = typeof flags === "string" ? /[wa+]/u.test(flags) : typeof flags === "number" && (flags & 3) !== 0;
    const open = () => {
      const descriptor = Reflect.apply(openSync, fs, args);
      if (witnessPath(path)) state.descriptors.set(descriptor, path);
      return descriptor;
    };
    return witnessPath(path) && write ? attempt(state, { kind: "file", operation: "open", path }, open) : open();
  });
  patch(state, fs, "closeSync", function(...args: unknown[]) {
    const result: unknown = Reflect.apply(closeSync, fs, args);
    if (typeof args[0] === "number") state.descriptors.delete(args[0]);
    return result;
  });
}

function installFilePublications(state: State) {
  const { writeFileSync, renameSync } = fs;
  patch(state, fs, "writeFileSync", function(...args: unknown[]) {
    const path = typeof args[0] === "number" ? state.descriptors.get(args[0]) : args[0];
    const write = (): unknown => Reflect.apply(writeFileSync, fs, args);
    if (!witnessPath(path)) return write();
    const data = args[1];
    if (typeof data !== "string" && !(data instanceof Uint8Array)) throw new Error("shutdown-observer-bytes-required");
    const bytes = Buffer.from(data).toString("base64");
    return attempt(state, { kind: "file", operation: "write", path, bytes }, write);
  });
  patch(state, fs, "renameSync", function(...args: unknown[]) {
    const path = args[1];
    const rename = (): unknown => Reflect.apply(renameSync, fs, args);
    if (!witnessPath(path)) return rename();
    return attempt(state, { kind: "file", operation: "replace", path }, rename);
  });
}

export function installShutdownMutationObserver(sqlite: SQLite, record: (event: ShutdownMutationEvent) => void) {
  const { DatabaseSync, StatementSync } = sqlite;
  // eslint-disable-next-line @typescript-eslint/unbound-method -- forwards the native receiver.
  const { prepare, setAuthorizer, close } = DatabaseSync.prototype;
  // eslint-disable-next-line @typescript-eslint/unbound-method -- forwards the native receiver.
  const { get } = StatementSync.prototype;
  const state: State = { sqlite, record, restores: [], sequence: 0, statements: new WeakMap(), descriptors: new Map(),
    authorizers: new WeakMap(), connections: new WeakMap(), authorize: setAuthorizer, readMode(database) {
      const statement: StatementSync = Reflect.apply(prepare, database, ["PRAGMA journal_mode"]);
      const row = Reflect.apply<StatementSync, [], ReturnType<typeof get>>(get, statement, []);
      if (typeof row?.journal_mode !== "string") throw new Error("shutdown-observer-journal-mode-required");
      return row.journal_mode;
    } };
  let finalized = false;
  function dispose() {
    if (finalized) throw new Error("shutdown-observer-already-finalized");
    finalized = true;
    record({ kind: "finalized" });
    for (const restore of state.restores.reverse()) restore();
    syncBuiltinESMExports();
  }
  installSqlPreparation(state);
  installStatementExecution(state);
  installTaggedExecution(state);
  installConnections(state, close);
  installFileDescriptors(state);
  installFilePublications(state);
  // eslint-disable-next-line @typescript-eslint/unbound-method -- forwards the process receiver.
  const emit = process.emit;
  patch(state, process, "emit", function(this: NodeJS.Process, ...args: [string | symbol, ...unknown[]]) {
    try { return Reflect.apply(emit, this, args); }
    finally { if (args[0] === "exit") dispose(); }
  });
  syncBuiltinESMExports();
  record({ kind: "installed" });
  return { [Symbol.dispose]: dispose };
}
