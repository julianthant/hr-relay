import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import sqlite, { constants, DatabaseSync } from "node:sqlite";
import { it, vi } from "vitest";
import { installShutdownMutationObserver, type ShutdownMutationEvent } from "../../../../support/helpers/backend/shutdown-mutation-observer.js";
import { installShutdownHelperObserver } from "../../../../support/helpers/backend/shutdown-helper-loader.js";
import { createBoundProfileFixture, openBoundDatabaseFixture } from "../../../../support/helpers/admission-fixture.js";
import { systemClock } from "../../../../../src/rules/time/clock.js";
import { replacePrivateFile, writePrivateStage } from "../../../../../src/backend/storage/private-path.js";
import { observeView } from "../../../../../src/backend/storage/sqlite/read-model/recorded-reads.js";
import { configureWritableConnection, readMetaRow } from "../../../../../src/backend/storage/sqlite/authority-connection.js";
import { assertRunReferences } from "../../../../../src/backend/storage/sqlite/authority-stored-rows.js";
import { checkSqliteIntegrity, normalizedNativeSchema } from "../../../../../src/backend/storage/sqlite/authority-inspection.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION, SQLITE_MIGRATIONS } from "../../../../../src/backend/storage/sqlite/migrations.js";
import { createRunSearchIndex } from "../../../../../src/backend/storage/sqlite/run-search-index.js";
import { RUN_SEARCH_FTS_MISMATCH_SQL } from "../../../../../src/backend/storage/sqlite/run-search-fts.js";
import { execMigrationStatement } from "../../../../../src/backend/storage/sqlite/worker-custody-migration.js";
import { assertShutdownNativeEvidence } from "./compose.shutdown-native-evidence.js";

vi.mock("node:sqlite", async importOriginal => {
  const actual = await importOriginal<{ default: typeof import("node:sqlite") }>();
  return { ...actual, get DatabaseSync() { return actual.default.DatabaseSync; } };
});

it("records construction before first access and refuses connections opened before installation", () => {
  using existing = new DatabaseSync(":memory:");
  const events: ShutdownMutationEvent[] = [];
  using _observer = installShutdownMutationObserver(sqlite, event => events.push(event));
  assert.throws(() => existing.prepare("SELECT 1"), /shutdown-observer-install-before-connections-required/u);
  assert.throws(() => existing.exec("CREATE TABLE missed(id INTEGER)"), /shutdown-observer-install-before-connections-required/u);
  assert.throws(() => existing.setAuthorizer(null), /shutdown-observer-install-before-connections-required/u);
  using fresh = new DatabaseSync(":memory:");
  assert.deepEqual(events, [{ kind: "installed" }, { kind: "connection", connection: 1, readOnly: false, literalMemory: true, database: null, journalMode: "memory" }]);
  fresh.exec("CREATE TABLE observed(id INTEGER)");
  assert.ok(events[2]?.kind === "sql" && events[2].phase === "start" && events[2].connection === 1);
});

it("observes cached native executions, returning writes, rollback and failed writes without counting preparation as execution", () => {
  const events: ShutdownMutationEvent[] = [];
  using _observer = installShutdownMutationObserver(sqlite, event => events.push(event));
  using database = new DatabaseSync(":memory:");
  database.exec("CREATE TABLE proof(id INTEGER PRIMARY KEY,value TEXT NOT NULL)");
  const prepared = events.length;
  const insert = database.prepare("INSERT INTO proof VALUES(?,?) RETURNING id");
  const read = database.prepare("SELECT * FROM proof");
  assert.equal(events.length, prepared);
  insert.get(1, "before");
  database.exec("BEGIN");
  database.prepare("UPDATE proof SET value='transient'").run();
  database.exec("ROLLBACK");
  assert.throws(() => insert.get(1, "duplicate"));
  insert.all(2, "second");
  assert.equal([...insert.iterate(3, "third")][0]?.id, 3);
  assert.equal(read.all().length, 3);
  const executions = events.flatMap(event => event.kind === "sql" && event.phase === "finish" && event.mutations.length > 0 ? [event] : []);
  assert.equal(executions.length, 6);
  assert.equal(executions.filter(event => event.status === "threw").length, 1);
  assert.equal(events.filter(event => event.kind === "sql" && event.sql === "ROLLBACK" && event.phase === "finish").length, 1);
  assert.equal(executions.filter(event => event.sql === insert.sourceSQL).length, 4);
  assert.equal(events.filter(event => event.kind === "sql" && event.sql === read.sourceSQL && event.phase === "finish"
    && event.mutations.length === 0).length, 1);
});

it("observes direct write-and-restore, extra generation and witness stage and replacement attempts including failure", () => {
  const directory = mkdtempSync(join(tmpdir(), "relay-shutdown-observer-"));
  try {
    const events: ShutdownMutationEvent[] = [];
    using _observer = installShutdownMutationObserver(sqlite, event => events.push(event));
    using database = new DatabaseSync(":memory:");
    database.exec("CREATE TABLE database_states(authority_generation INTEGER); INSERT INTO database_states VALUES(0)");
    const start = events.length;
    database.exec("UPDATE database_states SET authority_generation=1; UPDATE database_states SET authority_generation=0");
    database.prepare("UPDATE database_states SET authority_generation=authority_generation+1").run();
    database.prepare("UPDATE database_states SET authority_generation=authority_generation+1").run();
    const stage = join(directory, ".stopped-store.control.tmp"), image = join(directory, "stopped-store-control.json");
    writePrivateStage(stage, Buffer.from("changed"));
    replacePrivateFile(stage, image);
    writePrivateStage(stage, Buffer.from("original"));
    replacePrivateFile(stage, image);
    assert.throws(() => replacePrivateFile(stage, image));
    assert.equal(readFileSync(image, "utf8"), "original");
    const interval = events.slice(start);
    assert.equal(interval.filter(event => event.kind === "sql" && event.phase === "finish" && event.mutations.length > 0).length, 3);
    assert.equal(interval.filter(event => event.kind === "file" && event.operation === "write" && event.phase === "finish").length, 2);
    assert.equal(interval.filter(event => event.kind === "file" && event.operation === "replace" && event.phase === "finish").length, 3);
    assert.equal(interval.filter(event => event.kind === "file" && event.status === "threw").length, 1);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

it("detects real parent and witness helper health commits and helper publications before entry through process exit", async () => {
  const directory = mkdtempSync(join(tmpdir(), "relay-shutdown-helper-control-"));
  const events: ShutdownMutationEvent[] = [];
  using _observer = installShutdownMutationObserver(sqlite, event => events.push(event));
  const fixture = await openBoundDatabaseFixture("shutdown-observer", systemClock, {
    profileFixture: () => createBoundProfileFixture({ sharedMachine: true }),
  });
  try {
    const inherited = [...process.execArgv];
    const imports = process.execArgv.flatMap((value, index) => value === "--import" ? [index, index + 1] : []);
    process.execArgv.splice(0, process.execArgv.length, ...inherited.filter((_, index) => !imports.includes(index)));
    try {
      using _loader = installShutdownHelperObserver(directory, "");
      const at = systemClock.now().toISOString();
      const record = { concern: "disk-space" as const, active: true, occurrence: 1, observedAt: at, createdAt: at, samples: [] };
      const before = events.length;
      fixture.database.withAuthorityTransaction(repositories => repositories.notificationHealth.put({ ...record, concern: "backup" }));
      await fixture.database.dashboard.writeNotificationHealth([record]);
      const helper = readFileSync(join(directory, "helper-native-events"), "utf8").trim().split("\n").map((line): unknown => JSON.parse(line));
      assert.deepEqual(helper[0], { kind: "installed" });
      assert.deepEqual(helper.at(-1), { kind: "finalized" });
      const healthWrite = (value: unknown) => typeof value === "object" && value !== null
        && "kind" in value && value.kind === "sql" && "phase" in value && value.phase === "finish"
        && "database" in value && value.database === fixture.path && "mutations" in value && Array.isArray(value.mutations)
        && value.mutations.some((item: unknown) => typeof item === "object" && item !== null && "action" in item
          && item.action === constants.SQLITE_INSERT && "table" in item && item.table === "notification_states");
      assert.ok(events.slice(before).some(healthWrite), "real parent health insert detected");
      assert.ok(helper.some(healthWrite), "real witness helper health insert detected");
      assert.equal(helper.filter(value => typeof value === "object" && value !== null && "kind" in value && value.kind === "file"
        && "phase" in value && value.phase === "finish" && "operation" in value && value.operation === "write").length, 3,
      "real helper pending pin, witness and settled pin staging detected");
      assert.throws(() => assertShutdownNativeEvidence(directory, true, [], ["unused-pin", "unused-witness", fixture.path]),
        /no helper authority mutation or witness attempt/u);
    } finally {
      const restored = [...process.execArgv];
      process.execArgv.splice(0, process.execArgv.length, ...inherited);
      assert.deepEqual(restored, inherited.filter((_, index) => !imports.includes(index)), "temporary loader restored absent import");
    }
  } finally {
    await fixture.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("preserves authentic view read dependencies while observing native executions", async () => {
  using _observer = installShutdownMutationObserver(sqlite, () => undefined);
  const fixture = await openBoundDatabaseFixture("shutdown-reader-observer");
  try {
    const result = fixture.database.withAuthorityReadSnapshot(() => observeView({ database: fixture.database, history: fixture.database },
      () => fixture.database.authority.runs.admission()));
    assert.deepEqual(result.value, { state: "open" });
    assert.ok(result.reads.tables.has("commands"), "real admission reader retains its native dependency");
    assert.ok(result.reads.tables.has("settings"), "real admission reader retains its generation dependency");
  } finally { await fixture.close(); }
});

it("retains a refusing authorizer result and identity after successful and failed observation", () => {
  const authorization = vi.spyOn(DatabaseSync.prototype, "setAuthorizer");
  try {
    using _observer = installShutdownMutationObserver(sqlite, () => undefined);
    using database = new DatabaseSync(":memory:");
    database.exec("CREATE TABLE proof(id INTEGER)");
    const calls: number[] = [];
    const refuse: NonNullable<Parameters<DatabaseSync["setAuthorizer"]>[0]> = function(this: void, action) {
      assert.equal(this, undefined, "native authorizer receiver remains unchanged");
      calls.push(action);
      return action === constants.SQLITE_INSERT ? constants.SQLITE_DENY : constants.SQLITE_OK;
    };
    database.setAuthorizer(refuse);
    database.prepare("SELECT * FROM proof").all();
    assert.equal(authorization.mock.calls.at(-1)?.[0], refuse, "successful preparation restores the exact native callback");
    assert.throws(() => database.prepare("INSERT INTO proof VALUES(1)").run(), /not authorized/u);
    assert.equal(authorization.mock.calls.at(-1)?.[0], refuse, "failed preparation restores the exact native callback");
    assert.throws(() => database.exec("INSERT INTO proof VALUES(2)"), /not authorized/u);
    assert.equal(authorization.mock.calls.at(-1)?.[0], refuse, "failed execution restores the exact native callback");
    assert.equal(calls.filter(action => action === constants.SQLITE_INSERT).length, 2);
    assert.equal(database.prepare("SELECT count(*) AS count FROM proof").get()?.count, 0);
    database.setAuthorizer(null);
    database.exec("INSERT INTO proof VALUES(3)");
    assert.equal(database.prepare("SELECT count(*) AS count FROM proof").get()?.count, 1);
    const ignore: NonNullable<Parameters<DatabaseSync["setAuthorizer"]>[0]> = action =>
      action === constants.SQLITE_READ ? constants.SQLITE_IGNORE : constants.SQLITE_OK;
    database.setAuthorizer(ignore);
    assert.equal(database.prepare("SELECT id FROM proof").get()?.id, null, "native SQLITE_IGNORE result is retained");
    assert.equal(authorization.mock.calls.at(-1)?.[0], ignore, "ignore callback identity is restored");
  } finally { authorization.mockRestore(); }
});

const controls = ["none", "extra-memory", "extra-read", "extra-read-only-open", "attached", "rolled-back", "extra-temp", "second-memory", "foreign-replay",
  "missing-replay", "refused", "refused-open", "extra-generation", "write-restore", "publication", "immediate", "exclusive", "owned-mode-change", "foreign-wal", "foreign-unchanged-wal",
  "closing", "early-tracking", "late-inspection", "early-closing", "wrong-timeout", "missing-custody",
  "admission-missing", "admission-empty", "admission-altered", "admission-writable", "admission-extra", "admission-transaction",
  "admission-late", "admission-late-close", "admission-no-close", "admission-wrong-close", "admission-reused-id",
  "checkpoint", "bare-checkpoint", "synchronous-off", "prepare-only", "extra-timeout",
  "parent-extra-generation", "parent-write-restore", "parent-publication"] as const;
type Control = typeof controls[number];

it.each(controls)(
  "uses the complete shutdown oracle for real native control %s", control => {
    const directory = realpathSync(mkdtempSync(join(tmpdir(), "relay-shutdown-oracle-")));
    const owned = join(directory, "owned.db"), foreign = join(directory, "foreign.db");
    const paths = [join(directory, "stopped-store-control.pin"), join(directory, "stopped-store-control.json"), owned] as const;
    const side = control.startsWith("parent-") ? "parent" : "helper";
    try {
      {
        using seed = new DatabaseSync(owned);
        seed.exec("PRAGMA journal_mode = WAL; BEGIN");
        migrate(seed);
        seed.exec(`PRAGMA user_version = ${String(CURRENT_AUTHORITY_SCHEMA_VERSION)}; COMMIT`);
        seed.prepare("INSERT INTO database_states VALUES(1,?,0,?,NULL,'unbuilt',?,?)")
          .run(CURRENT_AUTHORITY_SCHEMA_VERSION, systemClock.now().toISOString(), randomUUID(), randomUUID());
        using foreignSeed = new DatabaseSync(foreign);
        if (control === "foreign-unchanged-wal") foreignSeed.exec("PRAGMA journal_mode = WAL");
      }
      writeFileSync(paths[1], "original");
      const response = control.startsWith("refused")
        ? { kind: "failed", stage: "profile-registry", registryRefusal: "observation-changed" } : "ready";
      writeFileSync(join(directory, "admission-closed"), JSON.stringify({ received: ["request-admission", response] }));
      for (const writer of ["helper", "parent"] as const) recordOracleWriter({ directory, writer, control, paths });
      const check = () => assertShutdownNativeEvidence(directory, true, [], paths);
      if (["none", "refused", "closing"].includes(control)) check();
      else if (control.startsWith("admission-")) assert.throws(check, /helper admission/u);
      else if (control === "extra-read-only-open") {
        assert.throws(check, {
          message: "helper isolated replay requires exactly one owned WAL and one literal memory open"
            + " 1/owned/false/wal 2/owned/false/wal 3/unlocated/true/memory",
        });
      }
      else if (["extra-memory", "extra-read", "attached", "foreign-replay", "missing-replay", "second-memory"].includes(control)) assert.throws(check, /helper isolated replay/u);
      else if (["rolled-back", "extra-temp", "extra-generation", "write-restore", "publication", "owned-mode-change"].includes(control)) assert.throws(check, /no helper authority mutation/u);
      else if (["early-tracking", "late-inspection", "early-closing"].includes(control)) assert.throws(check, /helper startup order/u);
      else if (["checkpoint", "bare-checkpoint", "synchronous-off", "prepare-only", "extra-timeout", "wrong-timeout", "missing-custody"].includes(control)) {
        assert.throws(check, /no helper authority mutation.*pragma/u);
      }
      else if (["immediate", "exclusive"].includes(control)) assert.throws(check, /no helper outer write transaction/u);
      else if (control === "refused-open") assert.throws(check, /helper refusal/u);
      else assert.throws(check, side === "helper" ? /helper/u : /exact native parent mutation|exact canonical role-authenticated/u);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  },
);

it("observes repeated cached SQL tags through get, all, iterate and run without treating preparation as execution", () => {
  const events: ShutdownMutationEvent[] = [];
  using _observer = installShutdownMutationObserver(sqlite, event => events.push(event));
  using database = new DatabaseSync(":memory:");
  database.exec("CREATE TABLE proof(id INTEGER PRIMARY KEY,value TEXT NOT NULL)");
  const tags = database.createTagStore();
  const insert = (id: number) => tags.get`INSERT INTO proof VALUES(${id},'cached') RETURNING id`;
  assert.equal(insert(1)?.id, 1);
  assert.equal(insert(2)?.id, 2);
  assert.equal(tags.all`INSERT INTO proof VALUES(3,'all') RETURNING id`[0]?.id, 3);
  assert.equal([...tags.iterate`INSERT INTO proof VALUES(4,'iterator') RETURNING id`][0]?.id, 4);
  assert.equal(tags.run`UPDATE proof SET value='run' WHERE id=4`.changes, 1);
  const beforeRead = events.length;
  assert.equal(tags.all`SELECT * FROM proof`.length, 4);
  const writes = events.filter(event => event.kind === "sql" && event.phase === "finish" && event.mutations.length > 0);
  assert.equal(writes.length, 6);
  assert.equal(events.slice(beforeRead).filter(event => event.kind === "sql" && event.phase === "finish" && event.mutations.length > 0).length, 0);
});

function recordOracleWriter({ directory, writer, control, paths }: {
  directory: string; writer: "helper" | "parent"; control: Control; paths: readonly [string, string, string];
}) {
  const events: (ShutdownMutationEvent | { kind: "interval-open" | "interval-closed" })[] = [];
  {
    using _observer = installShutdownMutationObserver(sqlite, event => events.push(event));
    if (writer === "parent") events.push({ kind: "interval-open" });
    if (writer === "helper" && !["admission-missing", "admission-late", "refused", "refused-open"].includes(control)) recordAdmission(paths[2], control);
    if (writer === "helper" && control === "extra-read-only-open") {
      using _reader = new DatabaseSync(paths[2], { readOnly: true });
    }
    if (writer === "parent" || control !== "refused") recordConnection(writer, control, paths);
    if (writer === "parent") events.push({ kind: "interval-closed" });
  }
  if (writer === "helper") alterAdmissionProof(events, control);
  writeFileSync(join(directory, writer + "-native-events"), events.map(event => JSON.stringify(event)).join("\n"));
}

function alterAdmissionProof(events: (ShutdownMutationEvent | { kind: "interval-open" | "interval-closed" })[], control: Control) {
  if (!control.startsWith("admission-")) return;
  const close = events.findIndex(event => event.kind === "close");
  if (control === "admission-no-close") events.splice(close, 1);
  if (control === "admission-late-close") events.splice(close + 1, 0, ...events.splice(close, 1));
  if (control === "admission-wrong-close") events[close] = { kind: "close", connection: 2 };
  if (control === "admission-reused-id") {
    for (const event of events) if ("connection" in event && event.connection === 2) event.connection = 1;
  }
}

function migrate(database: DatabaseSync) {
  for (const migration of SQLITE_MIGRATIONS) {
    for (const statement of migration.statements) execMigrationStatement(database, statement);
  }
}

function coldInspection(database: DatabaseSync, control: Control, foreign: string) {
  database.exec("BEGIN");
  const schema = normalizedNativeSchema(database);
  if (control !== "missing-replay") {
    using replay = new DatabaseSync(control === "foreign-replay" ? foreign : ":memory:");
    migrate(replay);
    assert.ok(normalizedNativeSchema(replay) === schema, "real current schema replay");
    if (control === "extra-memory") replay.exec("CREATE TABLE extra(id INTEGER)");
    if (control === "extra-read") replay.prepare("SELECT 1").get();
    if (control === "attached") {
      replay.prepare("ATTACH DATABASE ? AS other").run(foreign);
      replay.exec("CREATE TABLE other.extra(id INTEGER)");
    }
    if (control === "second-memory") {
      using second = new DatabaseSync(":memory:");
      second.exec("SELECT 1");
    }
  }
  if (control === "late-inspection") database.exec("COMMIT");
  checkSqliteIntegrity(database);
  assertRunReferences(database);
  assert.equal(database.prepare(RUN_SEARCH_FTS_MISMATCH_SQL).get(), undefined);
  database.prepare("SELECT count(*) AS count FROM artifacts f,json_each(f.payload_json,'$.updates') u WHERE f.kind='generated' AND json_extract(u.value,'$.record.state')='pending'").get();
  if (control === "early-tracking") createRunSearchIndex(database).installTracking();
  if (control !== "late-inspection") database.exec("COMMIT");
  if (control === "early-closing") closingCheckpoint(database);
  if (control !== "early-tracking") createRunSearchIndex(database).installTracking();
  if (control === "closing") closingCheckpoint(database);
}

function closingCheckpoint(database: DatabaseSync) {
  database.exec("PRAGMA busy_timeout=0; BEGIN");
  database.prepare("PRAGMA schema_version").get();
  database.exec("ROLLBACK");
}

function exercisePragma(database: DatabaseSync, control: Control) {
  if (control === "checkpoint") database.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
  if (control === "bare-checkpoint") database.exec("PRAGMA wal_checkpoint");
  if (control === "synchronous-off") database.exec("PRAGMA synchronous=OFF");
  if (control === "prepare-only") database.prepare("PRAGMA synchronous=OFF");
  if (control === "extra-timeout") database.exec("PRAGMA busy_timeout=0");
}

function recordAdmission(path: string, control: Control) {
  const reader = new DatabaseSync(path, { readOnly: control !== "admission-writable" });
  try {
    if (control === "admission-empty") return;
    if (control === "admission-altered") {
      reader.prepare("PRAGMA user_version").get();
      reader.prepare("SELECT schema_version,authority_generation,updated_at FROM database_states WHERE id=1").get();
      return;
    }
    if (control === "admission-transaction") reader.exec("BEGIN");
    readMetaRow(reader);
    if (control === "admission-transaction") reader.exec("COMMIT");
    if (control === "admission-extra") reader.prepare("SELECT 1").get();
  } finally { reader.close(); }
}

function recordConnection(writer: "parent" | "helper", control: Control, paths: readonly [string, string, string]) {
  const foreign = join(dirname(paths[2]), "foreign.db");
  const wrongFile = control === "foreign-wal" || control === "foreign-unchanged-wal";
  using database = new DatabaseSync(writer === "helper" && wrongFile ? foreign : paths[2]);
  if (writer === "parent") {
    database.exec("BEGIN IMMEDIATE");
    database.exec("COMMIT");
  } else {
    if (control === "admission-late") recordAdmission(paths[2], control);
    configureWritableConnection(database, control === "wrong-timeout" ? 250 : 5000);
    if (control !== "missing-custody") database.exec("PRAGMA wal_autocheckpoint=0");
    if (!wrongFile && control !== "refused-open") coldInspection(database, control, foreign);
    exercisePragma(database, control);
    if (control === "rolled-back") database.exec("BEGIN; UPDATE database_states SET authority_generation=1; ROLLBACK");
    if (control === "extra-temp") database.exec("CREATE TEMP TABLE extra(id INTEGER)");
  }
  if (writer === (control.startsWith("parent-") ? "parent" : "helper")) exerciseOracleChange(database, control, paths[1], writer);
}

function exerciseOracleChange(database: DatabaseSync, control: Control, image: string, writer: "helper" | "parent") {
  if (writer === "helper" && (control === "immediate" || control === "exclusive")) {
    database.exec("BEGIN " + control.toUpperCase());
    database.exec("ROLLBACK");
  }
  assert.equal(database.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal", "real WAL configuration completed");
  const change = control.replace(/^parent-/u, "");
  if (change === "extra-generation" || change === "write-restore") {
    database.exec("UPDATE database_states SET authority_generation=authority_generation+1");
    assert.equal(database.prepare("SELECT authority_generation AS value FROM database_states").get()?.value, 1);
    if (change === "write-restore") {
      database.exec("UPDATE database_states SET authority_generation=0");
      assert.equal(database.prepare("SELECT authority_generation AS value FROM database_states").get()?.value, 0);
    }
  }
  if (change === "publication") {
    const stage = join(dirname(image), ".stopped-store.control.tmp");
    writePrivateStage(stage, Buffer.from("unexpected"));
    replacePrivateFile(stage, image);
    assert.equal(readFileSync(image, "utf8"), "unexpected");
    writePrivateStage(stage, Buffer.from("original"));
    replacePrivateFile(stage, image);
    assert.equal(readFileSync(image, "utf8"), "original");
  }
  if (control === "owned-mode-change") {
    database.exec("PRAGMA journal_mode = DELETE");
    assert.equal(database.prepare("PRAGMA journal_mode").get()?.journal_mode, "delete", "real durable mode change completed");
  }
}
