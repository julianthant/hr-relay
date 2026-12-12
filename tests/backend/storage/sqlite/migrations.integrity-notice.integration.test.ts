import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it, vi } from "vitest";
import { z } from "zod";
import { createNotificationInbox } from "../../../../src/backend/runs/notifications/inbox.js";
import { initializeRegisteredPersonStores } from "../../../../src/backend/app/composition/startup-person-stores.js";
import { acquireEntrypointAdmission } from "../../../../src/backend/storage/admission/bootstrap-admission.js";
import { inspectNativeAuthority } from "../../../../src/backend/storage/sqlite/authority-inspection.js";
import { createCredentialStore } from "../../../../src/backend/storage/configuration/credential-store.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { AuthorityBackupService } from "../../../../src/backend/storage/sqlite/backup-service.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION, WORKBOOK_RUN_VERSIONS_SCHEMA_VERSION } from "../../../../src/models/config/authority-schema-versions.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../src/rules/identity/ids.js";
import { NotificationTriggerEventSchema, StorageHealthConcernSchema } from "../../../../src/rules/notifications/notification-triggers.js";
import { manualClock, type TestClock } from "../../../../src/rules/time/clock.js";
import { sequentialIdFactory } from "../../../support/fixtures/phase1f-run-fixtures.js";
import { prepareUnenrolledPredecessor, type createBoundProfileFixture, openBoundDatabaseFixture, signInBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";

const AT = "2026-11-10T20:00:00.000Z";
const FINGERPRINT = "a".repeat(64);
const LEGACY_DIAGNOSTIC = "7f26b7efdd91a9ff2023f62e96cb0c6daf670be75226a7e57c59f4330423c925";
const LEGACY_DEDUPE = "6369f654a7317c411542a9b62392d0261f74431ec3b1ea4b5dbe2714fb1853de";
const LEGACY_SOURCE = "516f6c297210cc07383725939a4836257a4778e8b9bcc3ab677e8c068bc72094";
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

function plantLegacyNotice(path: string, keptId: string, kind: "health" | "publication" | "both"): string {
  const legacyId = randomUUID();
  const database = new DatabaseSync(path);
  try {
    const stored = StoredNotificationSchema.parse(database.prepare("SELECT * FROM notifications WHERE id=?").get(keptId));
    const publications = z.array(z.object({ event: z.object({ concern: z.string() }).passthrough() }).passthrough()).parse(JSON.parse(stored.publications_json));
    const payload = z.object({ notificationId: z.string(), dedupeFingerprint: z.string(), title: z.string() }).passthrough().parse(JSON.parse(stored.payload_json));
    if (kind !== "health") database.prepare(`INSERT INTO notifications
      (id, actor_id, dedupe_fingerprint, status, seen_count, version, run_id, payload_json, publications_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      legacyId, stored.actor_id, LEGACY_DEDUPE, stored.status, Number(stored.seen_count), Number(stored.version), stored.run_id,
      JSON.stringify({
        ...payload, notificationId: legacyId, dedupeFingerprint: LEGACY_DEDUPE, title: "Storage failed — integrity-check",
        summary: "The integrity-check health check reported failed. Durable state is irreplaceable; resolve before starting new work.",
        links: [{ kind: "storage", diagnosticFingerprint: LEGACY_DIAGNOSTIC }],
      }),
      JSON.stringify(publications.map(publication => ({
        ...publication, sourceId: LEGACY_SOURCE, notificationId: legacyId, event: { ...publication.event, concern: "integrity-check", state: "failed", diagnosticFingerprint: LEGACY_DIAGNOSTIC },
      }))),
      stored.created_at, stored.updated_at,
    );
    if (kind !== "publication") database.prepare("INSERT INTO notification_states (id, payload_json, updated_at) VALUES (?, ?, ?)").run(
      "integrity-check",
      JSON.stringify({ concern: "integrity-check", active: true, occurrence: 1, observedAt: AT, samples: [], createdAt: AT }),
      AT,
    );
    assert.throws(() => inspectNativeAuthority(database), /authority table notification(?:s|_states) failed/u);
    setSchemaVersion(database, WORKBOOK_RUN_VERSIONS_SCHEMA_VERSION);
    return legacyId;
  } finally { database.close(); }
}

function assertCleaned(path: string, keptId: string, legacyId: string): void {
  using database = new DatabaseSync(path, { readOnly: true });
  assert.equal(count(database, "SELECT count(*) AS count FROM notification_states WHERE id='integrity-check' OR json_extract(payload_json,'$.concern')='integrity-check'"), 0);
  assert.equal(count(database, "SELECT count(*) AS count FROM notifications WHERE id=?", legacyId), 0);
  assert.equal(count(database, "SELECT count(*) AS count FROM notification_states WHERE id='disk-space'"), 1);
  assert.equal(count(database, "SELECT count(*) AS count FROM notifications WHERE id=?", keptId), 1);
}

type FixtureProfile = Awaited<ReturnType<typeof createBoundProfileFixture>>;

async function repairFromPredecessorBackup(profile: FixtureProfile, profileId: string, clock: TestClock): Promise<void> {
  const backupTime = clock.now().toISOString();
  const repairRecord = join(profile.workspace, ".tracker", "control", `automatic-repair-${profileId}.json`);
  {
    using native = new DatabaseSync(profile.path);
    native.exec("DROP TABLE run_search");
  }
  clock.advanceWall(1_000);
  const classification = vi.spyOn(AuthorityDatabase.stopped, "classifyStartupFailure").mockReturnValueOnce({ kind: "damaged" });
  try { await initializeRegisteredPersonStores(profile.workspace, profile.lifetime, { primaryDisplay: null }, clock); }
  finally { classification.mockRestore(); }
  const repair = z.object({ backupTime: z.string() }).parse(JSON.parse(readFileSync(repairRecord, "utf8")));
  assert.equal(repair.backupTime, backupTime);
}

function assertCanSignIn(profile: FixtureProfile, profileId: string, keptId: string, clock: TestClock): void {
  const { path, stateRoot } = profile;
  const machine = acquireEntrypointAdmission(profile.workspace, "exclusive", profile.lifetime);
  try {
    signInBoundProfileFixture(machine);
    const admission = machine.profiles.admitProfile(profileId);
    try {
      const credentials = createCredentialStore({ admission, stateRoot });
      using reopened = AuthorityDatabase.open(admission, { path, busyTimeoutMs: 250, migrationOwner: "integrity-notice-removal" }, clock, undefined, undefined, undefined, credentials);
      assert.equal(reopened.getMeta().schemaVersion, CURRENT_AUTHORITY_SCHEMA_VERSION);
      assert.equal(reopened.authority.notificationHealth.get("disk-space")?.active, false);
      assert.equal(reopened.authority.notifications.get(keptId)?.trigger, "storage");
    } finally { admission.release(); }
  } finally { machine.release(); }
}

describe("retired integrity notice", () => {
  it.each(["health", "publication", "both"] as const)("upgrades and signs in with predecessor %s metadata", async kind => {
    const clock = manualClock(new Date(AT));
    const opened = await openBoundDatabaseFixture("integrity-notice-removal", clock);
    const { profile, database, path } = opened;
    const profileId = profile.admission.profileBinding.profileId;
    try {
      const kept = createNotificationInbox({ authority: database, clock, ids: sequentialIdFactory("a"), actorId: LOCAL_OPERATOR_ACTOR_ID })
        .record({ kind: "storage-degraded", concern: "disk-space", state: "degraded", diagnosticFingerprint: FINGERPRINT });
      database.withAuthorityTransaction(repos => repos.notificationHealth.put({
        concern: "disk-space", active: false, occurrence: 0, observedAt: AT, createdAt: AT, samples: [],
      }));
      const keptId = kept.notification.notificationId;
      if (kind === "both") {
        const directory = join(opened.stateRoot, "backups", "authority");
        await new AuthorityBackupService(profile.admission, database.backup, { directory }, clock)
          .request({ trigger: "schema-migration", requiredGeneration: database.getMeta().authorityGeneration });
        clock.advanceWall(1_000);
      }
      database.close();
      const legacyId = plantLegacyNotice(path, keptId, kind);
      prepareUnenrolledPredecessor(profile.machine, profileId);
      profile.admission.release(); profile.machine.release();
      await initializeRegisteredPersonStores(profile.workspace, profile.lifetime, { primaryDisplay: null }, clock);
      assertCleaned(path, keptId, legacyId);
      if (kind === "both") {
        await repairFromPredecessorBackup(profile, profileId, clock);
        assertCleaned(path, keptId, legacyId);
      }
      assertCanSignIn(profile, profileId, keptId, clock);
      assert.equal(StorageHealthConcernSchema.safeParse("integrity-check").success, false);
      assert.equal(NotificationTriggerEventSchema.safeParse({
        kind: "storage-degraded", concern: "integrity-check", state: "failed", diagnosticFingerprint: FINGERPRINT,
      }).success, false);
      assert.deepEqual([...StorageHealthConcernSchema.options], ["disk-space", "wal-growth", "backup", "outbox-stalled", "lease-stalled"]);
    } finally { await opened.close(); }
  });
});
