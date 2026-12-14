import { replantOlderBuildAuthority } from "../../../support/fixtures/storage/older-build-authority.js";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { it } from "vitest";
import { profileBrowserClosure } from "../../../../src/backend/runtime/browser/profile-browser-closure.js";
import { createCredentialStore } from "../../../../src/backend/storage/configuration/credential-store.js";
import { upgradeProfileAtStartup, upgradeReadyProfileStorage } from "../../../../src/backend/storage/maintenance/upgrade.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { verifyStoppedBackupManifestAtPath } from "../../../../src/backend/storage/sqlite/backup-service.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION } from "../../../../src/backend/storage/sqlite/migrations.js";
import { systemClock } from "../../../../src/rules/time/clock.js";
import { deriveSchemaHash } from "../../../../src/models/validation/schema-bound-value.js";
import { JsonValueSchema } from "../../../../src/rules/validation/canonical-json.js";
import { AuthorityUpgradeRecordSchema } from "../../../../src/models/config/authority.js";
import { AuthorityBackupManifestSchema } from "../../../../src/backend/storage/sqlite/recovery-contracts.js";
import { assertEmptyRetiredWorkbookTable, assertRelocatedFixtureLogRows, hostFacts, digest, readyBoundEight, rawEight, upgradedRunSearch, workbookFormats } from "../../../support/helpers/storage/ready-bound-upgrade.js";

function assertHistoricalBackup(stateRoot: string, before: ReturnType<typeof rawEight>, originalFingerprint: string) {
  const directory = join(stateRoot, "backups", "authority");
  const manifests = readdirSync(directory).filter(name => name.endsWith(".manifest.json"));
  assert.equal(manifests.length, 1);
  const manifestName = manifests[0];
  assert.ok(manifestName);
  const manifestPath = join(directory, manifestName);
  const manifest = AuthorityBackupManifestSchema.parse(JSON.parse(readFileSync(manifestPath, "utf8")));
  assert.equal(manifest.schemaVersion, 24);
  assert.equal(manifest.authorityContentFingerprint, originalFingerprint);
  const backupPath = join(directory, manifest.backupFileName);
  assert.equal(manifest.sha256, digest(backupPath));
  assert.deepEqual(rawEight(backupPath, 24), before);
  return manifestPath;
}

it.each(workbookFormats.flatMap(format => (['terminal-run', 'plan', 'consumed-plan'] as const).map(owner => ({ ...format, owner }))))(
  'upgrades schema 24 $format $owner references through a verified historical backup and strict current readback', async ({ owner, schema, value }) => {
  const f = await readyBoundEight(owner === 'terminal-run' ? 'queued' : 'idle', 24, false,
    { owner, schemaHash: deriveSchemaHash(schema, 'output'), value: JsonValueSchema.parse(schema.parse(value)) });
  try {
    const originalFingerprint = replantOlderBuildAuthority(f.path, 24);
    const before = rawEight(f.path, 24);
    const result = await upgradeReadyProfileStorage(profileBrowserClosure, f.machine, f.claim, { input: { plan: false, hostFacts }, clock: systemClock });
    assert.deepEqual(result, { state: 'upgraded', fromSchemaVersion: 24, toSchemaVersion: CURRENT_AUTHORITY_SCHEMA_VERSION, credentials: 'unchanged' });
    const after = rawEight(f.path, CURRENT_AUTHORITY_SCHEMA_VERSION);
    for (const [table, rows] of Object.entries(before)) {
      if (assertEmptyRetiredWorkbookTable(f.path, table, rows)) continue;
      if (table === "timeline_events" || table === "debug_events") { assertRelocatedFixtureLogRows(f.path, table, rows); continue; }
      if (table === 'database_states') assert.deepEqual(after[table]?.map(row => ({ ...row })), rows.map(row => ({ ...row, schema_version: CURRENT_AUTHORITY_SCHEMA_VERSION })));
      else if (table === 'database_upgrades') assert.deepEqual(after[table]?.slice(0, rows.length), rows);
      else if (table === "run_search") assert.deepEqual(after[table]?.map(row => ({ ...row })), upgradedRunSearch(rows));
      else assert.deepEqual(after[table], rows);
    }
    assert.deepEqual(after.workflow_workbook_selections, []);
    const settled = after.database_upgrades?.find(row => row.phase === 'settled');
    assert.ok(settled && typeof settled.payload_json === 'string');
    const record = AuthorityUpgradeRecordSchema.parse(JSON.parse(settled.payload_json));
    assert.ok(record.phase === 'settled');
    const manifestPath = assertHistoricalBackup(f.stateRoot, before, originalFingerprint);
    const fresh = f.machine.profiles.admitProfile(f.binding.profileId);
    try {
      const verified = verifyStoppedBackupManifestAtPath(fresh, manifestPath);
      assert.equal(verified.manifest.schemaVersion, 24);
      assert.equal(verified.manifest.authorityContentFingerprint, originalFingerprint);
      const database = AuthorityDatabase.open(fresh, { path: f.path, busyTimeoutMs: 250, migrationOwner: 'selection-upgrade-readback' }, systemClock,
        undefined, undefined, undefined, createCredentialStore({ admission: fresh, stateRoot: f.stateRoot }));
      try { assert.equal(database.authority.workbooks.lastUsed('person-lookup'), undefined); }
      finally { database.close(); }
    } finally { fresh.release(); }
  } finally { await f.close(); }
});

it.each(workbookFormats)(
  'names the queued run whose $format reference has no retained version and preserves the source rows', async ({ schema, value }) => {
  const f = await readyBoundEight('queued', 24, false,
    { owner: 'run', schemaHash: deriveSchemaHash(schema, 'output'), value: JsonValueSchema.parse(schema.parse(value)) });
  try {
    const originalFingerprint = replantOlderBuildAuthority(f.path, 24);
    const before = rawEight(f.path, 24);
    const queued = before.runs?.[0];
    assert.ok(queued && typeof queued.id === 'string');
    await assert.rejects(upgradeProfileAtStartup(profileBrowserClosure, f.machine, f.claim, { hostFacts, clock: systemClock }),
      { message: `workbook-no-versions-historical-reference-unresolvable: ${queued.id} (queued). The captured workbook version is unavailable or cannot be read.` });
    assert.deepEqual(rawEight(f.path, 24), before);
    assertHistoricalBackup(f.stateRoot, before, originalFingerprint);
  } finally { await f.close(); }
});
