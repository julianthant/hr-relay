import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { vi } from "vitest";
import { composeDashboardRuntime } from "../../../../src/backend/app/composition/dashboard/compose.js";
import { composeProfileRuntime } from "../../../../src/backend/app/composition/profile-runtime.js";
import { resolveConfigWithProvenance } from "../../../../src/backend/app/config/resolve.js";
import { ConfigSnapshotIdSchema } from "../../../../src/rules/identity/ids.js";
import { hostConfigFacts } from "../../../../src/models/config/host-display.js";
import { initialSettingsFileRecord } from "../../../../src/models/config/settings.js";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { AuthoritySourceClosureUnprovedError } from "../../../../src/backend/storage/source-closure.js";
import { openDashboardLogReader } from "../../../../src/backend/storage/sqlite/profile-local-databases.js";
import { withUpgradedBackupCopy } from "../../../../src/backend/storage/sqlite/backup-inspection.js";
import { readonlyAuthorityCopyPrefix, withReadonlyAuthoritySnapshot } from "../../../../src/backend/storage/sqlite/readonly-authority-snapshot.js";
import { createDashboardClient } from "../../../../src/dashboard/client/index.js";
import { manualClock, type Clock } from "../../../../src/rules/time/clock.js";
import { healthyRuntimePreflightRunners } from "../../../support/fixtures/preflight-seams.js";
import { CONFIG_SNAPSHOT } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { restoreSchema36QueryIndexes } from "../../../support/fixtures/storage/historical-run-schema.js";
import { createBackupFixtures } from "../../../support/helpers/storage/backup-fixtures.js";

export const clock = manualClock(new Date("2026-11-23T12:00:00.000Z"));
export const cleanups: (() => void | Promise<void>)[] = [];

export const { openCurrentWorld, takeBackup } = createBackupFixtures(cleanups, clock);
export const queryIndexes = (db: DatabaseSync) => db.prepare(`SELECT name FROM sqlite_master WHERE type='index' AND sql IS NOT NULL
  AND tbl_name IN (SELECT name FROM sqlite_master WHERE type='table') ORDER BY name`).all().map(row => String(row.name)).filter(name => !/_(lookup|owner)$/u.test(name));
export const invocationPlan = (db: DatabaseSync) => db.prepare(`EXPLAIN QUERY PLAN SELECT * FROM commands WHERE family='run-lifecycle'
  AND json_extract(request_json,'$.operation')='delegation-invocation' AND json_extract(request_json,'$.request.manifestId')=? ORDER BY id`).all("x").map(row => String(row.detail)).join("\n");

export function initializeCopyConfig(copy: Awaited<ReturnType<typeof openCurrentWorld>>, at: Clock) {
  const resolved = resolveConfigWithProvenance(initialSettingsFileRecord().settings, hostConfigFacts({}), at,
    { stateRoot: copy.stateRoot, artifactRoot: join(copy.stateRoot, "artifacts") });
  const configSnapshotId = ConfigSnapshotIdSchema.parse(randomUUID());
  copy.database.authority.runtimeConfig.initialize({ ...CONFIG_SNAPSHOT, configSnapshotId,
    fingerprint: resolved.fingerprint, config: resolved.config, provenance: resolved.provenance });
  return { configSnapshotId, fingerprint: resolved.fingerprint };
}

export async function openCopyDashboard(copy: Awaited<ReturnType<typeof openCurrentWorld>>, at: Clock, _credentials: { email: string; password: string }) {
  for (const name of ["package.json", "package-lock.json"]) copyFileSync(name, join(copy.workspace, name));
  const runtime = composeProfileRuntime({ admission: copy.machine, clock: at, hostFacts: { primaryDisplay: null } });
  cleanups.push(() => runtime.logout.close());
  const active = runtime.storage.session.openInstallationPerson({ at: at.now().toISOString() });
  assert.ok(active.state === "active");
  const lock = copy.admission.lifetime;
  assert.ok(lock instanceof RuntimeLifetimeLock);
  const realFetch = globalThis.fetch, outbound: string[] = [];
  vi.stubGlobal("fetch", ((url, options) => {
    const host = new URL(url instanceof Request ? url.url : url).hostname;
    if (host !== "127.0.0.1") { outbound.push(host); throw new Error("unexpected-external-request"); }
    return realFetch(url, options);
  }) satisfies typeof fetch);
  const spawn = vi.fn(() => { throw new Error("unexpected-worker-start"); });
  const dashboard = await composeDashboardRuntime({ lifetimeLock: lock, admission: copy.machine, profile: { runtime, token: active.token },
    repoRoot: copy.workspace, clock: at, isolation: rebuildRuntimeIsolation, backendPortOverride: 0, frontendPortOverride: 0, env: {},
    preflightRunnerFactory: healthyRuntimePreflightRunners, workerProcess: { spawn } });
  cleanups.push(() => dashboard.stop());
  const baseUrl = `http://127.0.0.1:${String(dashboard.port)}`;
  return { client: createDashboardClient({ baseUrl }), baseUrl, outbound, spawn,
    debugRecords: () => {
      const reader = openDashboardLogReader(copy.stateRoot, copy.admission.profileBinding, 2000);
      try { return reader.page({ after: 0, limit: 1000 }); } finally { reader.close(); }
    } };
}

export async function assertImportCloseFailure() {
  const world = await openCurrentWorld();
  const { manifest } = await takeBackup(world);
  const backupPath = join(world.backupDirectory, manifest.backupFileName);
  const predecessor = new DatabaseSync(backupPath);
  try {
    restoreSchema36QueryIndexes(predecessor);
    predecessor.exec("DROP INDEX checkpoints_replay_idx");
  } finally { predecessor.close(); }
  const before = readFileSync(backupPath);
  const closeError = new Error("private-import-copy-close-refused");
  const actualClose: unknown = Reflect.get(DatabaseSync.prototype, "close");
  assert.ok(typeof actualClose === "function");
  let retained: { database: DatabaseSync; directory: string } | undefined;
  const close = vi.spyOn(DatabaseSync.prototype, "close").mockImplementation(function (this: DatabaseSync) {
    const path = this.location();
    if (path !== null && basename(dirname(path)).startsWith(`${readonlyAuthorityCopyPrefix}${process.pid}-import-`)) {
      retained = { database: this, directory: dirname(path) };
      throw closeError;
    }
    Reflect.apply(actualClose, this, []);
  });
  try {
    assert.throws(() => withReadonlyAuthoritySnapshot(backupPath, source =>
      withUpgradedBackupCopy(world.admission, source, 36, world.admission.profileBinding, clock.now().toISOString(),
        () => assert.fail("the migration must finish before reading"))), (error: unknown) => {
      assert.ok(error instanceof AuthoritySourceClosureUnprovedError);
      assert.ok(error.cause instanceof Error);
      assert.match(error.cause.message, /no such index: checkpoints_replay_idx/u);
      assert.deepEqual(error.errors, [error.cause, closeError]);
      return true;
    });
    assert.ok(retained);
    assert.equal(existsSync(retained.directory), true);
    assert.deepEqual(readFileSync(backupPath), before);
  } finally {
    close.mockRestore();
    if (retained !== undefined) {
      retained.database.close();
      rmSync(retained.directory, { recursive: true, force: true });
    }
  }
}
