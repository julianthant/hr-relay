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
import { restoreSchema59WorkbookLayout } from "../../../support/fixtures/storage/workbook-library-layout.js";
import { WORKBOOK_RUN_VERSIONS_MIGRATION } from "../../../../src/backend/storage/sqlite/workbook-migrations.js";
import { inspectNativeAuthority } from "../../../../src/backend/storage/sqlite/authority-inspection.js";
import { createCredentialStore } from "../../../../src/backend/storage/configuration/credential-store.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { AuthorityBackupService } from "../../../../src/backend/storage/sqlite/backup-service.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION, WORKBOOK_RUN_VERSIONS_SCHEMA_VERSION } from "../../../../src/models/config/authority-schema-versions.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../src/rules/identity/ids.js";
import { NotificationTriggerEventSchema, StorageHealthConcernSchema } from "../../../../src/rules/notifications/notification-triggers.js";
import { manualClock, type TestClock } from "../../../../src/rules/time/clock.js";
import { sequentialIdFactory } from "../../../support/fixtures/phase1f-run-fixtures.js";
import { plantRetiredIntegrityNotice } from "../../../support/fixtures/storage/retired-integrity-notice.js";
import { prepareUnenrolledPredecessor, type createBoundProfileFixture, openBoundDatabaseFixture, signInBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";

const AT = "2026-11-10T20:00:00.000Z";
const FINGERPRINT = "a".repeat(64);
const CountSchema = z.object({ count: z.union([z.number(), z.bigint()]) });

function count(database: DatabaseSync, sql: string, ...parameters: string[]): number {
  return Number(CountSchema.parse(database.prepare(sql).get(...parameters)).count);
}

function setSchemaVersion(database: DatabaseSync, version: number): void {
  database.prepare("UPDATE database_states SET schema_version=? WHERE id=1").run(version);
  database.exec(`PRAGMA user_version=${String(version)}`);
}

function plantLegacyNotice(path: string, keptId: string, kind: "health" | "publication" | "both"): string {
  const database = new DatabaseSync(path);
  try {
    const legacyId = kind === "health" ? randomUUID() : plantRetiredIntegrityNotice(database, keptId);
    if (kind !== "publication") database.prepare("INSERT INTO notification_states (id, payload_json, updated_at) VALUES (?, ?, ?)").run(
      "integrity-check",
      JSON.stringify({ concern: "integrity-check", active: true, occurrence: 1, observedAt: AT, samples: [], createdAt: AT }),
      AT,
    );
    assert.throws(() => inspectNativeAuthority(database), /authority table notification(?:s|_states) failed/u);
    setSchemaVersion(database, WORKBOOK_RUN_VERSIONS_SCHEMA_VERSION);
    assert.throws(() => inspectNativeAuthority(database, WORKBOOK_RUN_VERSIONS_SCHEMA_VERSION), /authority-native-schema-shape-mismatch/u);
    assert.equal(count(database, "SELECT count(*) AS count FROM workbook_run_versions"), 0);
    restoreSchema59WorkbookLayout(database);
    for (const statement of WORKBOOK_RUN_VERSIONS_MIGRATION.statements) database.exec(statement);
    assert.doesNotThrow(() => inspectNativeAuthority(database, WORKBOOK_RUN_VERSIONS_SCHEMA_VERSION));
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
      using reopened = AuthorityDatabase.open(admission, { path, busyTimeoutMs: 250, migrationOwner: "integrity-notice-removal" }, { clock, credentials });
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
