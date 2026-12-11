import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "vitest";
import { z } from "zod";
import { createNotificationInbox } from "../../../../src/backend/runs/notifications/inbox.js";
import { applyAuthorityMigrationsAfter } from "../../../../src/backend/storage/sqlite/authority-upgrades.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION, WORKBOOK_RUN_VERSIONS_SCHEMA_VERSION } from "../../../../src/models/config/authority-schema-versions.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../src/rules/identity/ids.js";
import { NotificationTriggerEventSchema, StorageHealthConcernSchema } from "../../../../src/rules/notifications/notification-triggers.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { sequentialIdFactory } from "../../../support/fixtures/phase1f-run-fixtures.js";
import { AuthorityDatabase, openBoundDatabaseFixture } from "../../../support/helpers/admission-fixture.js";

const AT = "2026-09-10T20:00:00.000Z";
const FINGERPRINT = "a".repeat(64);
const LEGACY_DEDUPE = "b".repeat(64);
const LEGACY_SOURCE = "c".repeat(64);
const CAPTURE = { now: AT, captureFile: () => { throw new Error("capture unexpected"); } };
const CountSchema = z.object({ count: z.union([z.number(), z.bigint()]) });
const StoredNotificationSchema = z.object({
  actor_id: z.string(), status: z.string(), seen_count: z.union([z.number(), z.bigint()]), version: z.union([z.number(), z.bigint()]),
  run_id: z.string().nullable(), payload_json: z.string(), publications_json: z.string(), created_at: z.string(), updated_at: z.string(),
});

function count(database: DatabaseSync, sql: string, ...parameters: string[]): number {
  return Number(CountSchema.parse(database.prepare(sql).get(...parameters)).count);
}

function setSchemaVersion(database: DatabaseSync, version: number): void {
  database.prepare("UPDATE database_states SET schema_version=? WHERE id=1").run(version);
  database.exec(`PRAGMA user_version=${String(version)}`);
}

function plantLegacyNotice(path: string, keptId: string): void {
  const legacyId = randomUUID();
  const database = new DatabaseSync(path);
  try {
    const stored = StoredNotificationSchema.parse(database.prepare("SELECT * FROM notifications WHERE id=?").get(keptId));
    const publications = z.array(z.object({ event: z.object({ concern: z.string() }).passthrough() }).passthrough()).parse(JSON.parse(stored.publications_json));
    const payload = z.object({ notificationId: z.string(), dedupeFingerprint: z.string(), title: z.string() }).passthrough().parse(JSON.parse(stored.payload_json));
    database.prepare(`INSERT INTO notifications
      (id, actor_id, dedupe_fingerprint, status, seen_count, version, run_id, payload_json, publications_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      legacyId, stored.actor_id, LEGACY_DEDUPE, stored.status, Number(stored.seen_count), Number(stored.version), stored.run_id,
      JSON.stringify({ ...payload, notificationId: legacyId, dedupeFingerprint: LEGACY_DEDUPE, title: "Storage failed — integrity-check" }),
      JSON.stringify(publications.map(publication => ({
        ...publication, sourceId: LEGACY_SOURCE, notificationId: legacyId, event: { ...publication.event, concern: "integrity-check" },
      }))),
      stored.created_at, stored.updated_at,
    );
    database.prepare("INSERT INTO notification_states (id, payload_json, updated_at) VALUES (?, ?, ?)").run(
      "integrity-check",
      JSON.stringify({ concern: "integrity-check", active: true, occurrence: 1, observedAt: AT, samples: [], createdAt: AT }),
      AT,
    );
    setSchemaVersion(database, WORKBOOK_RUN_VERSIONS_SCHEMA_VERSION);
    assert.equal(count(database, "SELECT count(*) AS count FROM notification_states WHERE id='integrity-check'"), 1);
    assert.equal(count(database, "SELECT count(*) AS count FROM notifications WHERE id=?", legacyId), 1);
    applyAuthorityMigrationsAfter(database, WORKBOOK_RUN_VERSIONS_SCHEMA_VERSION, CAPTURE);
    assert.equal(count(database, "SELECT count(*) AS count FROM notification_states WHERE id='integrity-check' OR json_extract(payload_json,'$.concern')='integrity-check'"), 0);
    assert.equal(count(database, "SELECT count(*) AS count FROM notifications WHERE id=?", legacyId), 0);
    assert.equal(count(database, "SELECT count(*) AS count FROM notification_states WHERE id='disk-space'"), 1);
    assert.equal(count(database, "SELECT count(*) AS count FROM notifications WHERE id=?", keptId), 1);
    setSchemaVersion(database, CURRENT_AUTHORITY_SCHEMA_VERSION);
  } finally { database.close(); }
}

describe("retired integrity notice", () => {
  it("opens a store that still holds a pre-change integrity-check health row and notification", async () => {
    const clock = manualClock(new Date(AT));
    const opened = await openBoundDatabaseFixture("integrity-notice-removal", clock);
    try {
      const kept = createNotificationInbox({ authority: opened.database, clock, ids: sequentialIdFactory("integrity"), actorId: LOCAL_OPERATOR_ACTOR_ID })
        .record({ kind: "storage-degraded", concern: "disk-space", state: "degraded", diagnosticFingerprint: FINGERPRINT });
      opened.database.withAuthorityTransaction(repos => repos.notificationHealth.put({
        concern: "disk-space", active: false, occurrence: 0, observedAt: AT, createdAt: AT, samples: [],
      }));
      const keptId = kept.notification.notificationId;
      opened.database.close();
      plantLegacyNotice(opened.path, keptId);
      const reopened = AuthorityDatabase.open({ path: opened.path, busyTimeoutMs: 250, migrationOwner: "integrity-notice-removal" }, clock);
      try {
        assert.equal(reopened.getMeta().schemaVersion, CURRENT_AUTHORITY_SCHEMA_VERSION);
        assert.equal(reopened.authority.notificationHealth.get("disk-space")?.active, false);
        assert.equal(reopened.authority.notifications.get(keptId)?.trigger, "storage");
        assert.equal(StorageHealthConcernSchema.safeParse("integrity-check").success, false);
        assert.equal(NotificationTriggerEventSchema.safeParse({
          kind: "storage-degraded", concern: "integrity-check", state: "failed", diagnosticFingerprint: FINGERPRINT,
        }).success, false);
        assert.deepEqual([...StorageHealthConcernSchema.options], ["disk-space", "wal-growth", "backup", "outbox-stalled", "lease-stalled"]);
      } finally { reopened.close(); }
    } finally { await opened.close(); }
  });
});
