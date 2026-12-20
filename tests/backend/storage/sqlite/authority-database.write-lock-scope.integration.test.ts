import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, describe, it, vi } from "vitest";
import { createTimelineEmitter } from "../../../../src/backend/storage/events/timeline-emitter.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { createProfileFixtureSet } from "../../../support/helpers/admission-fixture.js";
import { runRecordOf } from "../../../support/helpers/backend/dashboard-harness.js";
import { AuthorityDatabase } from "../../../support/helpers/synthetic-storage-admission.js";
import { AuthorityWriterBusyError } from "../../../../src/backend/storage/sqlite/authority-errors.js";
import { validateAuthorityStore } from "../../../../src/backend/storage/sqlite/authority-change-admission.js";
import { sourceBoundHarness } from "../../../support/fixtures/integration/source-bound-fixtures.js";
import { CONFIG_SNAPSHOT } from "../../../support/fixtures/phase1c-contract-fixtures.js";

const profileFixtures = createProfileFixtureSet();
afterAll(() => profileFixtures.close());
afterEach(() => { vi.restoreAllMocks(); });

const clock = manualClock(new Date("2026-08-28T16:00:00.000Z"));
const WHOLE_STORE = /\b(?:settings_snapshots|command_audits|workbook_\w+)\b/u;
const AUDIT_BY_RUN = /\bFROM run_references AS reference (?:JOIN command_audits AS source|CROSS JOIN command_audits AS audit) ON [^\n]+ WHERE reference\.run_id\s*=\s*\?/u;
const AUDIT_BY_CHANGED_RUNS = /\bFROM runs AS run\s+WHERE run\.id IN \(SELECT value FROM json_each\(\?\)\)[\s\S]+FROM run_references AS reference CROSS JOIN command_audits AS audit[^\n]+\s+WHERE reference\.run_id = run\.id\b/u;
const scopedAudit = (sql: string) => AUDIT_BY_RUN.test(sql) || AUDIT_BY_CHANGED_RUNS.test(sql);
const wholeStore = (sql: string) => WHOLE_STORE.test(sql) && !scopedAudit(sql);
const LOG_READ = /\bFROM authority_changes WHERE seq>\?/u;
const PEER_ROW = /^SELECT \* FROM run_evidence WHERE cursor=\?$/u;
const evidenceRun = runRecordOf({ seed: 7 });

function appendEvidence(database: AuthorityDatabase, gate: string) {
  const { workflow, runId, attempt, traceId } = evidenceRun.envelope;
  createTimelineEmitter({ repository: database.authority.timelineEvents, clock }).emit({
    t: "gate.opened", ts: clock.now().toISOString(), workflow, runId, attempt, traceId, spanPath: traceId, gate,
  });
}

function seedEvidenceOwner(database: AuthorityDatabase): void {
  database.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
  assert.equal(database.authority.runs.enqueue(evidenceRun).state, "inserted");
}

function traceSql(work: () => void): string[] {
  const exec = vi.spyOn(DatabaseSync.prototype, "exec"), prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
  try {
    work();
    return [exec, prepare].flatMap(spy => spy.mock.calls.map(([sql], index) => ({ sql, order: spy.mock.invocationCallOrder[index] ?? 0 })))
      .sort((left, right) => left.order - right.order).map(call => call.sql);
  } finally { vi.restoreAllMocks(); }
}

function underWriteLock(statements: readonly string[]): string[] {
  const begin = statements.indexOf("BEGIN IMMEDIATE"), commit = statements.indexOf("COMMIT", begin);
  assert.ok(begin >= 0 && commit > begin, "the traced work commits one write transaction");
  return statements.slice(begin + 1, commit);
}

async function peers() {
  const profile = await profileFixtures.create();
  const database = AuthorityDatabase.open({ path: profile.path, busyTimeoutMs: 1000, migrationOwner: "write-lock-scope" }, { clock });
  seedEvidenceOwner(database);
  const peer = AuthorityDatabase.open({ path: profile.path, busyTimeoutMs: 1000, migrationOwner: "write-lock-scope-peer" }, { clock });
  appendEvidence(database, "own-first");
  appendEvidence(peer, "peer-commit");
  return { profile, database, peer, async close() { peer.close(); database.close(); await profile.close(); } };
}

describe("authority write lock scope", () => {
  it("starts both open-time audit checks with the run references before reading command audits", async () => {
    const h = await sourceBoundHarness();
    try {
      h.start(h.proposal());
      using raw = new DatabaseSync(h.authorityPath, { readOnly: true });
      const queries = traceSql(() => validateAuthorityStore(raw)).filter(sql => sql.includes("command_audits AS audit"));
      assert.equal(queries.length, 2);
      for (const sql of queries) {
        assert.match(sql, /FROM run_references AS reference CROSS JOIN command_audits AS audit/u);
        const plan = raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map(row => String(row.detail));
        const reference = plan.findIndex(step => /^(?:SCAN|SEARCH) reference\b/u.test(step));
        assert.ok(reference >= 0 && plan.findIndex(step => /^(?:SCAN|SEARCH) audit\b/u.test(step)) > reference, plan.join(", "));
      }
    } finally { await h.dispose(); }
  });

  it("appends durable run evidence after a peer commit without whole-store reads under the write lock", async () => {
    const f = await peers();
    try {
      const statements = traceSql(() => { appendEvidence(f.database, "traced"); });
      assert.deepEqual(underWriteLock(statements).filter(wholeStore), []);
    } finally { await f.close(); }
  });

  it("validates the peer's logged closure before the write lock when registering search declarations, and nothing under it", async () => {
    const f = await peers();
    try {
      const run = evidenceRun.envelope;
      const statements = traceSql(() => { f.database.dashboard.registerRunSearchDeclarations([{ workflow: run.workflow, version: run.descriptorVersion,
        contractFingerprint: run.contractFingerprint, subjectProjection: null }]); });
      const begin = statements.indexOf("BEGIN IMMEDIATE"), logRead = statements.findIndex(sql => LOG_READ.test(sql));
      assert.ok(logRead >= 0 && logRead < begin, "the logged changes are read and validated before BEGIN IMMEDIATE");
      assert.ok(statements.slice(logRead, begin).some(sql => PEER_ROW.test(sql)), "the peer's logged row is re-validated before the lock");
      assert.deepEqual(statements.filter(wholeStore), []);
      assert.deepEqual(underWriteLock(statements).filter(sql => LOG_READ.test(sql) || PEER_ROW.test(sql) || scopedAudit(sql)), []);
    } finally { await f.close(); }
  });

  it("validates the closure of the peer's logged keys on a search read after a peer commit", async () => {
    const f = await peers();
    try {
      const statements = traceSql(() => { f.database.authority.runs.search({ q: "", scope: "run", facets: {}, limit: 10 }); });
      assert.ok(statements.some(sql => LOG_READ.test(sql)));
      assert.ok(statements.some(sql => PEER_ROW.test(sql)));
      assert.deepEqual(statements.filter(wholeStore), []);
    } finally { await f.close(); }
  });

  it("names a busy write and writes nothing", async () => {
    const profile = await profileFixtures.create();
    const database = AuthorityDatabase.open({ path: profile.path, busyTimeoutMs: 50, migrationOwner: "write-lock-busy" }, { clock });
    const raw = new DatabaseSync(profile.path);
    try {
      seedEvidenceOwner(database);
      const count = () => Number(raw.prepare("SELECT count(*) AS n FROM run_evidence").get()?.n);
      const before = count();
      raw.exec("BEGIN IMMEDIATE");
      let thrown: unknown;
      try { appendEvidence(database, "busy"); }
      catch (error) { thrown = error; }
      raw.exec("ROLLBACK");
      assert.ok(thrown instanceof AuthorityWriterBusyError);
      assert.equal(thrown.code, "DATABASE_WRITER_UNAVAILABLE");
      assert.ok(thrown.cause instanceof Error && "errcode" in thrown.cause);
      assert.equal(thrown.cause.errcode, 5);
      assert.equal(count(), before);
    } finally { raw.close(); database.close(); await profile.close(); }
  });
});
