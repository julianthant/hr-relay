import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, it, vi } from "vitest";
import { storedRows } from "./dashboard-journey-process.js";

const opened = vi.hoisted((): { database: DatabaseSync; args: unknown[] }[] => []);

vi.mock("node:sqlite", async importOriginal => {
  const actual = await importOriginal<typeof import("node:sqlite")>();
  return { ...actual, DatabaseSync: class extends actual.DatabaseSync {
    constructor(...args: ConstructorParameters<typeof actual.DatabaseSync>) {
      super(...args);
      opened.push({ database: this, args });
    }
  } };
});

const INTENTS = "SELECT id FROM write_intents";
const ATTEMPTS = "SELECT id, payload_json FROM write_attempts ORDER BY rowid";
let directory: string;
let path: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "stored-writes-"));
  path = join(directory, "state.db");
  change("CREATE TABLE write_intents (id TEXT PRIMARY KEY); CREATE TABLE write_attempts (id TEXT PRIMARY KEY, payload_json TEXT NOT NULL)");
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const { database } of opened.splice(0)) if (database.isOpen) database.close();
  rmSync(directory, { recursive: true, force: true });
});

function change(sql: string) {
  using database = new DatabaseSync(path);
  database.exec(sql);
}

function traceReads() {
  opened.length = 0;
  const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
  return (queries: string[]) => {
    assert.deepEqual(opened.map(({ args }) => args), [[path, { readOnly: true }]]);
    assert.deepEqual(prepare.mock.calls, queries.map(sql => [sql]));
    assert.deepEqual(prepare.mock.contexts.map(database => database === opened[0].database), queries.map(() => true));
    assert.equal(opened[0].database.isOpen, false);
  };
}

it("reads the empty write tables in order through one read-only connection", () => {
  const checkReads = traceReads();
  assert.deepEqual(storedRows(path).writeCountAndAttempts(), [0, []]);
  checkReads([INTENTS, ATTEMPTS]);
});

it("reports every stored write intent and each attempt in insertion order", () => {
  change(`INSERT INTO write_intents VALUES ('intent-1'), ('intent-2'), ('intent-3');
    INSERT INTO write_attempts VALUES ('attempt-b', '{"try":1}'), ('attempt-a', '{"try":2}')`);
  const checkReads = traceReads();
  const [intents, attempts] = storedRows(path).writeCountAndAttempts();
  checkReads([INTENTS, ATTEMPTS]);
  assert.equal(intents, 3);
  assert.deepEqual(attempts.map(row => ({ ...row })), [
    { id: "attempt-b", payload_json: '{"try":1}' }, { id: "attempt-a", payload_json: '{"try":2}' },
  ]);
});

it.each([
  { table: "write_intents", queries: [INTENTS] },
  { table: "write_attempts", queries: [INTENTS, ATTEMPTS] },
])("reports a failed $table query and closes the connection", ({ table, queries }) => {
  change(`DROP TABLE ${table}`);
  const checkReads = traceReads();
  assert.throws(() => storedRows(path).writeCountAndAttempts(), new RegExp(`no such table: ${table}`, "u"));
  checkReads(queries);
  change(`CREATE TABLE ${table} (id TEXT PRIMARY KEY)`);
});
