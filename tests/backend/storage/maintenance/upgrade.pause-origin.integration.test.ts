import { prepareUnenrolledPredecessor } from "../../../support/helpers/admission-fixture.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, it } from "vitest";
import { requireLifecycleApplied, resumeSystemPausedRuns, RunRecordService } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { profileBrowserClosure } from "../../../../src/backend/runtime/browser/profile-browser-closure.js";
import { upgradeProfileAtStartup } from "../../../../src/backend/storage/maintenance/upgrade.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { verifyBackupManifestAtPath } from "../../../../src/backend/storage/sqlite/backup-service.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION } from "../../../../src/backend/storage/sqlite/migrations.js";
import { runRecordFromRow } from "../../../../src/backend/storage/sqlite/run-record-row.js";
import { runSettlementContext } from "../../../../src/backend/storage/sqlite/run-settlement-row.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { CONFIG_SNAPSHOT } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { restoreSchema59WorkbookLayout } from "../../../support/fixtures/storage/workbook-library-layout.js";
import { runRecordOf } from "../../../support/helpers/backend/dashboard-harness.js";
import { createBackupFixtures } from "../../../support/helpers/storage/backup-fixtures.js";

const NOW = "2026-09-06T20:00:00.000Z";
const clock = manualClock(new Date(NOW));
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });
const { openCurrentWorld } = createBackupFixtures(cleanups, clock);

function runService(database: AuthorityDatabase) {
  return new RunRecordService({ database, clock, ids: { uuid: randomUUID },
    publishQueued: () => { throw new Error("upgrade must reuse the existing run"); } });
}

function retainedEvidence(database: DatabaseSync) {
  const { terminal_run_json: terminal, ...result } = database.prepare("SELECT * FROM run_results").get() ?? {};
  assert.equal(typeof terminal, "string");
  const audit = database.prepare("SELECT * FROM command_audits ORDER BY id").all();
  return { result, audit };
}

it.each([
  { changed: "nothing", field: null, value: null },
  { changed: "the pause origin", field: "$.pause.origin", value: "shutdown" },
  { changed: "the pause time", field: "$.pause.requestedAt", value: "2026-09-06T19:59:59.000Z" },
] as const)("checks the schema-59 upgrade inventory when readback changes $changed", async ({ field, value }) => {
  const world = await openCurrentWorld();
  world.database.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
  const run = runRecordOf({ seed: 708, enqueuedAt: NOW });
  assert.equal(world.database.authority.runs.enqueue(run).state, "inserted");
  const { runId } = run.envelope;
  const commandId = randomUUID();
  const service = runService(world.database);
  const paused = requireLifecycleApplied(service.pause({ commandId, runId, expectedVersion: run.version }));
  const originalAudit = world.database.authority.lifecycleJournal.findAuditByCommand(commandId);
  assert.ok(originalAudit);
  const upcoming = runRecordOf({ seed: 709, enqueuedAt: NOW });
  const terminalId = upcoming.envelope.runId;
  assert.equal(world.database.authority.runs.enqueue(upcoming).state, "inserted");
  const beforeCancel = requireLifecycleApplied(service.pause({ commandId: randomUUID(), runId: terminalId, expectedVersion: upcoming.version }));
  const cancelled = requireLifecycleApplied(service.transition({ commandId: randomUUID(), runId: terminalId, expectedVersion: beforeCancel.version,
    lifecycle: { state: "terminal", outcome: "cancelled", endedAt: NOW } }));
  assert.ok(beforeCancel.pause);
  const terminal = { ...cancelled, pause: beforeCancel.pause };
  const { origin: _origin, ...legacyPause } = beforeCancel.pause;
  world.closeDatabase();

  const legacyEvidence = (() => {
    using predecessor = new DatabaseSync(world.authorityPath);
    const guard = predecessor.prepare("SELECT sql FROM sqlite_schema WHERE name='run_results_immutable'").get()?.sql;
    assert.equal(typeof guard, "string");
    predecessor.exec(`BEGIN EXCLUSIVE;
      UPDATE runs SET lifecycle_json=json_remove(lifecycle_json,'$.pause.origin') WHERE pause_state IS NOT NULL;
      DROP TRIGGER run_results_immutable`);
    const preserved = predecessor.prepare("UPDATE run_results SET terminal_run_json=json_set(terminal_run_json,'$.pause',json(?)) WHERE run_id=?")
      .run(JSON.stringify(legacyPause), terminalId);
    assert.equal(Number(preserved.changes), 1);
    restoreSchema59WorkbookLayout(predecessor);
    predecessor.exec(`${String(guard)};
      UPDATE database_states SET schema_version=59;
      PRAGMA user_version=59;
      COMMIT`);
    assert.throws(() => runRecordFromRow(predecessor.prepare("SELECT * FROM runs WHERE id=?").get(runId)));
    return { ...retainedEvidence(predecessor), guard };
  })();

  prepareUnenrolledPredecessor(world.machine, world.admission.profileBinding.profileId);
  let mutated = false;
  const upgrade = upgradeProfileAtStartup(profileBrowserClosure, world.machine, world.admission.profileBinding.profileId,
    { hostFacts: { primaryDisplay: null }, clock, onStage: stage => {
      if (stage !== "readback" || field === null) return;
      using database = new DatabaseSync(world.authorityPath);
      const change = database.prepare("UPDATE runs SET lifecycle_json=json_set(lifecycle_json,?,?) WHERE id=?").run(field, value, runId);
      assert.equal(Number(change.changes), 1);
      mutated = true;
    } });
  if (field !== null) {
    await assert.rejects(upgrade, { message: "profile-stopped-upgrade-resources-changed" });
    assert.equal(mutated, true);
    return;
  }
  const report = await upgrade;
  assert.equal(report.state, "upgraded");
  assert.equal(report.fromSchemaVersion, 59);
  assert.equal(report.toSchemaVersion, CURRENT_AUTHORITY_SCHEMA_VERSION);
  const manifests = readdirSync(world.backupDirectory).filter(name => name.endsWith(".manifest.json"));
  assert.equal(manifests.length, 1);
  const { backupPath, manifest } = await verifyBackupManifestAtPath(world.admission, join(world.backupDirectory, manifests[0]));
  assert.equal(manifest.schemaVersion, 59);
  using backup = new DatabaseSync(backupPath, { readOnly: true });
  const legacy = backup.prepare("SELECT pause_state AS state, json_extract(lifecycle_json,'$.pause.origin') AS origin FROM runs WHERE id=?").get(runId);
  assert.equal(legacy?.state, "paused");
  assert.equal(legacy?.origin, null);
  const { guard, ...evidence } = legacyEvidence;
  assert.deepEqual(retainedEvidence(backup), evidence);
  const oldSnapshot = backup.prepare("SELECT * FROM run_results").get();
  assert.ok(oldSnapshot);
  assert.throws(() => runSettlementContext(oldSnapshot));
  const priorPause = runSettlementContext(oldSnapshot, manifest.schemaVersion).pause;
  assert.ok(priorPause);
  assert.equal(priorPause.state, "paused");
  assert.equal(Object.hasOwn(priorPause, "origin"), false);
  {
    using readback = new DatabaseSync(world.authorityPath);
    assert.deepEqual(retainedEvidence(readback), evidence);
    assert.deepEqual(runSettlementContext(readback.prepare("SELECT * FROM run_results").get()), terminal);
    assert.equal(readback.prepare("SELECT sql FROM sqlite_schema WHERE name='run_results_immutable'").get()?.sql, guard);
    assert.throws(() => readback.exec("UPDATE run_results SET terminal_run_json=terminal_run_json"), /retained-evidence-immutable/);
  }

  const upgraded = AuthorityDatabase.open(world.admission, { path: world.authorityPath, busyTimeoutMs: 250,
    migrationOwner: "backup-test" }, clock, undefined, undefined, undefined, world.credentials);
  try {
    resumeSystemPausedRuns(upgraded, runService(upgraded));
    assert.deepEqual(upgraded.authority.runs.get(runId), paused);
    assert.equal(upgraded.authority.lifecycleJournal.findRunResume(runId), undefined);
    assert.deepEqual(upgraded.authority.lifecycleJournal.findAuditByCommand(commandId), originalAudit);
  } finally { upgraded.close(); }
});
