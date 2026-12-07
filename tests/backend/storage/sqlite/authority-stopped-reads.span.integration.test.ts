import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { describe, it, vi } from "vitest";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { SpanAuthorityRunRootSchema } from "../../../../src/backend/storage/sqlite/index.js";
import { RunRecordSchema } from "../../../../src/models/run/record.js";
import { NOW, UUID_7, UUID_8 } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { QUEUED_RUN } from "../../../support/fixtures/phase1f-run-fixtures.js";
import { testRunService } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { CLOCK, admissionFor, openDatabase, restoreMissingTriggers, testRoot } from "./storage-recovery-fixtures.js";

function spanAuthorityRoot(runInput: unknown = QUEUED_RUN) {
  const run = RunRecordSchema.parse(runInput);
  return SpanAuthorityRunRootSchema.parse({
    runId: run.envelope.runId,
    workflow: run.envelope.workflow,
    itemId: run.envelope.itemId,
    traceId: run.envelope.traceId,
    spanPath: run.envelope.traceId,
    parentRunId: run.envelope.parent?.runId,
    shape: run.envelope.shape,
    priority: run.envelope.priority,
    dryRun: run.envelope.dryRun,
    retryOf: run.envelope.retryOf,
    descriptorVersion: run.envelope.descriptorVersion,
    contractFingerprint: run.envelope.contractFingerprint,
    resolvedInstance: run.envelope.resolvedInstance,
    configFingerprint: run.envelope.configFingerprint,
    configSnapshotId: run.envelope.configSnapshotId,
    queuedAt: run.envelope.enqueuedAt,
    reconstructed: false,
    initialAttempt: run.envelope.attempt,
    finalAttempt: run.envelope.attempt,
    streamIssues: [],
  });
}

function inspectNativeSpanAuthorityReads<Result>(inspect: () => Result): Result {
  const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
  const exec = vi.spyOn(DatabaseSync.prototype, "exec");
  const readers = [vi.spyOn(StatementSync.prototype, "all"), vi.spyOn(StatementSync.prototype, "get"),
    vi.spyOn(StatementSync.prototype, "iterate"), vi.spyOn(StatementSync.prototype, "run")];
  try {
    const snapshot = inspect();
    const attemptedSql = [...prepare.mock.calls, ...exec.mock.calls].map(([sql]) => sql);
    const retiredSql = attemptedSql.filter(sql => /\b(?:archived_runs|workflow_runs)\b/iu.test(sql)
      || (/\bdeleted_runs\b/iu.test(sql) && /\brecord_(?:key|json)\b/iu.test(sql)));
    assert.deepEqual(retiredSql, [], "retired archive SQL");

    const sqlByStatement = new Map<StatementSync, string>();
    for (const [index, result] of prepare.mock.results.entries()) {
      const sql = prepare.mock.calls[index]?.[0];
      if (result.type === "return" && sql !== undefined) sqlByStatement.set(result.value, sql);
    }
    const executedSql = [...readers.flatMap(reader => reader.mock.contexts.map(statement => {
      assert.ok(statement instanceof StatementSync);
      const sql = sqlByStatement.get(statement);
      assert.ok(sql, "SQLite statement was prepared inside the inspection");
      return sql;
    })), ...exec.mock.calls.map(([sql]) => sql)];
    assert.deepEqual(executedSql.filter(sql => /\bFROM\s+runs\b|\bFROM\s+deleted_runs\s+WHERE\b/iu.test(sql)), [
      "SELECT * FROM runs ORDER BY id LIMIT 500",
      "SELECT * FROM deleted_runs WHERE run_id=?",
      "SELECT * FROM deleted_runs WHERE run_id=?",
      "SELECT * FROM runs ORDER BY id",
    ], "native span authority reads");
    return snapshot;
  } finally {
    for (const reader of readers) reader.mockRestore();
    exec.mockRestore();
    prepare.mockRestore();
  }
}

describe("fail-closed degraded boot and read-only doctor", () => {
  it("returns span resolutions with the authority identity from their read snapshot", async () => {
    const root = await testRoot();
    const authorityPath = join(root, "state.db");
    const database = openDatabase(authorityPath);
    database.authority.runs.enqueue(QUEUED_RUN);
    const authority = AuthorityDatabase.stopped.inspectExistingReadOnly(admissionFor(authorityPath), authorityPath);

    const snapshot = AuthorityDatabase.stopped.inspectSpanRunAuthorityReadOnly(
      admissionFor(authorityPath), authorityPath,
      [spanAuthorityRoot()],
    );

    assert.deepEqual(snapshot, {
      tombstoneOrdinalFindings: [],
      authorityGeneration: authority.authorityGeneration,
      authorityContentFingerprint: authority.authorityContentFingerprint,
      liveRunCount: 1,
      missingSpanRunIds: [],
      malformedRecords: [],
      resolutions: [{ state: "live", runId: QUEUED_RUN.envelope.runId }],
    });
  });

  it("uses native run and tombstone queries without retired archive SQL", async () => {
    const root = await testRoot();
    const authorityPath = join(root, "state.db");
    const database = openDatabase(authorityPath);
    const secondRun = RunRecordSchema.parse({
      ...QUEUED_RUN,
      envelope: {
        ...QUEUED_RUN.envelope,
        runId: UUID_7,
        itemId: UUID_8,
        traceId: "pl-170000-7777",
      },
    });
    database.authority.runs.enqueue(QUEUED_RUN);
    database.authority.runs.enqueue(secondRun);
    const snapshot = inspectNativeSpanAuthorityReads(() => AuthorityDatabase.stopped.inspectSpanRunAuthorityReadOnly(
      admissionFor(authorityPath), authorityPath,
      [spanAuthorityRoot(QUEUED_RUN), spanAuthorityRoot(secondRun)],
    ));
    assert.deepEqual(snapshot.resolutions.map(({ state }) => state), ["live", "live"]);
  });

  it.each(["queue", "storage"] as const)("resolves a span root whose run carries a %s tombstone as deleted", async (origin) => {
    const root = await testRoot();
    const authorityPath = join(root, "state.db");
    const database = openDatabase(authorityPath);
    database.authority.runs.enqueue(QUEUED_RUN);
    const terminal = database.authority.runs.transition({
      runId: QUEUED_RUN.envelope.runId,
      expectedVersion: QUEUED_RUN.version,
      lifecycle: { state: "terminal", outcome: "cancelled", endedAt: NOW },
      now: NOW,
    });
    if (terminal.state !== "applied") throw new Error("delete fixture could not terminalize its run");
    if (origin === "queue") {
      database.authority.commands.insert({commandId:UUID_7,requestedAt:NOW,requestedBy:"local-operator",source:"queue",
        family:"run",type:"delete",target:{runId:QUEUED_RUN.envelope.runId,expectedVersion:terminal.run.version}});
      database.authority.runs.delete({
        runId: QUEUED_RUN.envelope.runId, origin, commandId: UUID_7, cascadeRunIds: [QUEUED_RUN.envelope.runId], now: NOW,
      });
    } else {
      assert.equal(testRunService(database, CLOCK).clearHistory({ commandId: UUID_7 }).state, "cleared");
    }

    const snapshot = AuthorityDatabase.stopped.inspectSpanRunAuthorityReadOnly(admissionFor(authorityPath), authorityPath, [spanAuthorityRoot()]);

    assert.equal(snapshot.liveRunCount, 0);
    assert.deepEqual(snapshot.missingSpanRunIds, []);
    assert.deepEqual(snapshot.malformedRecords, []);
    assert.deepEqual(snapshot.resolutions, [{
      state: "deleted",
      runId: QUEUED_RUN.envelope.runId,
      workflow: QUEUED_RUN.envelope.workflow,
      traceId: QUEUED_RUN.envelope.traceId,
      origin,
      commandId: UUID_7,
      deletedAt: NOW,
    }]);
  });

  it("refuses a tombstone whose stored record fails its strict schema", async () => {
    const root = await testRoot();
    const authorityPath = join(root, "state.db");
    const database = openDatabase(authorityPath);
    database.authority.runs.enqueue(QUEUED_RUN);
    const terminal = database.authority.runs.transition({
      runId: QUEUED_RUN.envelope.runId,
      expectedVersion: QUEUED_RUN.version,
      lifecycle: { state: "terminal", outcome: "cancelled", endedAt: NOW },
      now: NOW,
    });
    if (terminal.state !== "applied") throw new Error("delete fixture could not terminalize its run");
    database.authority.commands.insert({commandId:UUID_7,requestedAt:NOW,requestedBy:"local-operator",source:"queue",
      family:"run",type:"delete",target:{runId:QUEUED_RUN.envelope.runId,expectedVersion:terminal.run.version}});
    database.authority.runs.delete({
      runId: QUEUED_RUN.envelope.runId, origin: "queue", commandId: UUID_7, cascadeRunIds: [QUEUED_RUN.envelope.runId], now: NOW,
    });
    const raw = new DatabaseSync(authorityPath);
    const deletedTrigger = raw.prepare("SELECT name,sql FROM sqlite_schema WHERE type='trigger' AND name='deleted_runs_identity'").all();
    raw.exec("DROP TRIGGER deleted_runs_identity");
    raw.prepare("UPDATE deleted_runs SET receipt_json = ? WHERE run_id = ?")
      .run(JSON.stringify({ family: "deleted" }), QUEUED_RUN.envelope.runId);
    restoreMissingTriggers(raw,deletedTrigger);
    raw.close();

    const snapshot = AuthorityDatabase.stopped.inspectSpanRunAuthorityReadOnly(admissionFor(authorityPath), authorityPath, [spanAuthorityRoot()]);

    assert.deepEqual(snapshot.resolutions, [{
      state: "malformed",
      runId: QUEUED_RUN.envelope.runId,
      table: "deleted_runs",
      summary: "deletion receipt failed native row or span identity validation",
    }]);
  });
});
