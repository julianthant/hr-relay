import { createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";
import { assertUpgradedRunSettlementRows } from "../../../support/fixtures/storage/historical-run-schema.js";
import { restoreSchema42AssistantStorage } from "../../../support/fixtures/storage/historical-recent-schema.js";
import { prePreferencesSettingsRow } from "../../../support/fixtures/storage/person-preferences-predecessor.js";
import { donePage, sourceFixture } from "../../../support/fixtures/ocr/source-pages.js";
import { insertMalformedLegacyOcrExtraction, historicalOcrExtractions } from "../../../support/fixtures/storage/ocr-extractions.js";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it } from "vitest";
import { profileBrowserClosure } from "../../../../src/backend/runtime/browser/profile-browser-closure.js";
import { createCredentialStore } from "../../../../src/backend/storage/configuration/credential-store.js";
import { upgradeProfileAtStartup, upgradeReadyProfileStorage } from "../../../../src/backend/storage/maintenance/upgrade.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { inspectNativeAuthority } from "../../../../src/backend/storage/sqlite/authority-inspection.js";
import { inspectAuthorityBackupReadOnly } from "../../../../src/backend/storage/sqlite/backup-inspection.js";
import { verifyStoppedBackupManifestAtPath } from "../../../../src/backend/storage/sqlite/backup-service.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION } from "../../../../src/backend/storage/sqlite/migrations.js";
import { systemClock } from "../../../../src/rules/time/clock.js";
import { storageTree } from "../../../support/helpers/integration/storage-recovery-fixture.js";
import { assertEmptyRetiredWorkbookTable, assertRelocatedFixtureLogRows, assertGrantTableRetired, hostFacts, readyBoundEight, rawEight } from "../../../support/helpers/storage/ready-bound-upgrade.js";

const witnessRefusal = { name: "StoreWitnessRefused", message: "stopped-store-witness-generation" };

it("refuses a schema rollback that retains the enrolled current witness", async () => {
  const profile = await createBoundProfileFixture();
  try {
    const profileId = profile.admission.profileBinding.profileId;
    profile.admission.release();
    {
      using raw = new DatabaseSync(profile.path);
      restoreSchema42AssistantStorage(raw);
    }
    await assert.rejects(upgradeProfileAtStartup(profileBrowserClosure, profile.machine, profileId, { hostFacts, clock: systemClock }), witnessRefusal);
  } finally { await profile.close(); }
});

it("refuses admission after a generation increment without witness publication", async () => {
  const profile = await createBoundProfileFixture();
  try {
    const profileId = profile.admission.profileBinding.profileId;
    {
      using raw = new DatabaseSync(profile.path);
      raw.exec("UPDATE database_states SET authority_generation=authority_generation+1,search_generation=search_generation+1 WHERE id=1");
    }
    assert.throws(() => profile.machine.profiles.admitProfile(profileId), witnessRefusal);
  } finally { await profile.close(); }
});

type TableRows = ReturnType<typeof rawEight>[string];

function assertRetainedRows(table: string, before: TableRows, after: TableRows | undefined, sourceVersion: number): void {
  if (table === "database_states") assert.deepEqual(after?.map(row => ({ ...row })), before.map(row => ({ ...row, schema_version: CURRENT_AUTHORITY_SCHEMA_VERSION })));
  else if (table === "runs") assert.deepEqual(after?.map(row => ({ ...row })), before.map(row => ({ ...row, pause_state: null })));
  else if (table === "database_upgrades") assert.deepEqual(after?.slice(0, before.length), before);
  else if (table === "run_search") assert.deepEqual(after?.map(row => ({ ...row })), before.map(row => ({ ...row, ocr_subject_terms: null })));
  else assert.deepEqual(after?.map(row => sourceVersion < 16 ? prePreferencesSettingsRow(table, row) : { ...row }), before.map(row => ({ ...row })));
}

it.each([9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19] as const)("upgrades supported schema %s to the current version with exact source proof", async sourceVersion => {
  const f = await readyBoundEight("idle", sourceVersion);
  try {
    const before = rawEight(f.path);
    const result = await upgradeReadyProfileStorage(profileBrowserClosure, f.machine, f.claim, { input: { plan: false, hostFacts }, clock: systemClock });
    assert.deepEqual(result, { state: "upgraded", fromSchemaVersion: sourceVersion, toSchemaVersion: CURRENT_AUTHORITY_SCHEMA_VERSION, credentials: "unchanged" });
    const upgraded = new DatabaseSync(f.path, { readOnly: true });
    try {
      assert.ok(upgraded.prepare("PRAGMA table_info(runs)").all().some(column => column.name === "pause_state"));
      assert.equal(upgraded.prepare("SELECT count(*) AS count FROM sqlite_schema WHERE type='trigger' AND name IN ('run_pause_insert','run_pause_update')").get()?.count, 2);
    } finally { upgraded.close(); }
    assertGrantTableRetired(f.path);
    const after = rawEight(f.path);
    for (const [table, rows] of Object.entries(before)) {
      if (assertEmptyRetiredWorkbookTable(f.path, table, rows)) continue;
      if (table === "timeline_events" || table === "debug_events") assertRelocatedFixtureLogRows(f.path, table, rows);
      else if (table === "run_results" || table === "run_receipts") assertUpgradedRunSettlementRows(table, after[table] ?? [], before);
      else assertRetainedRows(table, rows, after[table], sourceVersion);
    }
    const fresh = f.machine.profiles.admitProfile(f.binding.profileId);
    try { assert.equal(fresh.upgrade.profileMaintenanceSchemaVersion(), CURRENT_AUTHORITY_SCHEMA_VERSION); }
    finally { fresh.release(); }
  } finally { await f.close(); }
});

it.each([11, 12] as const)('upgrades populated schema %s workbooks without replacing masters or claiming automatic revisions were operator versions', async version => {
  const f = await readyBoundEight('idle', version);
  const at = '2026-01-01T00:00:00.000Z';
  const first = { libraryId: 'migration-workbook', version: 1, createdAt: at, savedAt: at,
    workbook: { libraryId: 'migration-workbook', name: 'Before.xlsx', themes: [], hasFormulas: false,
      sheets: [{ id: 'sheet', name: 'People', width: 1, hidden: [], rows: [{ id: 'row', cells: [{ value: 'original' }] }] }] } };
  const second = { ...first, version: 2, workbook: { ...first.workbook, name: 'Master.xlsx' } };
  const raw = new DatabaseSync(f.path);
  try {
    raw.prepare('INSERT INTO workbook_library(id,version,created_at,saved_at,payload_json) VALUES(?,?,?,?,?)').run(second.libraryId, 2, at, at, JSON.stringify(second));
    for (const record of [first, second]) raw.prepare('INSERT INTO workbook_library_history(workbook_id,version,created_at,saved_at,payload_json) VALUES(?,?,?,?,?)').run(record.libraryId, record.version, at, at, JSON.stringify(record));
    assert.equal(inspectNativeAuthority(raw, version).schemaVersion, version);
  } finally { raw.close(); }
  try {
    assert.equal((await upgradeReadyProfileStorage(profileBrowserClosure, f.machine, f.claim, { input: { plan: false, hostFacts }, clock: systemClock })).state, 'upgraded');
    const admission = f.machine.profiles.admitProfile(f.claim);
    try {
      const database = AuthorityDatabase.open(admission, { path: f.path, busyTimeoutMs: 250, migrationOwner: 'workbook-upgrade-proof' }, systemClock, undefined, undefined, undefined, createCredentialStore({ admission, stateRoot: f.stateRoot }));
      try {
        assert.deepEqual(database.authority.workbooks.read(first.libraryId), second);
        assert.deepEqual(database.authority.workbooks.creation(first.libraryId), first);

        assert.equal(database.authority.workbooks.metadata(first.libraryId).typeId, 'general');
        assert.equal(inspectAuthorityBackupReadOnly(admission, f.path).schemaVersion, CURRENT_AUTHORITY_SCHEMA_VERSION);
      } finally { database.close(); }
    } finally { admission.release(); }
  } finally { await f.close(); }
});

it("backs up schema-11 extraction evidence before conversion and retains both source states after restart", async () => {
  const f = await readyBoundEight("idle", 11, true);
  try {
    const extraction = donePage(sourceFixture(1).inputs[0]).output.extraction;
    const id = `${extraction.sourceSha256}#${extraction.sourcePage}#${extraction.formType}`;
    const before = rawEight(f.path).artifacts;
    assert.equal(before?.length, historicalOcrExtractions().length);
    await upgradeReadyProfileStorage(profileBrowserClosure, f.machine, f.claim, { input: { plan: false, hostFacts }, clock: systemClock });
    const restore = f.acquireRestore();
    try {
      const stopped = await f.machine.upgrade.forStoppedProfileUpgrade({ browserClosure: profileBrowserClosure, profileId: f.claim, restore, clock: systemClock, hostFacts });
      try {
        const directory = join(f.stateRoot, "backups", "authority");
        const manifests = readdirSync(directory).filter(name => name.endsWith(".manifest.json"));
        assert.equal(manifests.length, 1);
        const backup = verifyStoppedBackupManifestAtPath(stopped, join(directory, manifests[0]));
        assert.equal(backup.manifest.schemaVersion, 11);
        const raw = new DatabaseSync(backup.backupPath, { readOnly: true });
        try { assert.deepEqual(raw.prepare("SELECT * FROM artifacts").all(), before); }
        finally { raw.close(); }
      } finally { stopped.release(); }
    } finally { restore.release(); }
    const admission = f.machine.profiles.admitProfile(f.claim);
    try {
      const credentials = createCredentialStore({ admission, stateRoot: f.stateRoot });
      const database = AuthorityDatabase.open(admission, { path: f.path, busyTimeoutMs: 250, migrationOwner: "selected-profile-runtime" }, systemClock,
        undefined, undefined, undefined, credentials);
      try {
        assert.deepEqual(database.authority.ocrExtractions.get(id), { binding: "unbound-source", extractionId: id, extraction });
        for (const retained of historicalOcrExtractions()) {
          const extractionId = `${retained.sourceSha256}#${retained.sourcePage}#${retained.formType}`;
          assert.deepEqual(database.authority.ocrExtractions.get(extractionId), { binding: "unbound-source", extractionId, extraction: retained });
        }
        const reading = donePage(sourceFixture(1).inputs[0]).output;
        assert.equal(database.authority.ocrExtractions.insert(reading).state, "inserted");
        assert.deepEqual(database.authority.ocrExtractions.findBySource(extraction.sourceSha256).map(record => record.binding).sort(),
          ["source-bound", ...historicalOcrExtractions().map(() => "unbound-source")]);
      } finally { database.close(); }
    } finally { admission.release(); }
    const restarted = f.machine.profiles.admitProfile(f.claim);
    try {
      const database = AuthorityDatabase.open(restarted, { path: f.path, busyTimeoutMs: 250, migrationOwner: "selected-profile-runtime" }, systemClock,
        undefined, undefined, undefined, createCredentialStore({ admission: restarted, stateRoot: f.stateRoot }));
      try { assert.equal(database.authority.ocrExtractions.findBySource(extraction.sourceSha256).length, historicalOcrExtractions().length + 1); }
      finally { database.close(); }
    } finally { restarted.release(); }
  } finally { await f.close(); }
});

it.each(["artifact-id", "source-column", "payload"] as const)("refuses a stopped schema-11 OCR upgrade with malformed %s without changing source bytes or identity", async fault => {
  const f = await readyBoundEight("idle", 11, true);
  try {
    const raw = new DatabaseSync(f.path);
    try { insertMalformedLegacyOcrExtraction(raw, fault); } finally { raw.close(); }
    const rows = rawEight(f.path), sourceBytes = readFileSync(f.path);
    const before = storageTree(f.stateRoot), machineBefore = storageTree(join(f.machine.stateRoot, "machine"));
    await assert.rejects(upgradeReadyProfileStorage(profileBrowserClosure, f.machine, f.claim, { input: { plan: false, hostFacts }, clock: systemClock }),
      /authority table artifacts failed native record validation/u);
    assert.deepEqual(rawEight(f.path), rows);
    assert.deepEqual(readFileSync(f.path), sourceBytes);
    assert.deepEqual(storageTree(f.stateRoot), before);
    assert.deepEqual(storageTree(join(f.machine.stateRoot, "machine")), machineBefore);
    const unchanged = new DatabaseSync(f.path, { readOnly: true });
    try {
      assert.equal(unchanged.prepare("PRAGMA user_version").get()?.user_version, 11);
      assert.equal(unchanged.prepare("SELECT schema_version FROM database_states").get()?.schema_version, 11);
    } finally { unchanged.close(); }
  } finally { await f.close(); }
});

it.each(([17, 18] as const).flatMap(version => (["run", "terminal-run", "plan", "consumed-plan"] as const).map(owner => ({ version, owner }))))(
  "refuses schema $version incompatible $owner references without changing authority", async ({ version, owner }) => {
    const f = await readyBoundEight(owner.includes("run") ? "queued" : "idle", version, false, { owner, schemaHash: "a".repeat(64) });
    try {
      const bytes = readFileSync(f.path), before = rawEight(f.path, version);
      await assert.rejects(owner === "run"
        ? upgradeProfileAtStartup(profileBrowserClosure, f.machine, f.claim, { hostFacts, clock: systemClock })
        : upgradeReadyProfileStorage(profileBrowserClosure, f.machine, f.claim, { input: { plan: false, hostFacts }, clock: systemClock }), /workbook_reference_schema_upgrade_unproved/u);
      assert.deepEqual(readFileSync(f.path), bytes);
      assert.deepEqual(rawEight(f.path, version), before);
      const raw = new DatabaseSync(f.path, { readOnly: true });
      try {
        assert.equal(raw.prepare("PRAGMA user_version").get()?.user_version, version);
        assert.equal(inspectNativeAuthority(raw, version).schemaVersion, version);
        assert.equal(raw.prepare("SELECT count(*) AS count FROM sqlite_schema WHERE name='workbook_reference_upgrade_guard'").get()?.count, 0);
      } finally { raw.close(); }
    } finally { await f.close(); }
});
