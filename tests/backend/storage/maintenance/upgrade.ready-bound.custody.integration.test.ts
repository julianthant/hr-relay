import { requireStoreWitness, storeOwner } from "../../../../src/backend/storage/admission/stopped-store-witness.js";
import { RETIRED_WORKBOOK_TABLES } from "../../../../src/models/config/authority.js";
import { z } from "zod";
import { AUTHORITY_DERIVED_TABLES } from "../../../../src/models/config/authority.js";
import { WorkerPoolRecordSchema } from "../../../../src/models/run/worker-pool.js";
import { insertNativeCommand } from "../../../../src/backend/storage/sqlite/command-record-row.js";
import { predecessorRunRecordFromRow, runRecordColumns } from "../../../../src/backend/storage/sqlite/run-record-row.js";
import { PredecessorRunRecordSchema } from "../../../../src/models/run/record.js";
import { assertUpgradedRunSettlementRows } from "../../../support/fixtures/storage/historical-run-schema.js";
import { replantOlderBuildAuthority } from "../../../support/fixtures/storage/older-build-authority.js";
import { prePreferencesSettingsRow } from "../../../support/fixtures/storage/person-preferences-predecessor.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it, vi } from "vitest";
import { executeSettingsCommand } from "../../../../src/backend/runs/commands/settings-command.js";
import { createSettingsApplicationExecutor } from "../../../../src/backend/runs/commands/settings-service.js";
import { profileBrowserClosure } from "../../../../src/backend/runtime/browser/profile-browser-closure.js";
import type { RuntimeAdmission } from "../../../../src/backend/storage/admission/admission.js";
import { createCredentialStore } from "../../../../src/backend/storage/configuration/credential-store.js";
import { createProfileVerifiers } from "../../../../src/backend/storage/configuration/verifier-store.js";
import { prepareStoppedBackupClosure } from "../../../../src/backend/storage/maintenance/profile-inventory.js";
import { backupStoppedAuthority, upgradeProfileAtStartup, upgradeReadyProfileStorage } from "../../../../src/backend/storage/maintenance/upgrade.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { inspectNativeAuthority } from "../../../../src/backend/storage/sqlite/authority-inspection.js";
import { inspectAuthorityBackupReadOnly } from "../../../../src/backend/storage/sqlite/backup-inspection.js";
import { verifyStoppedBackupManifestAtPath } from "../../../../src/backend/storage/sqlite/backup-service.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION, migrationTableNames } from "../../../../src/backend/storage/sqlite/migrations.js";
import { plantOldBuildArtifact } from "../../../support/helpers/storage/old-build-artifact.js";
import { FingerprintSchema, IsoInstantSchema, LOCAL_OPERATOR_ACTOR_ID } from "../../../../src/rules/identity/ids.js";
import { systemClock } from "../../../../src/rules/time/clock.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { storageTree } from "../../../support/helpers/integration/storage-recovery-fixture.js";
import { AuthorityBackupManifestSchema } from "../../../../src/backend/storage/sqlite/recovery-contracts.js";
import { writePredecessorUncertainRetry } from "../../../support/fixtures/storage/predecessor-worker-custody.js";
import { assertEmptyRetiredWorkbookTable, assertRelocatedFixtureLogRows, assertGrantTableRetired, hostFacts, PRE_BUILD_RUN_TABLES, digest, readyBoundEight, rawEight, upgradedRunSearch } from "../../../support/helpers/storage/ready-bound-upgrade.js";

const retiredAuthorityTables = new Set<string>(["timeline_events", "debug_events", ...RETIRED_WORKBOOK_TABLES]);

type UpgradeRows = ReturnType<typeof rawEight>;

function assertReadyTable(table: string, rows: UpgradeRows[string], before: UpgradeRows, after: UpgradeRows) {
  if (table === "database_states") assert.deepEqual(after[table]?.map(row => ({ ...row })), rows.map(row => ({ ...row, schema_version: CURRENT_AUTHORITY_SCHEMA_VERSION })));
  else if (table === "runs") assert.deepEqual(after[table]?.map(row => ({ ...row })), rows.map(row => ({ ...row, pause_state: null })));
  else if (table === "database_upgrades") assert.deepEqual(after[table]?.slice(0, rows.length), rows);
  else if (table === "run_results" || table === "run_receipts") assertUpgradedRunSettlementRows(table, after[table] ?? [], before);
  else if (table === "run_search") assert.deepEqual(after[table]?.map(row => ({ ...row })), upgradedRunSearch(rows));
  else assert.deepEqual(after[table]?.map(row => prePreferencesSettingsRow(table, row)), rows.map(row => ({ ...row })));
}

function assertReadyUpgradeRows(path: string, before: UpgradeRows, after: UpgradeRows) {
  for (const [table, rows] of Object.entries(before)) {
    if (assertEmptyRetiredWorkbookTable(path, table, rows)) continue;
    if (table === "timeline_events" || table === "debug_events") {
      assertRelocatedFixtureLogRows(path, table, rows);
      continue;
    }
    assertReadyTable(table, rows, before, after);
  }
}

function assertQueuedUpgradeRows(path: string, before: UpgradeRows, after: UpgradeRows, sourceVersion: number) {
  for (const [table, rows] of Object.entries(before)) {
    if (assertEmptyRetiredWorkbookTable(path, table, rows)) continue;
    if (PRE_BUILD_RUN_TABLES.has(table)) continue;
    if (table === "timeline_events" || table === "debug_events") {
      assertRelocatedFixtureLogRows(path, table, rows);
      continue;
    }
    if (table === "database_states") assert.deepEqual(after[table]?.map(row => ({ ...row })), rows.map(row => ({ ...row, schema_version: CURRENT_AUTHORITY_SCHEMA_VERSION })));
    else if (table === "database_upgrades") assert.deepEqual(after[table]?.slice(0, rows.length), rows);
    else if (table === "run_search") assert.deepEqual(after[table]?.map(row => ({ ...row })), upgradedRunSearch(rows));
    else assert.deepEqual(after[table]?.map(row => sourceVersion < 16 ? prePreferencesSettingsRow(table, row) : { ...row }), rows.map(row => ({ ...row })), table);
  }
}

function assertEmptyAssistantTables(path: string) {
  for (const table of ["assistant_chats", "assistant_actions"]) {
    const raw = new DatabaseSync(path, { readOnly: true });
    try { assert.equal(raw.prepare(`SELECT count(*) AS count FROM ${table}`).get()?.count, 0); } finally { raw.close(); }
  }
}

it("upgrades a genuinely READY bound profile with exact preference conversion, retained historical rows, credentials and replay", async () => {
  const f = await readyBoundEight();
  try {
    const before = rawEight(f.path), protectedBefore = digest(join(f.stateRoot, "credentials", "protected.json"));
    const machineBefore = storageTree(join(f.machine.stateRoot, "machine"));
    assert.ok((before.commands?.length ?? 0) >= 2);
    assert.ok((before.command_audits?.length ?? 0) >= 2);
    assert.throws(() => f.machine.profiles.admitProfile(f.claim), { message: "profile-database-schema-mismatch" });
    assert.equal((await upgradeReadyProfileStorage(profileBrowserClosure, f.machine, f.claim, { input: { plan: true, hostFacts }, clock: systemClock })).state, "planned");
    assert.deepEqual(rawEight(f.path), before);
    const result = await upgradeReadyProfileStorage(profileBrowserClosure, f.machine, f.claim, { input: { plan: false, hostFacts }, clock: systemClock });
    assert.deepEqual(result, { state: "upgraded", fromSchemaVersion: 8, toSchemaVersion: CURRENT_AUTHORITY_SCHEMA_VERSION, credentials: "unchanged" });
    assertGrantTableRetired(f.path);
    const after = rawEight(f.path);
    assertReadyUpgradeRows(f.path, before, after);
    assert.equal(after.database_upgrades?.length, (before.database_upgrades?.length ?? 0) + 1);
    assert.equal(digest(join(f.stateRoot, "credentials", "protected.json")), protectedBefore);
    const witness = requireStoreWitness(storeOwner(f.machine, f.claim), f.path);
    assert.equal(witness.schemaVersion, CURRENT_AUTHORITY_SCHEMA_VERSION);
    const name = `stopped-store-${f.claim}.json`, root = join(f.machine.stateRoot, "machine");
    assert.equal(Object.hasOwn(machineBefore, name), false);
    assert.deepEqual(storageTree(root), { ...machineBefore, [name]: digest(join(root, name)) });
    const fresh = f.machine.profiles.admitProfile(f.binding.profileId);
    try {
      const credentials = createCredentialStore({ admission: fresh, stateRoot: f.stateRoot,
        });
      const database = AuthorityDatabase.open(fresh, { path: f.path, busyTimeoutMs: 250, migrationOwner: "selected-profile-runtime" }, systemClock, undefined, undefined, undefined, credentials);
      try {
        assert.equal(database.authority.assistantModelPreference.get(), undefined);
        assertEmptyAssistantTables(f.path);
        const replay = executeSettingsCommand({ authority: database, clock: systemClock, ids: { uuid: randomUUID },
          settings: createSettingsApplicationExecutor(() => { throw new Error("ready-upgrade-replay-reapplied"); }, credentials) }, f.command);
        assert.deepEqual(replay, { ...f.saved, state: "already-applied" });
      } finally { database.close(); }
    } finally { fresh.release(); }
    const currentBefore = storageTree(f.stateRoot);
    assert.equal((await upgradeReadyProfileStorage(profileBrowserClosure, f.machine, f.binding.profileId, { input: { plan: false, hostFacts }, clock: systemClock })).state, "already-upgraded");
    assert.deepEqual(storageTree(f.stateRoot), currentBefore);
  } finally { await f.close(); }
});

it("confines the issued READY purpose and its verified backup copy to their exact doors", async () => {
  const f = await readyBoundEight(), restore = f.acquireRestore();
  let owner: RuntimeAdmission | undefined;
  try {
    const issued = await f.machine.upgrade.forStoppedProfileUpgrade({ browserClosure: profileBrowserClosure, profileId: f.claim, restore, clock: systemClock, hostFacts });
    owner = issued;
    assert.equal(owner.checks.isProfileInitialization(), false);
    assert.throws(() => issued.checks.assertProfileInitialization(), { message: "profile-initialization-authority-required" });
    assert.throws(() => issued.checks.assertCredentialRead(), { message: "profile-stopped-upgrade-credential-read-refused" });
    assert.throws(() => issued.assertWritable(), { message: "profile-stopped-upgrade-runtime-refused" });
    assert.throws(() => issued.checks.assertExclusive(), { message: "profile-stopped-upgrade-exclusive-refused" });
    assert.throws(() => issued.checks.assertReadOnlyAuthorityDatabase(":memory:"), { message: "profile-stopped-upgrade-path-refused" });
    assert.throws(() => issued.checks.assertReadOnlyAuthorityDatabase(join(f.stateRoot, "credentials", "protected.json")), { message: "profile-stopped-upgrade-path-refused" });
    assert.throws(() => issued.upgrade.assertAuthorityBackupWrite(f.path), { message: "profile-stopped-upgrade-backup-refused" });
    assert.throws(() => issued.profiles.admitProfile(f.claim), { message: "profile-stopped-upgrade-runtime-refused" });
    assert.throws(() => issued.upgrade.forStoppedProfileUpgrade(), { message: "profile-stopped-upgrade-exclusive-refused" });
    assert.throws(() => AuthorityDatabase.open(issued, { path: f.path, migrationOwner: "selected-profile-runtime" }), { message: "profile-bound-authority-required" });
    assert.throws(() => AuthorityDatabase.stopped.initializeProfile(issued), { message: "profile-initialization-authority-required" });
    assert.throws(() => issued.copies.verifiedReadOnlyCopy(f.path, digest(f.path)), { message: "profile-stopped-upgrade-copy-refused" });
    assert.throws(() => issued.stopped.stoppedStagedAuthority(join(f.stateRoot, `.restore-${randomUUID()}.sqlite.tmp`)), { message: "profile-stopped-upgrade-exclusive-refused" });
    const backed = await prepareStoppedBackupClosure(profileBrowserClosure, issued, restore, { clock: systemClock, processLockRoot: f.processLockRoot }).then(closure =>
      backupStoppedAuthority(closure, issued, { stateRoot: f.stateRoot, clock: systemClock, processLockRoot: f.processLockRoot, restore, trigger: "schema-migration" }));
    const manifest = backed.manifests[0]; assert.ok(manifest);
    const verified = verifyStoppedBackupManifestAtPath(issued, join(f.stateRoot, "backups", "authority", `${manifest.backupFileName}.manifest.json`));
    const copy = issued.copies.verifiedReadOnlyCopy(verified.backupPath, verified.manifest.sha256);
    try {
      assert.equal(inspectAuthorityBackupReadOnly(copy, verified.backupPath, 8).schemaVersion, 8);
      assert.throws(() => copy.checks.assertReadOnlyAuthorityDatabase(f.path), { message: "profile-stopped-upgrade-path-refused" });
      assert.throws(() => copy.checks.assertCredentialRead(), { message: "profile-stopped-upgrade-credential-read-refused" });
      assert.throws(() => copy.copies.verifiedReadOnlyCopy(verified.backupPath, verified.manifest.sha256), { message: "profile-stopped-upgrade-copy-refused" });
      issued.release();
      assert.throws(() => copy.assertLive(), { message: "runtime-admission: missing or released admission" });
    } finally { copy.release(); }
  } finally { owner?.release(); restore.release(); await f.close(); }
});

it("refuses malformed or foreign profile selectors and copied, foreign or released restore custody without source effects", async () => {
  const f = await readyBoundEight(), foreign = await readyBoundEight(), restore = f.acquireRestore(), other = foreign.acquireRestore();
  try {
    const before = storageTree(f.stateRoot);
    await assert.rejects(f.machine.upgrade.forStoppedProfileUpgrade({ browserClosure: profileBrowserClosure,
      // @ts-expect-error The runtime boundary must also refuse an untyped selector.
      profileId: { profileId: f.claim }, restore, clock: systemClock, hostFacts }), /Invalid input: expected string/u);
    await assert.rejects(f.machine.upgrade.forStoppedProfileUpgrade({ browserClosure: profileBrowserClosure,
      profileId: f.claim, restore: { ...restore }, clock: systemClock, hostFacts }), { code: "RUNTIME_OFFLINE_OPERATION_UNAVAILABLE" });
    await assert.rejects(f.machine.upgrade.forStoppedProfileUpgrade({ browserClosure: profileBrowserClosure,
      profileId: f.claim, restore: other, clock: systemClock, hostFacts }), { code: "RUNTIME_OFFLINE_OPERATION_UNAVAILABLE" });
    await assert.rejects(f.machine.upgrade.forStoppedProfileUpgrade({ browserClosure: profileBrowserClosure,
      profileId: foreign.claim, restore, clock: systemClock, hostFacts }), { message: "profile-storage-claim-unregistered" });
    restore.release();
    await assert.rejects(f.machine.upgrade.forStoppedProfileUpgrade({ browserClosure: profileBrowserClosure,
      profileId: f.claim, restore, clock: systemClock, hostFacts }), { code: "RUNTIME_OFFLINE_OPERATION_UNAVAILABLE" });
    assert.deepEqual(storageTree(f.stateRoot), before);
  } finally { restore.release(); other.release(); await foreign.close(); await f.close(); }
});

it("refuses a genuine live server role and leaves every profile byte unchanged", async () => {
  const f = await readyBoundEight();
  plantOldBuildArtifact(f.processLockRoot);
  try {
    const before = storageTree(f.stateRoot);
    await assert.rejects(upgradeReadyProfileStorage(profileBrowserClosure, f.machine, f.claim, { input: { plan: false, hostFacts }, clock: systemClock }),
      { code: "RUNTIME_OLD_BUILD_ARTIFACTS" });
    assert.deepEqual(storageTree(f.stateRoot), before);
  } finally { await f.close(); }
});

it("refuses a genuine canonical queued run despite stopped global process roles", async () => {
  const f = await readyBoundEight("queued");
  try {
    const rows = rawEight(f.path), before = storageTree(f.stateRoot);
    assert.ok((rows.runs?.length ?? 0) > 0);
    await assert.rejects(upgradeReadyProfileStorage(profileBrowserClosure, f.machine, f.claim, { input: { plan: false, hostFacts }, clock: systemClock }),
      { message: "credential-maintenance-custody-unproved" });
    assert.deepEqual(storageTree(f.stateRoot), before);
    assert.deepEqual(rawEight(f.path), rows);
  } finally { await f.close(); }
});

it("automatically upgrades schema 25 with queued work intact", async () => {
  const f = await readyBoundEight("queued", 25);
  const tables = () => { const raw = new DatabaseSync(f.path, { readOnly: true });
    try { return raw.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(row => String(row.name)); } finally { raw.close(); } };
  try {
    assert.deepEqual(tables(), [...migrationTableNames(25)].sort());
    assert.equal(tables().includes("assistant_conversations"), false);
    const before = rawEight(f.path, 25);
    assert.ok(before.runs.length > 0); assert.ok(before.artifacts.length > 0);
    assert.equal((await upgradeProfileAtStartup(profileBrowserClosure, f.machine, f.claim, { hostFacts, clock: systemClock })).state, "upgraded");
    assert.deepEqual(tables(), [...migrationTableNames(CURRENT_AUTHORITY_SCHEMA_VERSION), ...AUTHORITY_DERIVED_TABLES].sort());
    const after = rawEight(f.path, CURRENT_AUTHORITY_SCHEMA_VERSION);
    assert.deepEqual(Object.keys(after).sort(), [...Object.keys(before).filter(table => !retiredAuthorityTables.has(table)), "assistant_applied_edits", "assistant_attachments", "assistant_chain_steps", "assistant_chains",
      "assistant_conversations", "assistant_messages", "assistant_proposal_rows", "assistant_proposals", "assistant_run_watches", "assistant_session_claims",
      "run_evidence", "run_state_facts", "workbook_payloads", "workbook_run_versions"].sort());
    for (const [table, rows] of Object.entries(before)) {
      if (assertEmptyRetiredWorkbookTable(f.path, table, rows)) continue;
      if (table === "timeline_events" || table === "debug_events") { assertRelocatedFixtureLogRows(f.path, table, rows); continue; }
      if (table === "database_states") assert.deepEqual(after[table].map(row => ({ ...row })), rows.map(row => ({ ...row, schema_version: CURRENT_AUTHORITY_SCHEMA_VERSION })));
      else if (table === "database_upgrades") { assert.deepEqual(after[table].slice(0, rows.length), rows); assert.equal(after[table].length, rows.length + 1); }
      else if (table === "run_search") assert.deepEqual(after[table]?.map(row => ({ ...row })), upgradedRunSearch(rows));
      else assert.deepEqual(after[table].map(row => ({ ...row })), rows.map(row => ({ ...row })), table);
    }
    assert.deepEqual([after.assistant_conversations, after.assistant_messages, after.assistant_proposal_rows, after.assistant_proposals, after.assistant_session_claims,
      after.workbook_payloads, after.workbook_run_versions], [[], [], [], [], [], [], []]);
    assert.deepEqual([after.assistant_applied_edits, after.assistant_chains, after.assistant_chain_steps, after.assistant_run_watches], [[], [], [], []]);
  } finally { await f.close(); }
});

it("automatically upgrades schema 28 at startup, retiring the empty grant table and splitting log storage", async () => {
  const f = await readyBoundEight("queued", 28);
  try {
    const before = rawEight(f.path, 28);
    assert.ok(before.runs.length > 0);
    assert.equal((await upgradeProfileAtStartup(profileBrowserClosure, f.machine, f.claim, { hostFacts, clock: systemClock })).state, "upgraded");
    assertGrantTableRetired(f.path);
    const after = rawEight(f.path, CURRENT_AUTHORITY_SCHEMA_VERSION);
    assert.deepEqual(Object.keys(after).sort(), [...Object.keys(before).filter(table => !retiredAuthorityTables.has(table)), "assistant_applied_edits", "assistant_chain_steps", "assistant_chains",
      "assistant_proposal_rows", "assistant_proposals", "assistant_run_watches", "assistant_session_claims", "run_evidence", "run_state_facts",
      "workbook_payloads", "workbook_run_versions"].sort());
    for (const [table, rows] of Object.entries(before)) {
      if (assertEmptyRetiredWorkbookTable(f.path, table, rows)) continue;
      if (table === "timeline_events" || table === "debug_events") { assertRelocatedFixtureLogRows(f.path, table, rows); continue; }
      if (table === "database_states") assert.deepEqual(after[table].map(row => ({ ...row })), rows.map(row => ({ ...row, schema_version: CURRENT_AUTHORITY_SCHEMA_VERSION })));
      else if (table === "database_upgrades") { assert.deepEqual(after[table].slice(0, rows.length), rows); assert.equal(after[table].length, rows.length + 1); }
      else if (table === "run_search") assert.deepEqual(after[table]?.map(row => ({ ...row })), upgradedRunSearch(rows));
      else assert.deepEqual(after[table].map(row => ({ ...row })), rows.map(row => ({ ...row })), table);
    }
    assert.deepEqual([after.assistant_proposal_rows, after.assistant_proposals, after.assistant_session_claims,
      after.workbook_payloads, after.workbook_run_versions], [[], [], [], [], []]);
    assert.deepEqual([after.assistant_applied_edits, after.assistant_chains, after.assistant_chain_steps, after.assistant_run_watches], [[], [], [], []]);
  } finally { await f.close(); }
});

it.each([8, 11, 12, 13, 14, 15, 16, 19, 20] as const)("automatically upgrades schema %s by settling and tombstoning its queued work", async sourceVersion => {
  const f = await readyBoundEight("queued", sourceVersion);
  try {
    const before = rawEight(f.path);
    assert.ok((before.runs?.length ?? 0) > 0); assert.ok((before.artifacts?.length ?? 0) > 0);
    const outputBytes = readFileSync(join(f.stateRoot, "files", "upgrade-proof.txt"));
    assert.equal((await upgradeProfileAtStartup(profileBrowserClosure, f.machine, f.claim, { hostFacts, clock: systemClock })).state, "upgraded");
    const backupDirectory = join(f.stateRoot, "backups", "authority");
    const manifests = readdirSync(backupDirectory).filter(name => name.endsWith(".manifest.json"))
      .map(name => AuthorityBackupManifestSchema.parse(JSON.parse(readFileSync(join(backupDirectory, name), "utf8"))));
    assert.ok(manifests.some(manifest => manifest.schemaVersion === sourceVersion && manifest.verification.schemaVersion === sourceVersion));
    const after = rawEight(f.path);
    assert.deepEqual(after.runs ?? [], []);
    assert.deepEqual((after.deleted_runs ?? []).map(row => [row.run_id, row.cleanup_state]).sort(),
      (before.runs ?? []).map(row => [row.id, "pending"]).sort());
    assertQueuedUpgradeRows(f.path, before, after, sourceVersion);
    assert.equal(after.database_upgrades?.length, (before.database_upgrades?.length ?? 0) + 1);
    assert.deepEqual(readFileSync(join(f.stateRoot, "files", "upgrade-proof.txt")), outputBytes);
  } finally { await f.close(); }
});

it("revokes the exact READY purpose on same-byte main-file substitution", async () => {
  const f = await readyBoundEight(), restore = f.acquireRestore();
  const owner = await f.machine.upgrade.forStoppedProfileUpgrade({ browserClosure: profileBrowserClosure, profileId: f.claim, restore, clock: systemClock, hostFacts });
  try {
    const before = readFileSync(f.path), replacement = join(f.stateRoot, "replacement.sqlite");
    copyFileSync(f.path, replacement); renameSync(replacement, f.path);
    assert.throws(() => owner.assertLive(), { message: "profile-stopped-upgrade-source-changed" });
    assert.deepEqual(readFileSync(f.path), before);
  } finally { owner.release(); restore.release(); await f.close(); }
});

it("requires a real verified own backup before changing the ready source schema", async () => {
  const f = await readyBoundEight(), restore = f.acquireRestore();
  const owner = await f.machine.upgrade.forStoppedProfileUpgrade({ browserClosure: profileBrowserClosure, profileId: f.claim, restore, clock: systemClock, hostFacts });
  try {
    const inspection = AuthorityDatabase.stopped.inspectStoppedUpgrade({ admission: owner, path: f.path, processLockRoot: f.processLockRoot, clock: systemClock });
    const before = storageTree(f.stateRoot);
    assert.throws(() => AuthorityDatabase.stopped.upgradeStopped({ admission: owner, path: f.path,
      processLockRoot: f.processLockRoot, clock: systemClock, expectedFingerprint: inspection.authorityContentFingerprint }),
      { message: "upgrade-verified-backup-required" });
    assert.deepEqual(storageTree(f.stateRoot), before);
    const backed = await prepareStoppedBackupClosure(profileBrowserClosure, owner, restore, { clock: systemClock, processLockRoot: f.processLockRoot }).then(closure =>
      backupStoppedAuthority(closure, owner, { stateRoot: f.stateRoot, clock: systemClock, processLockRoot: f.processLockRoot, restore, trigger: "schema-migration" }));
    const manifest = backed.manifests[0]; assert.ok(manifest);
    const verified = verifyStoppedBackupManifestAtPath(owner, join(f.stateRoot, "backups", "authority", `${manifest.backupFileName}.manifest.json`));
    const backedBefore = storageTree(f.stateRoot);
    assert.throws(() => AuthorityDatabase.stopped.upgradeStopped({ admission: owner, path: f.path, processLockRoot: f.processLockRoot, clock: systemClock,
      expectedFingerprint: inspection.authorityContentFingerprint, backup: { ...verified, manifest: { ...verified.manifest,
        sha256: FingerprintSchema.parse("0".repeat(64)) } }, verifyBackup: verifyStoppedBackupManifestAtPath }),
    { message: "profile-stopped-upgrade-backup-changed" });
    assert.deepEqual(storageTree(f.stateRoot), backedBefore);
    const original = readFileSync(verified.backupPath), sourceBefore = rawEight(f.path);
    try {
      const changed = Buffer.from(original); changed[0] = (changed[0] ?? 0) ^ 1;
      writeFileSync(verified.backupPath, changed);
      assert.throws(() => verifyStoppedBackupManifestAtPath(owner, verified.manifestPath),
        { message: "profile-maintenance-backup-digest-mismatch" });
      assert.deepEqual(rawEight(f.path), sourceBefore);
    } finally { writeFileSync(verified.backupPath, original); }
  } finally { owner.release(); restore.release(); await f.close(); }
});

it("refuses changed source content inside the real migration transaction and cannot revive its purpose", async () => {
  const f = await readyBoundEight(), restore = f.acquireRestore();
  const owner = await f.machine.upgrade.forStoppedProfileUpgrade({ browserClosure: profileBrowserClosure, profileId: f.claim, restore, clock: systemClock, hostFacts });
  try {
    const inspection = AuthorityDatabase.stopped.inspectStoppedUpgrade({ admission: owner, path: f.path, processLockRoot: f.processLockRoot, clock: systemClock });
    const backed = await prepareStoppedBackupClosure(profileBrowserClosure, owner, restore, { clock: systemClock, processLockRoot: f.processLockRoot }).then(closure =>
      backupStoppedAuthority(closure, owner, { stateRoot: f.stateRoot, clock: systemClock, processLockRoot: f.processLockRoot, restore, trigger: "schema-migration" }));
    const manifest = backed.manifests[0]; assert.ok(manifest);
    const verified = verifyStoppedBackupManifestAtPath(owner, join(f.stateRoot, "backups", "authority", `${manifest.backupFileName}.manifest.json`));
    const raw = new DatabaseSync(f.path);
    const original = raw.prepare("SELECT updated_at FROM database_states WHERE id=1").get()?.updated_at;
    assert.ok(typeof original === "string");
    try { assert.equal(raw.prepare("UPDATE database_states SET updated_at=? WHERE id=1").run(new Date(Date.now() + 1000).toISOString()).changes, 1); }
    finally { raw.close(); }
    const before = storageTree(f.stateRoot);
    assert.throws(() => AuthorityDatabase.stopped.upgradeStopped({ admission: owner, path: f.path, processLockRoot: f.processLockRoot, clock: systemClock,
      expectedFingerprint: inspection.authorityContentFingerprint, backup: verified, verifyBackup: verifyStoppedBackupManifestAtPath }), { message: "profile-stopped-upgrade-source-changed" });
    assert.deepEqual(storageTree(f.stateRoot), before);
    const restored = new DatabaseSync(f.path);
    try { assert.equal(restored.prepare("UPDATE database_states SET updated_at=? WHERE id=1").run(original).changes, 1); }
    finally { restored.close(); }
    assert.throws(() => owner.assertLive(), { message: "profile-stopped-upgrade-source-changed" });
  } finally { owner.release(); restore.release(); await f.close(); }
});

it("revokes READY custody on a same-byte key replacement even after exact original custody returns", async () => {
  const f = await readyBoundEight(), restore = f.acquireRestore();
  const owner = await f.machine.upgrade.forStoppedProfileUpgrade({ browserClosure: profileBrowserClosure, profileId: f.claim, restore, clock: systemClock, hostFacts });
  const key = join(f.machine.stateRoot, "machine", "credential-keys", `${f.binding.profileId}.json`);
  const saved = join(f.workspace, "owned-key-preimage");
  let moved = false;
  try {
    const before = readFileSync(key);
    renameSync(key, saved); moved = true; copyFileSync(saved, key);
    assert.throws(() => owner.assertLive(), { message: "runtime-control: profile-stopped-upgrade-authority-changed" });
    assert.deepEqual(readFileSync(key), before);
    renameSync(saved, key); moved = false;
    assert.equal(f.machine.readProfileRegistry().profiles.find(value => value.profileId === f.binding.profileId)?.credentialState, "saved");
    assert.throws(() => owner.assertLive(), { message: "profile-stopped-upgrade-source-changed" });
  } finally {
    if (moved) renameSync(saved, key);
    owner.release(); restore.release(); await f.close();
  }
});

it("excludes registry session mutation while READY maintenance custody is held", async () => {
  const f = await readyBoundEight(), restore = f.acquireRestore();
  const owner = await f.machine.upgrade.forStoppedProfileUpgrade({ browserClosure: profileBrowserClosure, profileId: f.claim, restore, clock: systemClock, hostFacts });
  try {
    const before = storageTree(f.stateRoot), registry = f.machine.readProfileRegistry();
    assert.throws(() => f.machine.machine.publishProfileRegistry(registry, { ...registry, activeProfileId: null, sessionGeneration: registry.sessionGeneration + 1 }), /offline-maintenance-busy/u);
    assert.deepEqual(f.machine.readProfileRegistry(), registry);
    owner.assertLive();
    assert.deepEqual(storageTree(f.stateRoot), before);
  } finally { owner.release(); restore.release(); await f.close(); }
});

it("refuses loss of the authenticated canonical head instead of treating it as a default", async () => {
  const f = await readyBoundEight(), restore = f.acquireRestore();
  const owner = await f.machine.upgrade.forStoppedProfileUpgrade({ browserClosure: profileBrowserClosure, profileId: f.claim, restore, clock: systemClock, hostFacts });
  const head = join(f.machine.stateRoot, "machine", "credential-keys", `${f.binding.profileId}.json`), saved = join(f.workspace, "owned-head-preimage");
  let moved = false;
  try {
    assert.equal(existsSync(head), true);
    renameSync(head, saved); moved = true;
    const before = storageTree(f.stateRoot);
    assert.throws(() => owner.assertLive(), { message: "runtime-control: profile-stopped-upgrade-key-required" });
    assert.deepEqual(storageTree(f.stateRoot), before);
  } finally {
    if (moved) renameSync(saved, head);
    owner.release(); restore.release(); await f.close();
  }
});

it("excludes a new signup operation while READY maintenance custody is held", async () => {
  const f = await readyBoundEight(), restore = f.acquireRestore();
  const owner = await f.machine.upgrade.forStoppedProfileUpgrade({ browserClosure: profileBrowserClosure, profileId: f.claim, restore, clock: systemClock, hostFacts });
  try {
    const before = storageTree(f.stateRoot);
    const emailKey = createProfileVerifiers(f.machine.stateRoot).emailKeyFor(`${randomUUID()}@example.invalid`);
    const registry = f.machine.readProfileRegistry();
    assert.throws(() => f.machine.machine.beginProfileSignUp({ firstName: "Upgrade", lastName: "Pending", createdAt: IsoInstantSchema.parse(systemClock.now().toISOString()),
      emailKey, commandFingerprint: "a".repeat(64) }), /offline-maintenance-busy/u);
    assert.deepEqual(f.machine.readProfileRegistry(), registry);
    owner.assertLive();
    assert.deepEqual(storageTree(f.stateRoot), before);
  } finally { owner.release(); restore.release(); await f.close(); }
});

it("cannot recreate a ready source removed after real stopped inspection and before native writable open", async () => {
  const f = await readyBoundEight(), restore = f.acquireRestore();
  const owner = await f.machine.upgrade.forStoppedProfileUpgrade({ browserClosure: profileBrowserClosure, profileId: f.claim, restore, clock: systemClock, hostFacts });
  const saved = join(f.workspace, "owned-source-preimage");
  const inspect = AuthorityDatabase.stopped.inspectStoppedUpgrade.bind(AuthorityDatabase);
  let crossed = false;
  const spy = vi.spyOn(AuthorityDatabase.stopped, "inspectStoppedUpgrade").mockImplementation(({ admission: actual, path, processLockRoot: root, clock }) => {
    assert.equal(actual, owner); assert.equal(path, f.path); assert.equal(root, f.processLockRoot);
    const result = inspect({ admission: actual, path, processLockRoot: root, clock });
    assert.equal(result.schemaVersion, 8);
    renameSync(f.path, saved); crossed = true;
    return result;
  });
  try {
    const before = storageTree(f.stateRoot);
    delete before["state.db"];
    assert.throws(() => AuthorityDatabase.stopped.upgradeStopped({ admission: owner, path: f.path, processLockRoot: f.processLockRoot, clock: systemClock }),
      error => error instanceof Error && Reflect.get(error, "code") === "ERR_SQLITE_ERROR" && Reflect.get(error, "errcode") === 14);
    assert.equal(crossed, true);
    assert.equal(existsSync(f.path), false);
    assert.deepEqual(storageTree(f.stateRoot), before);
    assert.throws(() => owner.assertLive(), { message: "profile-stopped-upgrade-source-changed" });
  } finally {
    spy.mockRestore();
    if (crossed) renameSync(saved, f.path);
    owner.release(); restore.release(); await f.close();
  }
});

it("refuses an unowned copy before issuing any READY migration or backup authority", async () => {
  const f = await readyBoundEight();
  try {
    writeFileSync(join(f.stateRoot, "owned-unclassified-copy"), "{}", { mode: 0o600, flag: "wx" });
    const before = storageTree(f.stateRoot);
    await assert.rejects(upgradeReadyProfileStorage(profileBrowserClosure, f.machine, f.claim, { input: { plan: false, hostFacts }, clock: systemClock }),
      { message: "profile-inventory-unowned-entry" });
    assert.deepEqual(storageTree(f.stateRoot), before);
    assert.equal(existsSync(join(f.stateRoot, "backups")), false);
  } finally { await f.close(); }
});

it("revokes READY custody on exact artifact-root ancestry substitution", async () => {
  const f = await readyBoundEight(), restore = f.acquireRestore();
  const owner = await f.machine.upgrade.forStoppedProfileUpgrade({ browserClosure: profileBrowserClosure, profileId: f.claim, restore, clock: systemClock, hostFacts });
  const artifacts = join(f.stateRoot, "artifacts"), saved = join(f.workspace, "owned-artifacts-preimage");
  let moved = false;
  try {
    assert.deepEqual(readdirSync(artifacts), []);
    const before = storageTree(f.stateRoot);
    renameSync(artifacts, saved); moved = true; mkdirSync(artifacts, { mode: 0o700 });
    assert.throws(() => owner.assertLive(), { message: "directory-integrity: credential ancestor identity changed" });
    assert.deepEqual(storageTree(f.stateRoot), before);
    rmdirSync(artifacts); renameSync(saved, artifacts); moved = false;
    assert.throws(() => owner.assertLive(), { message: "profile-stopped-upgrade-source-changed" });
  } finally {
    if (moved) { assert.deepEqual(readdirSync(artifacts), []); rmdirSync(artifacts); renameSync(saved, artifacts); }
    owner.release(); restore.release(); await f.close();
  }
});

it("upgrades a frozen schema 23 older-build store through its original fingerprint, a verified backup and strict readback", async () => {
  const f = await readyBoundEight("idle", 23);
  try {
    const originalFingerprint = replantOlderBuildAuthority(f.path, 23);
    const before = rawEight(f.path, 23);
    const result = await upgradeReadyProfileStorage(profileBrowserClosure, f.machine, f.claim, { input: { plan: false, hostFacts }, clock: systemClock });
    assert.deepEqual(result, { state: "upgraded", fromSchemaVersion: 23, toSchemaVersion: CURRENT_AUTHORITY_SCHEMA_VERSION, credentials: "unchanged" });
    const after = rawEight(f.path, CURRENT_AUTHORITY_SCHEMA_VERSION);
    for (const [table, rows] of Object.entries(before)) {
      if (assertEmptyRetiredWorkbookTable(f.path, table, rows)) continue;
      if (table === "timeline_events" || table === "debug_events") { assertRelocatedFixtureLogRows(f.path, table, rows); continue; }
      if (table === "worker_slots") continue;
      if (table === "database_states") assert.deepEqual(after[table]?.map(row => ({ ...row })), rows.map(row => ({ ...row, schema_version: CURRENT_AUTHORITY_SCHEMA_VERSION })));
      else if (table === "database_upgrades") assert.deepEqual(after[table]?.slice(0, rows.length), rows);
      else if (table === "run_search") assert.deepEqual(after[table]?.map(row => ({ ...row })), upgradedRunSearch(rows));
      else assert.deepEqual(after[table], rows, table);
    }
    assert.deepEqual(after.workflow_workbook_selections, []);
    const present = new DatabaseSync(f.path, { readOnly: true });
    try {
      assert.equal(present.prepare("SELECT count(*) AS count FROM sqlite_schema WHERE name IN ('worker_leases','worker_controls','browser_sessions')").get()?.count, 0);
    } finally { present.close(); }
    const manifests = readdirSync(join(f.stateRoot, "backups", "authority")).filter(name => name.endsWith(".manifest.json"));
    assert.equal(manifests.length, 1);
    const manifestName = manifests[0];
    assert.ok(manifestName);
    const manifest = AuthorityBackupManifestSchema.parse(JSON.parse(readFileSync(join(f.stateRoot, "backups", "authority", manifestName), "utf8")));
    assert.equal(manifest.schemaVersion, 23);
    assert.equal(manifest.authorityContentFingerprint, originalFingerprint);
    assert.equal(manifest.sha256, digest(join(f.stateRoot, "backups", "authority", manifest.backupFileName)));
    assert.deepEqual(rawEight(join(f.stateRoot, "backups", "authority", manifest.backupFileName), 23), before);
    const fresh = f.machine.profiles.admitProfile(f.binding.profileId);
    try {
      const verified = verifyStoppedBackupManifestAtPath(fresh, join(f.stateRoot, "backups", "authority", manifestName));
      assert.equal(verified.manifest.schemaVersion, 23);
      assert.equal(verified.manifest.authorityContentFingerprint, originalFingerprint);
      const credentials = createCredentialStore({ admission: fresh, stateRoot: f.stateRoot });
      const database = AuthorityDatabase.open(fresh, { path: f.path, busyTimeoutMs: 250, migrationOwner: "older-build-readback" }, systemClock,
        undefined, undefined, undefined, credentials);
      try {
        assert.equal(database.authority.workbooks.lastUsed("person-lookup"), undefined);
        const replay = executeSettingsCommand({ authority: database, clock: systemClock, ids: { uuid: randomUUID },
          settings: createSettingsApplicationExecutor(() => { throw new Error("older-build-readback-reapplied"); }, credentials) }, f.command);
        assert.deepEqual(replay, { ...f.saved, state: "already-applied" });
      } finally { database.close(); }
    } finally { fresh.release(); }
  } finally { await f.close(); }
});


function plantPredecessorWorkerCustody(path: string) {
  const raw = new DatabaseSync(path, { enableForeignKeyConstraints: true }), now = systemClock.now().toISOString();
  try {
    const pool = WorkerPoolRecordSchema.parse({ workflow: "person-lookup", desiredWorkers: 1, version: 2, plannedBy: LOCAL_OPERATOR_ACTOR_ID, plannedAt: now, createdAt: now, updatedAt: now });
    raw.prepare("INSERT INTO worker_pools VALUES(?,?,?,?,?,?)").run(pool.workflow, pool.desiredWorkers, pool.version, canonicalJsonStringify(pool), now, now);
    const planId = randomUUID();
    insertNativeCommand(raw, { commandId: planId, requestedAt: now, requestedBy: LOCAL_OPERATOR_ACTOR_ID, source: "dashboard", family: "worker-browser",
      type: "plan-worker-count", target: { workflowId: "person-lookup", expectedVersion: 1 }, payload: { desiredWorkers: 1 } });
    const slot = (workerId: string, ordinal: number, retiredAt: string | null) => ({ workerId, workflow: "person-lookup", ordinal, poolIndex: 1,
      membershipRevision: 1, phase: "idle", retiredAt, retirementCommandId: retiredAt === null ? null : planId, reservationCommandId: planId, createdAt: now, updatedAt: now });
    for (const row of [slot("person-lookup-worker-1", 1, now), slot("person-lookup-worker-2", 2, null)]) {
      raw.prepare("INSERT INTO worker_slots(id,workflow,ordinal,membership_revision,phase,retired_at,retirement_command_id,reservation_command_id,payload_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)")
        .run(row.workerId, row.workflow, row.ordinal, row.membershipRevision, row.phase, row.retiredAt, row.retirementCommandId, row.reservationCommandId, canonicalJsonStringify(row), now, now);
    }
    for (const [generation, directive] of [[1, "run"], [2, "pause"]] as const) {
      raw.prepare("INSERT INTO worker_leases VALUES(?,?,'person-lookup',?,1,'idle',?,NULL,1,'{}',?,?)").run(`lease-${String(generation)}`, "person-lookup-worker-2", generation, directive, now, now);
    }
    const retryId = writePredecessorUncertainRetry(raw, { workflowId: "person-lookup", workerId: "person-lookup-worker-2", leaseGeneration: 2, now });
    const lifetime = { membershipRevision: 1, leaseGeneration: 2 };
    const queued = predecessorRunRecordFromRow(raw.prepare("SELECT * FROM runs ORDER BY id LIMIT 1").get());
    const claimed = PredecessorRunRecordSchema.parse({ ...queued, version: queued.version + 1, claimGeneration: 1,
      lifecycle: { state: "claimed", workerId: "person-lookup-worker-2", claimedAt: now, heartbeatAt: now } });
    const columns = runRecordColumns(claimed, PredecessorRunRecordSchema);
    const lifecycle = z.record(z.string(), z.unknown()).parse(JSON.parse(String(columns.lifecycle_json)));
    const stored = { ...columns, lifecycle_json: canonicalJsonStringify({ ...lifecycle, lifecycle: { ...z.record(z.string(), z.unknown()).parse(lifecycle.lifecycle), workerLifetime: lifetime } }) };
    const triggers = raw.prepare("SELECT name,sql FROM sqlite_schema WHERE type='trigger' AND tbl_name IN ('runs','run_search')").all();
    for (const trigger of triggers) raw.exec(`DROP TRIGGER "${String(trigger.name)}"`);
    try {
      raw.prepare(`UPDATE runs SET ${Object.keys(stored).map(key => `${key}=?`).join(",")} WHERE id=?`).run(...Object.values(stored), queued.envelope.runId);
      raw.prepare("UPDATE run_search SET source_version=?, state='claimed', metadata_json=json_set(metadata_json,'$.sourceVersion',?) WHERE run_id=?").run(claimed.version, claimed.version, queued.envelope.runId);
    } finally { for (const trigger of triggers) raw.exec(String(trigger.sql)); }
    return { runId: queued.envelope.runId, retryId };
  } finally { raw.close(); }
}

it.each([20, 21, 22] as const)("converts populated schema %s worker custody through backup and upgrade and reads it back strictly", async sourceVersion => {
  const f = await readyBoundEight("queued", sourceVersion);
  try {
    const { runId, retryId } = plantPredecessorWorkerCustody(f.path);
    const stopped = new DatabaseSync(f.path, { readOnly: true });
    try { assert.equal(inspectNativeAuthority(stopped, sourceVersion).schemaVersion, sourceVersion); } finally { stopped.close(); }
    assert.equal((await upgradeProfileAtStartup(profileBrowserClosure, f.machine, f.claim, { hostFacts, clock: systemClock })).state, "upgraded");
    const backupDirectory = join(f.stateRoot, "backups", "authority");
    assert.ok(readdirSync(backupDirectory).filter(name => name.endsWith(".manifest.json"))
      .some(name => AuthorityBackupManifestSchema.parse(JSON.parse(readFileSync(join(backupDirectory, name), "utf8"))).schemaVersion === sourceVersion));
    const fresh = f.machine.profiles.admitProfile(f.binding.profileId);
    try {
      const database = AuthorityDatabase.open(fresh, { path: f.path, busyTimeoutMs: 250, migrationOwner: "selected-profile-runtime" }, systemClock,
        undefined, undefined, undefined, createCredentialStore({ admission: fresh, stateRoot: f.stateRoot }));
      try {
        assert.deepEqual(database.authority.workerSlots.list("person-lookup").map(slot => [slot.workerId, slot.poolIndex, slot.paused, slot.retiredAt === null]),
          [["person-lookup-worker-1", 1, false, false], ["person-lookup-worker-2", 1, true, true]]);
      } finally { database.close(); }
    } finally { fresh.release(); }
    const raw = new DatabaseSync(f.path, { readOnly: true });
    try {
      assert.equal(inspectNativeAuthority(raw).schemaVersion, CURRENT_AUTHORITY_SCHEMA_VERSION);
      assert.equal(raw.prepare("SELECT count(*) AS count FROM runs WHERE id=?").get(runId)?.count, 0);
      assert.equal(raw.prepare("SELECT count(*) AS count FROM deleted_runs WHERE run_id=?").get(runId)?.count, 1);
      assert.equal(raw.prepare("SELECT count(*) AS count FROM commands WHERE family='worker-browser' OR request_json LIKE '%workerLifetime%'").get()?.count, 0);
      assert.equal(raw.prepare("SELECT count(*) AS count FROM command_audits WHERE command_id=?").get(retryId)?.count, 0);
      for (const table of ["worker_leases", "worker_controls", "browser_sessions"]) assert.equal(raw.prepare("SELECT name FROM sqlite_schema WHERE name=?").get(table), undefined);
    } finally { raw.close(); }
  } finally { await f.close(); }
});
