import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it } from "vitest";
import { countUcsdLoginRows, openLogDatabases } from "../../../../src/backend/storage/sqlite/profile-local-databases.js";
import { randomUUID } from "node:crypto";
import { runQueuedSpanEvent } from "../../../../src/backend/runs/commands/run-queued-span.js";
import { timelineEventColumns } from "../../../../src/backend/storage/sqlite/timeline-repository.js";
import { TimelineEventRecordSchema } from "../../../../src/models/events/timeline.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../src/rules/identity/ids.js";
import { ATOMIC_WRITE_COMMIT, UUID_7, WRITE_ATTEMPT, WRITE_INTENT_ATTEMPTING } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";
import { openConfirmedRetentionDatabase } from "../../../support/helpers/storage/confirmed-retention-fixtures.js";
import { currentAtomicWriteFixture } from "../../../support/helpers/timeline-write-fixture.js";


it("counts UCSD login rows through a read-only database and preserves missing or unreadable states", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "profile-login-count-")));
  const path = join(root, "Login Data");
  try {
    assert.equal(countUcsdLoginRows(path), "absent");
    assert.equal(countUcsdLoginRows(root), "unreadable");
    const database = new DatabaseSync(path);
    try {
      database.exec("CREATE TABLE logins (origin_url TEXT, username_value TEXT)");
      const insert = database.prepare("INSERT INTO logins VALUES (?, ?)");
      insert.run("https://fixture-sqlite.ucsd.edu/", "alex@fixture-mail.example.org");
      insert.run("https://fixture-mail.example.org/", "alex@ucsd.edu");
      insert.run("https://fixture-mail.example.org/", "alex@fixture-mail.example.org");
    } finally { database.close(); }
    const before = readFileSync(path);
    assert.equal(countUcsdLoginRows(path), 2);
    assert.deepEqual(readFileSync(path), before);
    const update = new DatabaseSync(path);
    try { update.exec("DELETE FROM logins"); } finally { update.close(); }
    assert.equal(countUcsdLoginRows(path), 0);
    const missingColumn = new DatabaseSync(path);
    try { missingColumn.exec("DROP TABLE logins; CREATE TABLE logins (other TEXT)"); } finally { missingColumn.close(); }
    assert.equal(countUcsdLoginRows(path), "unreadable");
    writeFileSync(path, "not a database");
    assert.equal(countUcsdLoginRows(path), "unreadable");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it("replays every eligible durable evidence kind and excludes confirmations, expired rows and tombstones", async () => {
  const profile = await createBoundProfileFixture();
  try {
    const { database, run } = openConfirmedRetentionDatabase({ path: profile.path, ts: "2026-09-08T12:00:00.000Z",
      commit: currentAtomicWriteFixture(ATOMIC_WRITE_COMMIT), intent: WRITE_INTENT_ATTEMPTING, attempt: WRITE_ATTEMPT });
    try {
      const confirmation = database.authority.timelineEvents.page({ limit: 100 }).find(row => row.payload.kind === "operation-confirmed");
      assert.ok(confirmation?.payload.kind === "operation-confirmed");
      const { checkpoint, writeAttemptId } = confirmation.payload;
      const { runId, workflow, attempt, traceId } = run.envelope;
      const at = confirmation.recordedAt, digest = "a".repeat(64);
      const owner = { runId, workflow, attempt, traceId };
      const activity = { ...owner, activityId: UUID_7, operation: "parked-write-check", nodeId: checkpoint.nodeId,
        writeIntentId: WRITE_INTENT_ATTEMPTING.writeIntentId, writeAttemptId, generation: 1, openedAt: at };
      const span = { ...owner, spanPath: traceId, ts: at, pid: process.pid };
      const payloads = [
        { ...activity, kind: "recovery-activity-started" }, { ...activity, kind: "recovery-activity-ended", endedAt: at },
        ...["checkpoint-recorded", "checkpoint-replayed"].map(kind => ({ kind, runId, workflow, attempt, claimGeneration: checkpoint.claimGeneration, checkpoint })),
        { ...owner, kind: "write-parked", nodeId: checkpoint.nodeId, writeIntentId: activity.writeIntentId, generation: 1 },
        { ...owner, kind: "workbook-write-recorded", claimGeneration: 1, libraryId: "fixture", operationId: "fixture", receiptDigest: digest, at },
        { ...owner, kind: "workbook-reference-row-selected", gateId: "fixture", commandId: UUID_7, referenceDigest: digest,
          checkpointDigest: digest, key: "fixture", sheetId: "fixture", rowId: "fixture", at },
        { kind: "failure-resolution", runId, workflow, failureId: UUID_7, commandId: UUID_7, actorId: "local-operator", action: "resolve", annotationVersion: 2, at },
        ...[
          { ...runQueuedSpanEvent({ run, actorId: LOCAL_OPERATOR_ACTOR_ID, title: "Synthetic replay" }), pid: process.pid },
          { ...span, t: "gate.opened", gate: "fixture" }, { ...span, t: "gate.resolved", gate: "fixture", resolutionKey: "approved", resultHash: digest },
          { ...span, t: "transaction.fenced", node: checkpoint.nodeId, taskId: WRITE_INTENT_ATTEMPTING.taskId },
          { ...span, t: "data.observed", nodeId: checkpoint.nodeId, taskId: WRITE_INTENT_ATTEMPTING.taskId, observedAt: at,
            points: [{ direction: "read", field: "fixture", values: [{ key: "fixture", state: "redacted", classification: "secret", transform: "drop" }] }] },
          { ...span, t: "run.requeued", cause: "recovery", nextAttempt: attempt + 1 },
          { ...span, t: "span.ended", kind: "run", outcome: "done" },
          { ...span, t: "gate.opened", gate: "expired-fixture" },
        ].map(event => ({ kind: "span", event })),
      ];
      using state = new DatabaseSync(profile.path);
      const ids = payloads.map((payload, index) => {
        const eventId = payload.kind === "recovery-activity-started" ? activity.activityId : randomUUID();
        const occurredAt = "event" in payload ? payload.event.ts : payload.kind === "checkpoint-recorded" ? checkpoint.writtenAt : at;
        const record = TimelineEventRecordSchema.parse({ ...confirmation, eventId, occurredAt, cursor: 1000 + index, payload });
        const columns = timelineEventColumns(record);
        state.prepare(`INSERT INTO run_evidence(${Object.keys(columns).join(",")}) VALUES(${Object.keys(columns).map(() => "?").join(",")})`)
          .run(...Object.values(columns));
        return eventId;
      });
      const logs = openLogDatabases(profile.path, profile.stateRoot);
      try {
        using timeline = new DatabaseSync(join(profile.stateRoot, "timeline.db"));
        const expiredId = ids.at(-1);
        assert.ok(expiredId);
        timeline.prepare("INSERT INTO expired_run_evidence(id,run_id) VALUES(?,?)").run(expiredId, runId);
        logs.reconcile(true);
        const replayedIds = () => timeline.prepare("SELECT id FROM timeline_events WHERE run_id=? ORDER BY cursor").all(runId).map(({ id }) => id);
        const replayed = replayedIds();
        database.authority.commands.insert({ commandId: UUID_7, requestedAt: at, requestedBy: "local-operator", source: "queue",
          family: "run", type: "delete", target: { runId, expectedVersion: run.version } });
        state.prepare(`INSERT INTO deleted_runs(run_id,workflow,item_id,attempt,trace_id,command_id,deleted_at,cleanup_state,receipt_json,files_json)
          VALUES(?,?,?,?,?,?,?,'pending','{}','[]')`).run(runId, workflow, run.envelope.itemId, attempt, traceId, UUID_7, at);
        logs.reconcile(true);
        assert.deepEqual({ included: replayed.filter(id => typeof id === "string" && ids.includes(id)),
          confirmation: replayed.includes(confirmation.eventId), afterTombstone: replayedIds() },
        { included: ids.slice(0, -1), confirmation: false, afterTombstone: [] });
      } finally { logs.close(); }
    } finally { database.close(); }
  } finally { await profile.close(); }
});
