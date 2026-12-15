import { testProcessImport } from "../../compiled-process.js";
import { fileURLToPath } from 'node:url';
import { credentialKeychainTestEnvironment } from "../credential-keychain-fake.js";
import { spawnAttempt, stopAttempt, waitForAttemptProcessExit, pretendAliveIdentity, deadPid, type HeldRoot } from "./storage-restore-child.js";
import { DatabaseSync } from "node:sqlite";
import { createProfileRegistry } from "../../../../src/backend/profiles/registry.js";
import { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { AuthoritySourceClosureUnprovedError, retainAuthoritySourceClosure } from '../../../../src/backend/storage/source-closure.js';
import { spawn, spawnSync } from 'node:child_process';
import { acquireEntrypointAdmission } from '../../../../src/backend/storage/admission/bootstrap-admission.js';
import { registerBoundProfile, unregisterBoundProfile, createBoundProfileFixture, boundProfileCredentials } from "../admission-fixture.js";
import { fenceWriteFixture } from "../write-fence-fixture.js";
import { ATOMIC_WRITE_COMMIT as HISTORICAL_COMMIT, CONFIG_SNAPSHOT, NOW, WRITE_ATTEMPT, WRITE_INTENT_ATTEMPTING } from "../../fixtures/phase1c-contract-fixtures.js";
import { COMMAND_FIXTURES } from "../../fixtures/phase1c-command-fixtures.js";
import { ConfigSnapshotRecordSchema } from "../../../../src/models/config/snapshot.js";
import { initialSettingsFileRecord } from "../../../../src/models/config/settings.js";
import { resolveConfigWithProvenance } from "../../../../src/backend/app/config/resolve.js";
import { seedAtomicWriteOwner } from "../timeline-write-fixture.js";
import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from 'node:path';
import { composeStorageCommand as composeNativeStorageCommand } from "../../../../src/backend/transports/cli/storage-command.js";
import { initializeRegisteredPersonStores, restoreNewestPersonBackup } from "../../../../src/backend/app/composition/startup-person-stores.js";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { type RuntimeAdmission } from "../../../../src/backend/storage/admission/admission.js";
import type { CredentialStore } from "../../../../src/models/config/credential-store.js";
import { AuthorityDatabase } from "../synthetic-database-admission.js";
import { manualClock, type Clock } from "../../../../src/rules/time/clock.js";
import { AuthorityBackupService } from "../../../../src/backend/storage/sqlite/backup-service.js";
export interface DrillPaths {
  readonly repoRoot: string;
  readonly lifetime: RuntimeLifetimeLock;
  readonly admission: RuntimeAdmission;
  readonly stateRoot: string;
  readonly authorityPath: string;
  readonly backupDirectory: string;
  readonly processLockRoot: string;
  readonly credentials: CredentialStore;
  renewAfterRestore(): void;
  readonly recoverAtStartup?: (clock: Clock) => Promise<void>;
}
function launchAttempt(port: number, mode: string, backup: string[], scratch: string) {
  const sourceRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
  return spawn(process.execPath, ['--import', testProcessImport(), fileURLToPath(new URL('../../../support/processes/storage-restore-attempt-worker.ts', import.meta.url)), String(port), mode, ...backup], {
    cwd: sourceRoot, env: credentialKeychainTestEnvironment({ ...process.env, TMPDIR: scratch }), detached: true,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
}
function restoreState() {
  const CLOCK = manualClock(new Date(NOW));
  const roots: string[] = [];
  const admissions = new Map<string, Pick<Awaited<ReturnType<typeof createBoundProfileFixture>>, 'admission' | 'close' | 'lifetime'>>();
  const attemptChildren = new Map<ReturnType<typeof spawn>, Promise<readonly PromiseSettledResult<unknown>[]>>();
  const retainedAttemptScratch = new Set<string>();
  const attemptDatabases = new Map<string, { database: AuthorityDatabase; closeDatabase: () => void }>();
  let childrenSpawned = 0;
  const attemptClosureFailures = new Set<AuthoritySourceClosureUnprovedError>();
  return { launchAttempt, CLOCK, roots, admissions, attemptChildren, retainedAttemptScratch, attemptDatabases, attemptClosureFailures,
    get childrenSpawned() { return childrenSpawned; },
    register(child: ReturnType<typeof spawn>, ending: Promise<readonly PromiseSettledResult<unknown>[]>) {
      attemptChildren.set(child, ending);
      childrenSpawned++;
    },
  };
}
type RestoreState = ReturnType<typeof restoreState>;
type Attempt = Awaited<ReturnType<typeof spawnAttempt>>;
type Receipt = Awaited<ReturnType<typeof stopAttempt>>;
function restorePaths(state: RestoreState, receipt: Receipt, scratch: string,
  owner: { machine: RuntimeAdmission; lifetimeLock: RuntimeLifetimeLock; admission: RuntimeAdmission }) {
  const { machine, lifetimeLock, admission } = owner;
  const { admissions, roots, retainedAttemptScratch } = state;
  let heldMachine = machine;
  const heldLifetime = lifetimeLock;
  let heldAdmission = admission;
  const fixture = { lifetime: heldLifetime, get admission() { return heldAdmission; }, async close() {
    unregisterBoundProfile(heldAdmission); heldAdmission.release(); heldMachine.release(); await heldLifetime.close();
    rmSync(scratch, { recursive: true, force: true }); retainedAttemptScratch.delete(scratch);
  } };
  admissions.set(receipt.workspace, fixture);
  roots.push(receipt.workspace);
  writeFileSync(join(receipt.workspace, "package.json"), JSON.stringify({ name: "drill", version: "0.1.0" }));
  const paths: DrillPaths = { repoRoot: receipt.workspace, lifetime: heldLifetime, get admission() { return heldAdmission; },
    get credentials() { return boundProfileCredentials(heldAdmission); }, stateRoot: receipt.stateRoot,
    authorityPath: receipt.authorityPath, backupDirectory: join(receipt.stateRoot, "backups", "authority"),
    processLockRoot: receipt.processLockRoot, renewAfterRestore() {
      unregisterBoundProfile(heldAdmission); heldAdmission.release();
      createProfileRegistry(heldMachine).advanceSession(receipt.profileId);
      heldAdmission = heldMachine.profiles.admitProfile(receipt.profileId);
      registerBoundProfile(heldAdmission, heldMachine);
    }, recoverAtStartup: async (clock) => {
      unregisterBoundProfile(heldAdmission); heldAdmission.release(); heldMachine.release();
      await initializeRegisteredPersonStores(receipt.workspace, heldLifetime, { primaryDisplay: null }, clock);
      heldMachine = acquireEntrypointAdmission(receipt.workspace, "exclusive", heldLifetime);
      createProfileRegistry(heldMachine).advanceSession(receipt.profileId);
      heldAdmission = heldMachine.profiles.admitProfile(receipt.profileId);
      registerBoundProfile(heldAdmission, heldMachine);
    } };
  return paths;
}

function databaseOwner() {
  let database: AuthorityDatabase | undefined;
  let closure: { state: "closed" } | { state: "failed"; error: unknown } | undefined = undefined;
  const closeDatabase = () => {
    if (closure?.state === "closed") return;
    if (closure?.state === "failed") throw closure.error;
    if (database === undefined) return;
    try { database.close(); closure = { state: "closed" }; }
    catch (error) { closure = { state: "failed", error }; throw error; }
  };
  return { get database() { return database; }, closeDatabase, attach: (db: AuthorityDatabase) => { database = db; } };
}

function attemptOwner(state: RestoreState, attempt: Attempt) {
  const { attemptClosureFailures, admissions, attemptDatabases } = state;
  const { scratch, child, stdout, stderr } = attempt;
  const owner = databaseOwner();
  const { closeDatabase } = owner;
  let lifetimeLock: RuntimeLifetimeLock | undefined;
  let machine: RuntimeAdmission | undefined;
  let admission: RuntimeAdmission | undefined;
  let registered = false;
  let workspace: string | undefined;
  async function fail(error: unknown): Promise<never> {
    const { database } = owner;
      writeFileSync(join(scratch, 'child.stdout'), Buffer.concat(stdout), { mode: 0o600 });
      writeFileSync(join(scratch, 'child.stderr'), Buffer.concat(stderr), { mode: 0o600 });
      if (error instanceof AuthoritySourceClosureUnprovedError) {
        const retained = retainAuthoritySourceClosure([error], { database, admission, directory: { machine, child, scratch, lifetimeLock } });
        attemptClosureFailures.add(retained); throw retained;
      }
      try { closeDatabase(); }
      catch (closeError) {
        const retained = retainAuthoritySourceClosure([error, closeError], { database, admission, directory: { machine, child, scratch, lifetimeLock } });
        attemptClosureFailures.add(retained); throw retained;
      }
      try {
        if (registered && admission !== undefined) unregisterBoundProfile(admission);
        admission?.release(); machine?.release(); await lifetimeLock?.close();
      } catch (cleanupError) {
        const retained = retainAuthoritySourceClosure([error, cleanupError], { database, admission,
          directory: { machine, child, scratch, lifetimeLock } });
        attemptClosureFailures.add(retained); throw retained;
      }
      if (workspace !== undefined) { admissions.delete(workspace); attemptDatabases.delete(workspace); }
      throw error;
  }
  return { fail, closeDatabase,
    async acquire(receipt: Receipt) {
      workspace = receipt.workspace;
      lifetimeLock = await RuntimeLifetimeLock.acquire(attempt.port);
      machine = acquireEntrypointAdmission(receipt.workspace, 'exclusive', lifetimeLock);
      admission = machine.profiles.admitProfile(receipt.profileId);
      assert.equal(admission.stateRoot, receipt.stateRoot);
      assert.equal(admission.profileBinding.installationId, receipt.installationId);
      registerBoundProfile(admission, machine); registered = true;
      return restorePaths(state, receipt, scratch, { machine, lifetimeLock, admission });
    },
    attach: owner.attach,
  };
}

function attemptDrill(state: RestoreState, open: (paths: DrillPaths) => AuthorityDatabase) {
  const { attemptChildren, attemptDatabases } = state;
  return async function attemptingDrillPaths(heldRoot?: HeldRoot, accounting?: Readonly<{ backupAfterCommit: boolean }>, options: Readonly<{ crashedHolder?: true }> = {}): Promise<{
    paths: DrillPaths; database: AuthorityDatabase; closeDatabase: () => void; manifestPath: string; beforeManifestPath: string;
    originalChild: { pid: number; signal: "SIGKILL" };
  }> {
    const attempt = await spawnAttempt(state, heldRoot, accounting, options);
    const { child } = attempt;
    const owner = attemptOwner(state, attempt);
    const { closeDatabase } = owner;
    try {
      const receipt = await stopAttempt(attempt, heldRoot);
      const descriptors = spawnSync('lsof', ['-nP', '-t', '+D', receipt.workspace], { encoding: 'utf8' });
      assert.equal(descriptors.error, undefined);
      assert.equal(descriptors.status, 1);
      assert.equal(descriptors.stdout, '');
      assert.equal(descriptors.stderr, '');
      attemptChildren.delete(child);
      const paths = await owner.acquire(receipt);
      const database = open(paths);
      owner.attach(database);
      attemptDatabases.set(receipt.workspace, { database, closeDatabase });
      assert.equal(child.signalCode, 'SIGKILL');
      const run = database.authority.runs.get(receipt.runId);
      assert.ok(run);
      assert.equal(run.claimGeneration, receipt.claimGeneration);
      assert.equal(database.authority.writeIntents.get(WRITE_INTENT_ATTEMPTING.writeIntentId)?.status, accounting === undefined ? 'attempting' : 'committed');
      return { paths, database, closeDatabase, manifestPath: receipt.manifestPath, beforeManifestPath: receipt.beforeManifestPath,
        originalChild: { pid: receipt.pid, signal: "SIGKILL" } };
    } catch (error) {
      return owner.fail(error);
    }
  };
}

function restoreCommands({ admissions, CLOCK, roots }: RestoreState) {
  async function composeStorageCommand(isolation:typeof rebuildRuntimeIsolation,args:readonly string[],clock:typeof CLOCK,repoRoot:string){const fixture=admissions.get(repoRoot);assert.ok(fixture);return composeNativeStorageCommand(isolation, args, clock, { admission: fixture.admission, credentials: boundProfileCredentials(fixture.admission) });}
  async function repairAutomatically(paths: DrillPaths, clock = CLOCK) {
    const fixture = admissions.get(paths.repoRoot); assert.ok(fixture);
    const report = await restoreNewestPersonBackup(fixture.admission, fixture.admission.machine.acquireOfflineMaintenance(), clock);
    return { exitCode: 0, output: JSON.stringify(report) };
  }

  async function drillPaths(): Promise<DrillPaths> {
    const fixture = await createBoundProfileFixture();
    const repoRoot = fixture.workspace, stateRoot = fixture.stateRoot;
    roots.push(repoRoot);
    admissions.set(repoRoot, fixture);
    writeFileSync(join(repoRoot, "package.json"), JSON.stringify({ name: "drill", version: "0.1.0" }));
    return {
      repoRoot, lifetime: fixture.lifetime,
      get admission() { return fixture.admission; },
      get credentials() { return boundProfileCredentials(fixture.admission); },
      renewAfterRestore() { fixture.renewAfterRestore(); },
      stateRoot,
      authorityPath: fixture.path,
      backupDirectory: join(stateRoot, "backups", "authority"),
      processLockRoot: join(repoRoot, rebuildRuntimeIsolation.processLockRoot),
    };
  }
  return { composeStorageCommand, repairAutomatically, drillPaths };
}

function restoreDatabase({ CLOCK }: RestoreState) {
  function open(paths: DrillPaths): AuthorityDatabase {
    return AuthorityDatabase.open(
      { path: paths.authorityPath, busyTimeoutMs: 250, migrationOwner: "restore-drill" }, { clock: CLOCK },
    );
  }

  function seedRealShapedAuthority(database: AuthorityDatabase, paths:DrillPaths): Readonly<{
    claimGeneration: number;
    runId: string;
  }> {
    database.authority.commands.insert(COMMAND_FIXTURES[0]);
    const resolved = resolveConfigWithProvenance(initialSettingsFileRecord().settings, { primaryDisplay: null }, CLOCK,
      { stateRoot: paths.stateRoot, artifactRoot: join(paths.stateRoot, "artifacts") });
    const snapshot = ConfigSnapshotRecordSchema.parse({ ...CONFIG_SNAPSHOT, config: resolved.config, fingerprint: resolved.fingerprint, provenance: resolved.provenance });
    const commit = { ...HISTORICAL_COMMIT, transaction: { ...HISTORICAL_COMMIT.transaction, configFingerprint: snapshot.fingerprint } };
    seedAtomicWriteOwner(database, commit, paths.authorityPath, { snapshot });
    const run=database.authority.runs.get(WRITE_INTENT_ATTEMPTING.runId);assert.ok(run);
    const claimGeneration=run.claimGeneration;
    const fenced = fenceWriteFixture(database, { intent: WRITE_INTENT_ATTEMPTING, attempt: WRITE_ATTEMPT });
    assert.equal(fenced.state, "fenced");
    return { claimGeneration, runId: String(WRITE_INTENT_ATTEMPTING.runId) };
  }

  async function takeBackup(database: AuthorityDatabase, paths: DrillPaths): Promise<string> {
    const service = new AuthorityBackupService(paths.admission,database.backup, { directory: paths.backupDirectory }, CLOCK);
    const report = await service.request({
      trigger: "schema-migration",
      requiredGeneration: database.getMeta().authorityGeneration,
    });
    const manifest = report.manifests.at(-1);
    assert.ok(manifest !== undefined, "the backup run produced no manifest");
    return join(paths.backupDirectory, `${manifest.backupFileName}.manifest.json`);
  }
  return { open, seedRealShapedAuthority, takeBackup };
}

function corrupt(paths: DrillPaths): void {
  const database = new DatabaseSync(paths.authorityPath);
  try { database.exec("DROP TABLE run_search"); } finally { database.close(); }
}

export function createStorageRestoreTestWorld() {
  const state = restoreState();
  const { CLOCK, roots, admissions, attemptChildren, attemptClosureFailures, attemptDatabases, retainedAttemptScratch } = state;
  const { composeStorageCommand, repairAutomatically, drillPaths } = restoreCommands(state);
  const { open, seedRealShapedAuthority, takeBackup } = restoreDatabase(state);
  const attemptingDrillPaths = attemptDrill(state, open);
  const cleanup = async () => {
    for (const [child, ending] of attemptChildren) {
      if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) process.kill(-child.pid, 'SIGKILL');
      await ending;
      if (child.pid !== undefined) await waitForAttemptProcessExit(child.pid);
    }
    attemptChildren.clear();
    if (attemptClosureFailures.size !== 0) throw new AggregateError([...attemptClosureFailures], 'storage-restore-attempt-closure-retained');
    for (const [root, fixture] of admissions) {
      const owner = attemptDatabases.get(root);
      try { owner?.closeDatabase(); }
      catch (error) {
        const retained = retainAuthoritySourceClosure([error], { database: owner?.database, directory: { fixture, owner } });
        attemptClosureFailures.add(retained); throw retained;
      }
      await fixture.close(); attemptDatabases.delete(root);
    }
    admissions.clear();
    roots.splice(0);
    assert.equal(retainedAttemptScratch.size, 0, 'storage-restore-attempt-scratch-retained');
  };
  return { CLOCK, roots, admissions, composeStorageCommand, repairAutomatically, drillPaths, attemptingDrillPaths,
    get childrenSpawned() { return state.childrenSpawned; }, open, seedRealShapedAuthority, takeBackup, corrupt, pretendAliveIdentity, deadPid, cleanup };
}
