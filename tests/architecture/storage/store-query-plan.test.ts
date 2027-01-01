import { createReadPreparer } from "../../support/helpers/backend/sqlite-read-audit.js";
import { trustWorld } from "../../support/helpers/backend/trust-authority-fixture.js";
import { auditBatchReads as batch, auditStartupReads as startup, reopenForAudit } from "./helpers/query-plan-audit-budgets.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { QUERY_INDEXES, SQLITE_MIGRATIONS } from "../../../src/backend/storage/sqlite/migrations.js";
import { constants, DatabaseSync } from "node:sqlite";
import { CHANGE_LOG_PAGE_ENTRIES } from "../../../src/backend/storage/sqlite/authority-change-admission.js";
import { seedStorageReadFixture } from "../../perf/storage-read-fixture.js";
import { traceSqliteStatements } from "../../perf/sqlite-statement-counter.js";
import { auditPlans, auditStoreQueryPlans, literalStatements, normalizeSql, tracedStatements, WHOLE_TABLE_READS, type PlanAudit } from "./helpers/query-plan-audit.js";

const validations = await vi.hoisted(async () => {
  vi.resetModules();
  const { z } = await vi.importActual<typeof import("zod")>("zod");
  const { installRowValidations } = await import("../../support/helpers/backend/sqlite-row-validations.js");
  return installRowValidations(z);
});
afterAll(() => validations.restore());
function auditBatchReads(database: Parameters<typeof batch>[1], pages: readonly string[][], repeat = false, extra?: () => void) {
  batch(validations, database, pages, extra ? { repeat, extra } : { repeat });
}
const auditStartupReads = startup.bind(undefined, validations);
const probe = (statements: readonly string[]) => new Map(statements.map(sql => [sql, new Set(["probe"])]));
describe("store query plans", () => {
  let audit: PlanAudit;
  beforeAll(async () => { audit = await auditStoreQueryPlans(); }, 120_000);
  it("plans the store's literal statements and the statements traced from the dashboard and a worker", () => {
    expect(audit.planned.length).toBeGreaterThan(150);
    const traced = new Set(audit.planned.flatMap(statement => statement.sources.filter(source => source.startsWith("traced: "))));
    expect([...traced].some(source => source.startsWith("traced: dashboard"))).toBe(true);
    expect([...traced].some(source => source.startsWith("traced: worker"))).toBe(true);
  });
  it("plans every collected statement that names a listed table", () => {
    expect(audit.unexplained.map(entry => `${entry.sources.join(", ")}: ${entry.error}`)).toEqual([]);
  });
  it("plans the archived timeline replay", () => {
    expect(audit.planned.map(statement => statement.sql)).toContain(
      "SELECT * FROM history.timeline_events WHERE kind NOT IN ('operation-confirmed','debug') ORDER BY cursor");
  });
  it("reads no listed table by a scan that no index or limit bounds", () => {
    expect(audit.scans.map(scan => `${scan.table}: ${scan.plan} <- ${scan.sql.slice(0, 160)} (${scan.sources.join(", ")})`)).toEqual([]);
  });
  it("keeps a reason only for whole-table reads that are still collected", () => {
    const planned = new Set(audit.planned.map(statement => statement.sql));
    expect(Object.keys(WHOLE_TABLE_READS).filter(sql => !planned.has(sql))).toEqual([]);
  });
  it("uses every current index added for store queries", () => {
    const unused = Object.keys(QUERY_INDEXES).filter(name =>
      !audit.planned.some(statement => statement.plan.some(line => new RegExp(` USING (?:COVERING )?INDEX ${name}\\b`, "u").test(line))));
    expect(unused).toEqual([]);
  });
  it("traces both indexed targets of the save decision lookup", () => {
    expect(QUERY_INDEXES).toMatchObject({ commands_target_write_attempt_idx: { serves: "commands.listSaveDecisions" } });
    const lookup = audit.planned.find(statement => statement.sources.includes("traced: commands.listSaveDecisions")
      && statement.sql.includes("$.target.writeAttemptId"));
    assert.ok(lookup);
    for (const key of ["run", "write_attempt"]) {
      expect(lookup.plan).toContain(`SEARCH commands USING INDEX commands_target_${key}_idx (family=? AND <expr>=?)`);
    }
  });
  it("plans the command repository's target-run lookup with its full record projection", () => {
    const reads = audit.planned.filter(statement => statement.sources.includes("traced: commands.listRunBumpCommands"));
    expect(reads).toHaveLength(1);
    expect(reads[0]?.sql).toBe("SELECT * FROM commands WHERE family=? AND json_extract(request_json,'$.type')=? "
      + "AND json_extract(request_json,'$.target.runId')=? AND (? IS NULL OR json_extract(request_json,'$.target.expectedVersion')=?) ORDER BY id");
    expect(reads[0]?.plan.join("\n")).toMatch(/SEARCH commands USING INDEX commands_target_run_idx \(family=\? AND <expr>=\?\)/u);
  });

  it("uses the status index for one bound unresolved contact lookup", async () => {
    const fixture = await trustWorld();
    try {
      const { statements } = traceSqliteStatements(() =>
        fixture.database.authority.writeIntents.listBySystem("ucpath", "unresolved", "ucpath/save-emergency-contact"));
      const reads = statements.filter(({ sql }) => sql.includes("FROM write_intents"));
      assert.equal(reads.length, 1);
      const [read] = reads;
      assert.ok(read);
      assert.match(read.sql, /json_extract\(payload_json, '\$\.taskId'\) = \?/u);
      using raw = new DatabaseSync(fixture.profile.path, { readOnly: true });
      const plan = raw.prepare(`EXPLAIN QUERY PLAN ${read.sql}`).all("ucpath", "ucpath/save-emergency-contact");
      assert.match(plan.map(row => row.detail).join(" "), /SEARCH write_intents USING INDEX write_intents_status_idx/u);
    } finally {
      await fixture.dispose();
    }
  });
  it("replays checkpoints through the table's unique key", () => {
    const replays = audit.planned.filter(statement => /FROM run_checkpoints WHERE workflow ?= ?\? AND item_id ?= ?\?/u.test(statement.sql));
    expect(replays.length).toBeGreaterThan(0);
    for (const replay of replays) expect(replay.plan.join("\n")).toMatch(/SEARCH run_checkpoints USING (?:COVERING )?INDEX sqlite_autoindex_run_checkpoints_\d/u);
  });
});

describe("the plan audit", () => {
  const database = new DatabaseSync(":memory:");
  database.exec(`CREATE TABLE runs(id TEXT PRIMARY KEY, batch_id TEXT, created_at TEXT);
    CREATE TABLE run_batches(id TEXT PRIMARY KEY);
    CREATE TRIGGER run_batches_guard BEFORE INSERT ON run_batches WHEN EXISTS(SELECT 1 FROM runs WHERE batch_id=NEW.id)
    BEGIN SELECT RAISE(ABORT,'guard'); END`);
  it("fails on an unbounded scan of a listed table", () => {
    expect(auditPlans(database, probe(["SELECT * FROM runs WHERE batch_id=?"])).scans.map(scan => scan.plan)).toEqual(["SCAN runs"]);
  });
  it("audits qualified table scans and indexed lookups", () => {
    const scans = ["SELECT * FROM main.runs WHERE batch_id=?", "SELECT r.* FROM main.runs AS r WHERE r.batch_id=?"];
    const lookup = "SELECT id FROM main.runs WHERE id=?";
    const audit = auditPlans(database, probe([...scans, lookup]));
    expect(audit.planned.map(statement => statement.sql)).toEqual([...scans, lookup].sort((a, b) => a.localeCompare(b)));
    expect(audit.scans.map(scan => scan.sql)).toEqual(scans.sort((a, b) => a.localeCompare(b)));
  });
  it("audits attached and main tables sharing the same name", () => {
    const scans = ["SELECT * FROM history.runs WHERE batch_id=?", "SELECT r.* FROM history.runs AS r WHERE r.batch_id=?",
      "SELECT * FROM main.runs WHERE batch_id=?"];
    const lookups = ["SELECT id FROM history.runs WHERE id=?", "SELECT id FROM main.runs WHERE id=?"];
    expect(auditPlans(database, probe([scans[0]])).unexplained.map(entry => entry.sql)).toEqual([scans[0]]);
    database.exec(`ATTACH ':memory:' AS history;
      CREATE TABLE history.runs(id, batch_id, created_at);
      CREATE INDEX history.runs_lookup ON runs(id)`);
    try {
      const audit = auditPlans(database, probe([...scans, ...lookups]));
      expect(audit.unexplained).toEqual([]);
      expect(audit.planned.map(statement => statement.sql)).toEqual([...scans, ...lookups].sort((a, b) => a.localeCompare(b)));
      expect(audit.scans.map(scan => scan.sql)).toEqual(scans.sort((a, b) => a.localeCompare(b)));
      expect(audit.scans.map(scan => scan.table)).toEqual(["runs", "runs", "runs"]);
    } finally { database.exec("DETACH history"); }
  });
  it("fails when a sort runs before the limit", () => {
    expect(auditPlans(database, probe(["SELECT * FROM runs WHERE batch_id=? ORDER BY created_at LIMIT 1"])).scans).toHaveLength(1);
  });
  it("fails when an aggregate, grouping or DISTINCT reads every row before the limit", () => {
    for (const sql of ["SELECT sum(created_at) FROM runs LIMIT 1", "SELECT count(*) FROM runs WHERE batch_id=? LIMIT 1",
      "SELECT batch_id FROM runs GROUP BY batch_id LIMIT 1", "SELECT DISTINCT batch_id FROM runs LIMIT 1"]) {
      expect(auditPlans(database, probe([sql])).scans.map(scan => scan.sql)).toEqual([sql]);
    }
  });
  it("fails an outer scan when only a subquery or one arm of a compound has the limit", () => {
    for (const sql of ["SELECT * FROM runs WHERE batch_id IN (SELECT id FROM run_batches LIMIT 1)",
      "SELECT * FROM runs WHERE created_at > (SELECT created_at FROM runs LIMIT 1)",
      "SELECT id FROM run_batches UNION ALL SELECT id FROM runs WHERE batch_id=? LIMIT 1"]) {
      expect(auditPlans(database, probe([sql])).scans.map(scan => scan.table)).toContain("runs");
    }
  });
  it("fails when the statement has no finite limit clause", () => {
    for (const sql of ["SELECT * FROM runs LIMIT -1", "SELECT * FROM runs WHERE batch_id='LIMIT 1'", "SELECT * FROM runs WHERE batch_id=? LIMIT -1 OFFSET 2",
      "SELECT * FROM runs WHERE batch_id=') LIMIT 1 --' AND created_at IN ('a', 'b')",
      "SELECT * FROM runs LIMIT 1 - 2", "SELECT * FROM runs LIMIT 0, -1", "SELECT * FROM runs LIMIT 5, 1", "SELECT * FROM runs /* LIMIT 1 */", "SELECT * FROM runs -- LIMIT 1"]) {
      expect(auditPlans(database, probe([sql])).scans.map(scan => scan.sql)).toEqual([sql]);
    }
  });
  it("passes a scan a bound parameter limits", () => {
    expect(auditPlans(database, probe(["SELECT * FROM runs WHERE batch_id=? LIMIT ?", "SELECT * FROM runs WHERE batch_id='x' LIMIT 500 OFFSET ?"])).scans).toEqual([]);
  });
  it("passes a scan the limit stops and a scan inside a trigger body", () => {
    expect(auditPlans(database, probe(["SELECT * FROM runs WHERE batch_id=? LIMIT 1", "INSERT INTO run_batches(id) VALUES(?)"])).scans).toEqual([]);
  });
  it("passes a walk of a partial index, which holds only its working set", () => {
    database.exec("CREATE INDEX runs_open_batch_idx ON runs(created_at) WHERE batch_id IS NULL");
    try {
      expect(auditPlans(database, probe(["SELECT * FROM runs WHERE batch_id IS NULL ORDER BY created_at"])).scans).toEqual([]);
    } finally {
      database.exec("DROP INDEX runs_open_batch_idx");
    }
  });
  it("passes a search through an index", () => {
    database.exec("CREATE INDEX runs_batch_idx ON runs(batch_id)");
    try {
      expect(auditPlans(database, probe(["SELECT * FROM runs WHERE batch_id=?"])).scans).toEqual([]);
    } finally {
      database.exec("DROP INDEX runs_batch_idx");
    }
  });
});
const plan = (database: DatabaseSync, sql: string) => database.prepare(`EXPLAIN QUERY PLAN ${sql}`).all()
  .map(row => z.object({ detail: z.string() }).parse(row).detail).join("\n");
const PINNED_PLANS: readonly (readonly [RegExp, RegExp, string?])[] = [
  [/^SELECT runs\.id FROM json_each\(\?\) ids CROSS JOIN main\.runs WHERE runs\.id=ids\.value AND runs\.state='terminal'/u,
    /SEARCH (?:main\.)?runs USING INDEX sqlite_autoindex_runs_1 \(id=\?\)/u],
  [/^SELECT id, request_json, parent_id FROM commands WHERE id IN \(SELECT value FROM json_each\(\?1\)\) OR parent_id IN \(SELECT value FROM json_each\(\?1\)\)/u,
    /SEARCH commands USING INDEX commands_child_idx \(parent_id=\?\)/u, `bounded: it orders one ${String(CHANGE_LOG_PAGE_ENTRIES)}-entry change-log page's command groups (their commands, children and referenced parents), since each page's closure is checked on its own`],
  [/^SELECT \* FROM run_state_facts WHERE run_id=\? ORDER BY cursor$/u,
    /SEARCH run_state_facts USING INDEX run_state_facts_run_idx \(run_id=\?\)/u],
  [/^SELECT \* FROM run_state_facts WHERE kind='claimed' AND worker_id=\? ORDER BY cursor DESC LIMIT 1$/u,
    /SEARCH run_state_facts USING INDEX run_state_facts_worker_idx \(worker_id=\?\)/u],
  [/^SELECT \* FROM runs INDEXED BY runs_parent_idx WHERE parent_id IN \(SELECT value FROM json_each\(\?\)\) ORDER BY parent_id,id$/u,
    /SEARCH runs USING INDEX runs_parent_idx \(parent_id=\?\)/u],
  [/^SELECT \* FROM delegation_dependencies WHERE parent_run_id IN \(SELECT value FROM json_each\(\?\)\) ORDER BY parent_run_id,id$/u,
    /SEARCH delegation_dependencies USING INDEX dependencies_parent_order_idx \(parent_run_id=\?\)/u],
  [/^SELECT \* FROM delegation_dependencies WHERE parent_run_id = \? ORDER BY created_at, id$/u,
    /SEARCH delegation_dependencies USING INDEX dependencies_parent_run_idx \(parent_run_id=\?\)/u],
  [/^INSERT INTO canonical_run_page SELECT row_number\(\) OVER \( ORDER BY CASE priority .*,id\),id FROM runs$/u,
    /SCAN runs USING COVERING INDEX runs_queue_order_idx/u],
  [/^INSERT INTO canonical_run_page SELECT row_number\(\) OVER \( ORDER BY CASE priority .*,id\),id FROM runs WHERE workflow=\?$/u,
    /SEARCH runs USING COVERING INDEX runs_workflow_queue_order_idx \(workflow=\?\)/u],
  [/^SELECT r\.\* FROM canonical_run_page p CROSS JOIN runs r ON r\.id=p\.run_id WHERE p\.position>\? AND p\.position<=\? ORDER BY p\.position$/u,
    /^SEARCH p USING INTEGER PRIMARY KEY \(rowid>\? AND rowid<\?\)\nSEARCH r USING INDEX sqlite_autoindex_runs_1 \(id=\?\)$/u],
  [/^SELECT \* FROM gate_results WHERE run_id = \? ORDER BY created_at, id$/u, /SEARCH gate_results USING INDEX gates_run_idx \(run_id=\?\)/u],
  [/^SELECT \* FROM runs WHERE owner_worker_id = \? ORDER BY created_at, id$/u, /SEARCH runs USING INDEX runs_owned_idx \(owner_worker_id=\?\)/u],
  [/^SELECT \* FROM notifications WHERE actor_id = \? ORDER BY created_at, id$/u, /SEARCH notifications USING INDEX notifications_actor_idx \(actor_id=\?\)/u],
  [/^SELECT \* FROM run_batches WHERE workflow = \? ORDER BY started_at, id$/u, /SEARCH run_batches USING INDEX run_batches_workflow_idx \(workflow=\?\)/u],
  [/^SELECT \* FROM run_failures WHERE fingerprint = \? ORDER BY created_at, id$/u, /SEARCH run_failures USING INDEX failures_fingerprint_idx \(fingerprint=\?\)/u],
  [/^SELECT count\(\*\) AS count FROM run_failures WHERE fingerprint = \?$/u, /SEARCH run_failures USING COVERING INDEX failures_fingerprint_idx \(fingerprint=\?\)/u],
  [/^SELECT \* FROM ocr_approved_snapshots WHERE run_id=\? ORDER BY created_at,id$/u, /SEARCH ocr_approved_snapshots USING INDEX ocr_approved_run_idx \(run_id=\?\)/u],
  [/^SELECT \* FROM write_intents WHERE status IN \('attempting', \?\) ORDER BY created_at, id$/u,
    /SEARCH write_intents USING INDEX write_intents_\w+ \(status=\?\)/u, "bounded: it orders only the unresolved saves, normally none or a few"],
  [/^SELECT \* FROM deleted_runs WHERE workflow = \? AND item_id = \? ORDER BY attempt$/u,
    /SEARCH deleted_runs USING INDEX sqlite_autoindex_deleted_runs_2 \(workflow=\? AND item_id=\?\)/u],
  [/^SELECT 1 FROM commands WHERE family IN \('settings','settings-initialization'\) LIMIT 1$/u, /SEARCH commands USING (?:COVERING )?INDEX commands_\w+ \(family=\?\)/u],
];
async function shippedStatements(): Promise<readonly string[]> {
  const statements = new Set([...literalStatements().statements.keys(), ...(await tracedStatements()).keys()]);
  const fixture = await seedStorageReadFixture(3);
  try {
    const [workflow] = fixture.reader.dashboard.summaryWorkflows();
    assert.ok(workflow !== undefined);
    for (const work of [(): unknown => fixture.reader.authority.runs.listPage({ offset: 0, limit: 50 }),
      () => fixture.reader.authority.runs.listPage({ workflow, offset: 0, limit: 50 }),
      () => fixture.reader.authority.writeIntents.listUnresolved(),
      () => fixture.reader.authority.deletedRuns.listByItem({ workflow, itemId: randomUUID() }),
      () => fixture.reader.authority.failures.listByFingerprint("0".repeat(64))]) {
      for (const { sql } of traceSqliteStatements(work).statements) statements.add(normalizeSql(sql));
    }
  } finally { await fixture.close(); }
  return [...statements];
}
describe("list index plans", () => {
  it("plans each shipped list and lookup it serves through its index, with no temporary sort unless its pin names the bound", async () => {
    const shipped = await shippedStatements();
    const database = new DatabaseSync(":memory:");
    try {
      for (const migration of SQLITE_MIGRATIONS) for (const statement of migration.statements) database.exec(statement);
      for (const statement of literalStatements().tempDdl) database.exec(statement);
      for (const [selector, expected, sortAllowed] of PINNED_PLANS) {
        const matches = shipped.filter(sql => selector.test(sql));
        const [sql] = matches;
        assert.ok(matches.length === 1 && sql !== undefined, `one shipped statement matches ${String(selector)}: ${matches.join(" | ")}`);
        const detail = plan(database, sql);
        assert.match(detail, expected, sql);
        if (sortAllowed === undefined) assert.doesNotMatch(detail, /USE TEMP B-TREE/u, sql);
      }
    } finally { database.close(); }
  }, 120_000);
});
function checkExtraPageReads(fixture: Awaited<ReturnType<typeof trustWorld>>, pages: string[][]) {
  using tagged = new DatabaseSync(fixture.profile.path, { readOnly: true });
  const store = tagged.createTagStore();
  const earlier = tagged.prepare("SELECT id FROM run_failures ORDER BY id");
  const preloaded = reopenForAudit(fixture);
  try {
    assert.throws(() => auditBatchReads(preloaded, pages, false, () => {
      assert.ok(earlier.get());
    }), /page counters/u);
  } finally { preloaded.close(); }
  const batchControl = reopenForAudit(fixture);
  try {
    assert.throws(() => auditBatchReads(batchControl, pages, false, () => {
      assert.equal(store.get`SELECT id FROM run_receipts WHERE run_id = ${"missing"}`, undefined);
    }), /run_receipts page budget/u);
  } finally { batchControl.close(); }
  for (const table of ["run_failures", "run_receipts"]) {
    for (const sql of [`SELECT id FROM main.${table}`, `SELECT f.id FROM runs AS r JOIN ${table} AS f ON f.run_id=r.id`]) {
      const batch = reopenForAudit(fixture);
      try {
        using raw = new DatabaseSync(fixture.profile.path, { readOnly: true });
        assert.throws(() => auditBatchReads(batch, pages, false, () => {
          raw.prepare(sql).all();
        }), new RegExp(table + " page budget", "u"));
      } finally { batch.close(); }
    }
  }
}
it("rejects per-page failure and receipt prepares and accepts connection reuse across pages and reopen", async () => {
  const fixture = await trustWorld();
  try {
    const ids: string[] = [];
    auditStartupReads(fixture.profile.path, 0);
    for (const seed of [10, 20, 30]) {
      const { runId } = fixture.fail(fixture.create(seed), seed + 1).envelope;
      fixture.receipts.ensureReceipt(runId);
      ids.push(runId);
      if (ids.length === 1) auditStartupReads(fixture.profile.path, 1);
    }
    auditStartupReads(fixture.profile.path, ids.length);
    for (const schema of ["run", "native"]) {
      assert.throws(() => auditStartupReads(fixture.profile.path, ids.length, () => validations.repeatNormalized(schema)), /startup counters/u);
    }
    assert.throws(() => auditStartupReads(fixture.profile.path, ids.length, "decode-run-row"),
      /startup counters/u);
    assert.throws(() => auditStartupReads(fixture.profile.path, ids.length, raw => {
      raw.exec("SELECT payload_json FROM run_failures");
    }), /run_failures scan budget/u);
    assert.throws(() => auditStartupReads(fixture.profile.path, ids.length, raw => {
      assert.equal(raw.createTagStore().all`SELECT id FROM runs`.length, ids.length);
    }), /runs scan budget/u);
    assert.throws(() => auditStartupReads(fixture.profile.path, ids.length, {
      sql: "SELECT r.id FROM runs AS r ORDER BY r.id",
    }), /runs scan budget/u);
    assert.throws(() => auditStartupReads(fixture.profile.path, ids.length, {
      name: "extra-run-count", sql: "SELECT count(*) AS count FROM runs",
    }), /runs invariant budget/u);
    assert.throws(() => auditStartupReads(fixture.profile.path, ids.length, {
      replace: "run-owner-exclusivity", sql: " AND (SELECT count(*) FROM runs WHERE outcome IS NOT NULL) >= 0",
    }), /runs invariant budget/u);
    assert.throws(() => auditStartupReads(fixture.profile.path, ids.length, {
      scan: "run_failures", sql: " WHERE (SELECT count(*) FROM run_failures AS again WHERE length(again.payload_json) > 0) >= 0",
    }), /run_failures scan reads/u);
    assert.throws(() => auditStartupReads(fixture.profile.path, ids.length, {
      coverage: true, sql: " AND (SELECT count(*) FROM runs AS again WHERE length(again.lifecycle_json) > 0) >= 0",
    }), /startup counters/u);
    const pages = [[], ids.slice(0, 1), ids.slice(1), []];
    checkExtraPageReads(fixture, pages);
    const repeated = reopenForAudit(fixture);
    try {
      assert.throws(() => auditBatchReads(repeated, pages, true), /expected one prepare per connection, got failures=2 receipts=2/u);
    } finally { repeated.close(); }
    auditBatchReads(fixture.database, pages);
    const reopened = reopenForAudit(fixture);
    try { auditBatchReads(reopened, pages); }
    finally { reopened.close(); }
  } finally { await fixture.dispose(); }
});
describe("SQLite authorizer reads on synthetic tables", () => {
  const expected: Record<string, Record<string, number>> = {
    "fts-config": { run_search_fts_config: 2 },
    "fts": { run_search_fts: 8, run_search: 7 },
    "fts-repeat": { run_search_fts: 8, run_search: 7 },
    "coverage": { run_search: 2, runs: 1 },
    "reverse": { runs: 2, run_search: 1 },
    "ordered": { runs: 3 },
    "owner": { runs: 4 },
    "failure-page": { run_failures: 9, json_each: 1 },
    "schema": { sqlite_master: 8 },
    "tables": { sqlite_master: 4 },
    "native-audit": { command_audits: 6 },
    "native-pause": { commands: 12 },
    "native-run": { commands: 36, run_references: 3 },
    "native-manifest": { commands: 36, run_references: 3 },
    "archive-audit": { command_audits: 16 },
    "archive-pause": { commands: 34 },
    "archive-run": { commands: 118, run_references: 18, history_command_order: 4 },
    "archive-manifest": { commands: 162, run_references: 18, history_command_order: 4 },
  };
  const prepare = createReadPreparer({ DatabaseSync, constants });
  const db = new DatabaseSync(":memory:");
  afterAll(() => db.close());
  const cases: { name: string; reads: Record<string, number> }[] = [];
  function measure(name: string, sql: string) {
    const reads = Object.fromEntries(prepare(db, sql).tables);
    cases.push({ name, reads });
  }
  db.exec(`ATTACH ':memory:' AS history;
    CREATE TABLE runs(id TEXT PRIMARY KEY, lifecycle_json, data);
    CREATE TABLE run_search(run_id TEXT PRIMARY KEY,trace,workflow,subject,actor_id,ocr_subject_terms);
    CREATE VIRTUAL TABLE run_search_fts USING fts5(run_id,trace,workflow,subject,actor,ocr_subject_terms,tokenize='trigram case_sensitive 1');
    CREATE TABLE run_failures(id TEXT PRIMARY KEY,run_id,fingerprint,code,payload_json,resolution_json,resolution_version,created_at);`);
  measure("fts-config", "SELECT v FROM run_search_fts_config WHERE k='secure-delete'");
  const differences = ["run_id", "trace", "workflow", "subject", "actor", "ocr_subject_terms"]
    .map(key => "f." + key + " IS NOT " + (key === "actor" ? "lower(s.actor_id)" : "s." + key));
  const fts = `SELECT 1 FROM run_search_fts f LEFT JOIN run_search s USING(run_id) WHERE ${differences.join(" OR ")}
    UNION ALL SELECT 1 FROM run_search_fts GROUP BY run_id HAVING count(*) != 1
    UNION ALL SELECT 1 WHERE (SELECT count(*) FROM run_search_fts) != (SELECT count(*) FROM run_search) LIMIT 1`;
  measure("fts", fts);
  measure("fts-repeat", fts);
  measure("coverage", "SELECT 1 FROM runs a LEFT JOIN run_search b ON a.id=b.run_id WHERE b.run_id IS NULL LIMIT 1");
  measure("reverse", "SELECT 1 FROM run_search b LEFT JOIN runs a ON a.id=b.run_id WHERE a.id IS NULL LIMIT 1");
  measure("ordered", "SELECT * FROM runs ORDER BY id");
  measure("owner", "SELECT * FROM runs WHERE id=?");
  measure("failure-page", "SELECT * FROM run_failures WHERE run_id IN (SELECT value FROM json_each(?)) ORDER BY created_at,id");
  measure("schema", "SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY type,name");
  measure("tables", "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name");
  const definitions = {
    commands: "id,family,actor_id,parent_id,target_id,request_digest,request_json,state,outcome_json,created_at,updated_at",
    command_audits: "id,command_id,code,payload_json,created_at",
    run_references: "run_id,table_name,row_key",
  };
  for (const [name, columns] of Object.entries(definitions)) {
    for (const schema of ["main", "history"]) db.exec(`CREATE TABLE ${schema}.${name}(${columns})`);
  }
  for (const mode of ["native", "archive"]) {
    if (mode === "archive") {
      for (const [name, columns] of Object.entries(definitions)) {
        db.exec(`CREATE TEMP VIEW ${name} AS SELECT ${columns} FROM main.${name} UNION ALL SELECT ${columns} FROM history.${name}`);
      }
      db.exec(`CREATE TEMP VIEW history_command_order AS SELECT id AS k,0 AS src,rowid AS n FROM history.commands
        UNION ALL SELECT id,1,rowid FROM main.commands`);
    }
    measure(mode + "-audit", "SELECT * FROM command_audits WHERE command_id=? ORDER BY id");
    measure(mode + "-pause", "SELECT * FROM commands WHERE id=?");
    const fields = ["id", "request_json", "target_id", "request_json", "outcome_json", "outcome_json", "outcome_json",
      "outcome_json", "request_json", "request_json", "request_json", "request_json", "request_json", "request_json",
      "request_json", "request_json", "request_json"];
    const clauses = {
      run: `+family='a' AND id IN (SELECT json_extract(row_key,'$[0]') FROM run_references WHERE +table_name='x' AND run_id=?)
        AND ? IN (target_id,request_json,outcome_json,request_json)`,
      manifest: `family='a' AND request_json=? AND id IN (SELECT json_extract(row_key,'$[0]') FROM run_references
        WHERE table_name='x' AND row_key IN (SELECT json_array(id) FROM commands WHERE family='a' AND request_json=?))`,
    };
    for (const [shape, clause] of Object.entries(clauses)) {
      const project = `SELECT commands.*,json_array(${fields.join(",")}) AS data FROM commands WHERE ${clause} AND request_json IN ('a','b')`;
      measure(mode + "-" + shape, mode === "native" ? project + " ORDER BY commands.rowid"
        : `WITH c AS MATERIALIZED (${project}) SELECT c.* FROM history_command_order o CROSS JOIN c ON c.id=o.k
          WHERE o.k IN (SELECT id FROM c) ORDER BY o.src,o.n`);
    }
  }
  it.each(cases)("pins the $name read counts", ({ name, reads }) => assert.deepEqual(reads, expected[name]));
});
