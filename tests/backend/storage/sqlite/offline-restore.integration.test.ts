import { profileBrowserClosure } from "../../../../src/backend/runtime/browser/profile-browser-closure.js";
import { createBoundProfileFixture, boundProfileCredentials } from "../../../support/helpers/admission-fixture.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { createNotificationInbox } from "../../../../src/backend/runs/notifications/inbox.js";
import { createDebugEventWriter } from "../../../../src/backend/logs/debug-events.js";
import { createNoteTimelineWriter } from "../../../../src/backend/storage/events/note-timeline-writer.js";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { AuthorityBackupService, backupLogPaths, verifyBackupManifestAtPath } from "../../../../src/backend/storage/sqlite/backup-service.js";
import { OfflineAuthorityRestoreService } from "../../../../src/backend/storage/sqlite/offline-restore.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION } from "../../../../src/backend/storage/sqlite/migrations.js";
import { openLogDatabases } from "../../../../src/backend/storage/sqlite/profile-local-databases.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../src/rules/identity/ids.js";
import { sequentialIdFactory } from "../../../support/fixtures/phase1f-run-fixtures.js";
import { historyEditToken, seedAssistantPhaseOne } from "../../../support/helpers/assistant-m1-history-fixture.js";
import { captureLogs } from "../../../support/helpers/storage/captured-logs.js";

{

describe("corruption → degraded → automatic restore → rebuild", () => {

  it("restores exact inbox, source and health metadata through the real backup/restore boundary", async () => {
    const profile = await createBoundProfileFixture(), admission = profile.admission;
    const root = profile.stateRoot, path = profile.path;
    const clock = manualClock(new Date("2026-09-10T20:00:00Z"));
    const f = { root, path, clock, input: { processLockRoot: join(profile.workspace, rebuildRuntimeIsolation.processLockRoot) } };
    try {
      const open = () => AuthorityDatabase.open(profile.admission, { path: f.path, busyTimeoutMs: 250, migrationOwner: "notification-restore" },
        { clock: f.clock, credentials: boundProfileCredentials(profile.admission) });
      let db = open();
      const inbox = createNotificationInbox({ authority: db, clock: f.clock, ids: sequentialIdFactory("a"), actorId: "local-operator" });
      const event = { kind: "storage-degraded", concern: "disk-space", state: "degraded", diagnosticFingerprint: "a".repeat(64) };
      const report = await inbox.publish(event); inbox.markRead(report.notification.notificationId, 1);
      db.withAuthorityTransaction(repos => repos.notificationHealth.put({ concern: "disk-space", active: true, occurrence: 1, samples: [], observedAt: f.clock.now().toISOString(), createdAt: f.clock.now().toISOString() }));
      const captured = captureLogs(db);
      createNoteTimelineWriter({ repository: db.authority.timelineEvents, clock }).emitNote({
        workflow: "person-lookup", address: { workerId: "person-lookup-worker-1", spanPath: "worker" },
        level: "step", message: "Present in the backup",
      });
      createDebugEventWriter({ repository: db.authority.timelineEvents, clock, build: "test" }).emit({
        category: "worker", phase: "settled", area: "restore-test", correlationId: randomUUID(),
      });
      const logFiles = openLogDatabases(f.path, f.root);
      try { logFiles.reconcile(); logFiles.apply(captured.mutations); } finally { logFiles.close(); }
      const expected = { row: inbox.get(report.notification.notificationId), sources: db.authority.notificationPublications.list(), health: db.authority.notificationHealth.get("disk-space") };
      db.close();
      const backupDb = open();
      const backup = await new AuthorityBackupService(admission, backupDb.backup, { directory: join(root, "backups", "authority") }, clock)
        .request({ trigger: "schema-migration", requiredGeneration: backupDb.getMeta().authorityGeneration });
      backupDb.close();
      db = open(); db.authority.notifications.updateState({ notificationId: report.notification.notificationId, expectedVersion: 2, status: "unread", snooze: { state: "not-snoozed" }, updatedAt: f.clock.now().toISOString() }); db.close();


      const operation = admission.machine.acquireOfflineMaintenance();
      const manifest = backup.manifests[0]; expect(manifest).toBeDefined();
      assert.ok(manifest.manifestVersion === 4 && manifest.logFiles !== undefined);
      const backupLogs = backupLogPaths(join(f.root, "backups", "authority", manifest.backupFileName));
      let tamperDuringStaging = false;
      const restore = new OfflineAuthorityRestoreService(profileBrowserClosure, admission, { authorityPath: f.path, suspectDirectory: join(f.root,
        "backups", "suspects"), busyTimeoutMs: 250, processLockRoot: f.input.processLockRoot}, async (stagedPath, restoreAdmission) => {
        const stagedAdmission = admission.stopped.stoppedRestoreProjection(stagedPath, restoreAdmission);
        try {
          const staged = AuthorityDatabase.stopped.openStoppedRestoreProjection({ admission: stagedAdmission,
            input: { path: stagedPath, busyTimeoutMs: 250, migrationOwner: "notification-projection-proof" }, clock: f.clock });
          staged.close();
        } finally { stagedAdmission.release(); }
      }, f.clock, {
        copyFile(source, target) {
          copyFileSync(source, target);
          if (tamperDuringStaging && target.endsWith(".sqlite.tmp")) writeFileSync(backupLogs[0], "damaged during staging");
        },
        atomicReplace: renameSync,
      }, boundProfileCredentials(admission));
      const manifestPath = join(root, "backups", "authority", `${manifest.backupFileName}.manifest.json`);
      const originalAuthority = readFileSync(path);
      const originalBackupLog = readFileSync(backupLogs[0]);
      writeFileSync(backupLogs[0], "damaged backup");
      await assert.rejects(restore.restore({ manifestPath }, operation), /backup-log-file-unverified/u);
      assert.deepEqual(readFileSync(path), originalAuthority);
      writeFileSync(backupLogs[0], originalBackupLog);
      tamperDuringStaging = true;
      await assert.rejects(restore.restore({ manifestPath }, admission.machine.acquireOfflineMaintenance()), /backup-log-file-unverified/u);
      assert.equal(existsSync(join(profile.workspace, ".tracker", "control", "journal.json")), false);
      assert.deepEqual(readFileSync(path), originalAuthority);
      tamperDuringStaging = false;
      writeFileSync(backupLogs[0], originalBackupLog);
      for (const name of ["timeline", "dashboard"]) {
        writeFileSync(join(root, `${name}.db`), "damaged live log", { mode: 0o600 });
        writeFileSync(join(root, `${name}.db-wal`), "stale live WAL", { mode: 0o600 });
      }
      await restore.restore({ manifestPath }, admission.machine.acquireOfflineMaintenance());
      for (const [name, table, index] of [["timeline", "timeline_events", 0], ["dashboard", "debug_events", 1]] as const) {
        using restoredLog = new DatabaseSync(join(root, `${name}.db`), { readOnly: true });
        using backedUpLog = new DatabaseSync(backupLogs[index], { readOnly: true });
        const query = `SELECT id, payload_json FROM ${table} ORDER BY cursor`;
        assert.ok(backedUpLog.prepare(query).all().length > 0);
        assert.deepEqual(restoredLog.prepare(query).all(), backedUpLog.prepare(query).all());
      }
      assert.throws(() => admission.assertProfileRuntime(), /profile-restore-context-expired/u);
      profile.renewAfterRestore();
      db = open();
      try {
        expect({ row: db.authority.notifications.get(report.notification.notificationId), sources: db.authority.notificationPublications.list(), health: db.authority.notificationHealth.get("disk-space") }).toEqual(expected);
        expect((await createNotificationInbox({ authority: db, clock: f.clock, ids: sequentialIdFactory("a"), actorId: "local-operator" }).publish(event)).durable).toBe("existing");
      } finally { db.close(); }
    } finally { await profile.close(); }
  });
});
}

{

describe("assistant history through backup and restore", () => {
  function assistantRows(path: string, conversationId: string) {
    using raw = new DatabaseSync(path, { readOnly: true });
    return {
      messages: raw.prepare("SELECT * FROM assistant_messages WHERE conversation_id=? ORDER BY ordinal").all(conversationId),
      proposals: raw.prepare("SELECT * FROM assistant_proposals ORDER BY id").all(),
      rows: raw.prepare("SELECT * FROM assistant_proposal_rows ORDER BY id").all(),
      claims: raw.prepare("SELECT * FROM assistant_session_claims ORDER BY action_id").all(),
      chains: raw.prepare("SELECT * FROM assistant_chains WHERE conversation_id=? ORDER BY id").all(conversationId),
      steps: raw.prepare("SELECT step.* FROM assistant_chain_steps step JOIN assistant_chains chain ON chain.id=step.chain_id WHERE chain.conversation_id=? ORDER BY step.ordinal").all(conversationId),
    };
  }

  it.each(["explicit", "newest"] as const)("restores populated current-schema legacy history and assistant accounting through the %s backup", async kind => {
    const profile = await createBoundProfileFixture(), admission = profile.admission, root = profile.stateRoot;
    const clock = manualClock(new Date("2026-09-10T20:00:00Z")), now = clock.now().toISOString();
    try {
      const open = () => AuthorityDatabase.open(profile.admission, { path: profile.path, busyTimeoutMs: 250, migrationOwner: "assistant-history-restore" },
        { clock, credentials: boundProfileCredentials(profile.admission) });
      open().close();
      const phaseOneChat = (() => {
        using raw = new DatabaseSync(profile.path);
        const conversationId = seedAssistantPhaseOne(raw, admission.profileBinding.profileId, now);
        const chainId = randomUUID();
        raw.prepare("INSERT INTO assistant_chains(id,conversation_id,operator_id,revision,state) VALUES(?,?,?,2,'running')")
          .run(chainId, conversationId, LOCAL_OPERATOR_ACTOR_ID);
        raw.prepare(`INSERT INTO assistant_chain_steps(id,chain_id,ordinal,kind,state,proposal_id)
          SELECT ?,?,1,'saving','running',id FROM assistant_proposals WHERE conversation_id=?`)
          .run(randomUUID(), chainId, conversationId);
        return conversationId;
      })();
      let db = open();
      db.bindAssistantEpoch(() => 1);
      const history = db.authority.assistantHistory, id = randomUUID(), messageId = randomUUID();
      assert.equal(history.apply({ operation: "create", conversationId: id, title: "Kept chat" }, now).state, "saved");
      assert.equal(history.apply({ operation: "draft", conversationId: id, draft: "unsent é", composer: "😀" }, now).state, "saved");
      const accepted = history.accept({ conversationId: id, expectedRevision: 1, messageId, text: "Explain 10812345", modelText: "Explain [[E1.g1]]", subjectRef: null, attachments: [], proposalAnswer: null, now });
      if (accepted.state !== "accepted") assert.fail("the turn was not accepted");
      assert.equal(typeof history.settle(accepted, { delivery: "answered", usage: { state: "measured", callCount: 1, inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        reply: { id: randomUUID(), kind: "answer", parts: [{ kind: "text", runs: [{ kind: "plain", text: "Answer for 10812345" }] }], modelText: "Answer for [[E1.g1]]" } }, now), "number");
      const expected = { conversation: history.conversation(id, now), replay: history.replay(id, 99, now) };
      db.close();
      const expectedRows = assistantRows(profile.path, phaseOneChat);
      assert.deepEqual(Object.values(expectedRows).map(rows => rows.length), [3, 1, 1, 1, 1, 1]);
      const backupDb = open();
      const expectedList = backupDb.authority.assistantHistory.list(now);
      const backup = await new AuthorityBackupService(admission, backupDb.backup, { directory: join(root, "backups", "authority") }, clock)
        .request({ trigger: "schema-migration", requiredGeneration: backupDb.getMeta().authorityGeneration });
      backupDb.close();
      db = open();
      const clearHistory = db.authority.assistantHistory;
      assert.equal(clearHistory.apply({ operation: "clear", conversationId: id, expectedRevision: expected.conversation?.revision ?? 0,
        expectedEditToken: historyEditToken(clearHistory, id, now) }, now).state, "cleared");
      db.close();
      {
        using raw = new DatabaseSync(profile.path);
        raw.prepare("DELETE FROM assistant_conversations WHERE id=?").run(phaseOneChat);
      }
      assert.deepEqual(Object.values(assistantRows(profile.path, phaseOneChat)).map(rows => rows.length), [0, 0, 0, 0, 0, 0]);
      const manifest = backup.manifests[0]; assert.ok(manifest);
      assert.equal(manifest.schemaVersion, CURRENT_AUTHORITY_SCHEMA_VERSION);
      const manifestPath = join(root, "backups", "authority", `${manifest.backupFileName}.manifest.json`);
      const verified = await verifyBackupManifestAtPath(admission, manifestPath);
      assert.deepEqual(assistantRows(verified.backupPath, phaseOneChat), expectedRows);
      const operation = admission.machine.acquireOfflineMaintenance();
      const restore = new OfflineAuthorityRestoreService(profileBrowserClosure, admission, { authorityPath: profile.path, suspectDirectory: join(root, "backups", "suspects"), busyTimeoutMs: 250,
        processLockRoot: join(profile.workspace, rebuildRuntimeIsolation.processLockRoot) }, async (stagedPath, restoreAdmission) => {
        const stagedAdmission = admission.stopped.stoppedRestoreProjection(stagedPath, restoreAdmission);
        try { AuthorityDatabase.stopped.openStoppedRestoreProjection({ admission: stagedAdmission, input: {
          path: stagedPath, busyTimeoutMs: 250, migrationOwner: "assistant-history-projection-proof" }, clock }).close(); }
        finally { stagedAdmission.release(); }
      }, clock, undefined, boundProfileCredentials(admission));
      if (kind === "explicit") await restore.restore({ manifestPath }, operation);
      else await restore.restoreNewest(operation);
      profile.renewAfterRestore();
      db = open();
      try {
        const restored = db.authority.assistantHistory;
        assert.deepEqual(restored.list(now), expectedList);
        assert.deepEqual({ conversation: restored.conversation(id, now), replay: restored.replay(id, 99, now) }, expected);
        assert.deepEqual(assistantRows(profile.path, phaseOneChat), expectedRows);
      } finally { db.close(); }
    } finally { await profile.close(); }
  });
});
}
