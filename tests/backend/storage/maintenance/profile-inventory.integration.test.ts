import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { assertStoppedBackupClosure, prepareStoppedBackupClosure, probeRestoreProfileBrowsersClosed,
  probeStoppedProfileBrowsersClosed, restoreBrowserMembershipDigest, type RetainedBrowserProfile } from "../../../../src/backend/storage/maintenance/profile-inventory.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it } from "vitest";
import { upgradeRegisteredPersonStores } from "../../../../src/backend/app/composition/startup-person-stores.js";
import { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { createBrowserRoots, workerProfileDirectory } from "../../../../src/backend/storage/browser-roots.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION } from "../../../../src/backend/storage/sqlite/migrations.js";
import { readProfileDatabaseBinding } from "../../../../src/backend/storage/sqlite/profile-local-databases.js";
import { DuoReenrolOperationSchema } from "../../../../src/models/profiles/profile.js";
import { manualClock, systemClock } from "../../../../src/rules/time/clock.js";
import { restoreSchema18WorkbookReferenceFixture, removeEmptySchema18WorkbookCatalog, removeEmptySchema17OcrReview, removeSchema15RunPause,
  removeEmptyExclusiveSessionLeaseFixture } from "../../../support/fixtures/storage/historical-run-schema.js";
import { removeSchema16PersonPreferences } from "../../../support/fixtures/storage/person-preferences-predecessor.js";
import { restorePreReadingArtifactRetention } from "../../../support/fixtures/storage/pre-reading-artifact-retention.js";
import { createBoundProfileFixture, withOfflineMaintenance } from "../../../support/helpers/admission-fixture.js";
import { restoreEmptyPreMasterWorkbookFixture } from "../../../support/helpers/workbooks/pre-master-schema.js";

const hostFacts = { primaryDisplay: null };

/** Rewinds a current authority database to schema 10, so the next boot runs the stopped startup upgrade. */
function historicalTen(path: string): void {
  const database = new DatabaseSync(path);
  try {
    database.exec("BEGIN EXCLUSIVE");
    restoreSchema18WorkbookReferenceFixture(database);
    removeEmptySchema18WorkbookCatalog(database);
    removeEmptySchema17OcrReview(database);
    removeSchema16PersonPreferences(database);
    removeSchema15RunPause(database);
    removeEmptyExclusiveSessionLeaseFixture(database);
    restoreEmptyPreMasterWorkbookFixture(database);
    restorePreReadingArtifactRetention(database);
    database.exec("UPDATE database_states SET schema_version=10 WHERE id=1; PRAGMA user_version=10; COMMIT");
  }
  finally { database.close(); }
}

/** A ready person whose open Duo re-enrolment registered its setup browser root, then quit with the database at schema 10. */
async function registeredReenrolRoot(lifetime: RuntimeLifetimeLock) {
  const f = await createBoundProfileFixture({ lifetime });
  const profileId = f.admission.profileBinding.profileId;
  const operation = DuoReenrolOperationSchema.parse({ schemaVersion: 1, kind: "duo-reenrol", operationId: randomUUID(), profileId,
    createdAt: systemClock.now().toISOString(), draft: { accountId: randomUUID(), generation: 1, attempts: [] } });
  f.machine.machine.publishProfileOperation(operation);
  const launch = createBrowserRoots(f.machine).beginSignupLaunch({ profileId, profileRoot: join(f.machine.stateRoot, "browsers", "onboarding"),
    credentialFingerprint: null, owner: { kind: "signup", operationId: operation.operationId, accountId: operation.draft.accountId, providerGeneration: operation.draft.generation } });
  mkdirSync(launch.input.profileDirectory, { recursive: true, mode: 0o700 }); launch.opened();
  const operationPath = join(f.machine.stateRoot, "machine", "operations", `${operation.operationId}.json`);
  await f.closeController(); historicalTen(f.path);
  return { f, operationPath, profileDirectory: launch.input.profileDirectory };
}

it("upgrades a person at boot whose registered setup browser root belongs to their open Duo re-enrolment draft", async () => {
  const lifetime = await RuntimeLifetimeLock.acquire(0);
  const { f, operationPath, profileDirectory } = await registeredReenrolRoot(lifetime);
  try {
    const operation = readFileSync(operationPath);
    await upgradeRegisteredPersonStores(f.workspace, lifetime, hostFacts);
    // A held person keeps their schema; only an inventory that bound the root to its draft lets the upgrade run.
    assert.equal(readProfileDatabaseBinding(f.path).schemaVersion, CURRENT_AUTHORITY_SCHEMA_VERSION);
    assert.deepEqual(readFileSync(operationPath), operation);
    assert.equal(existsSync(profileDirectory), true);
  } finally { await f.close(); await lifetime.close(); }
});

it("includes both workflow host profiles in backup, restore and profile closure without registering worker slots", async () => {
  const fixture = await createBoundProfileFixture();
  const clock = manualClock(new Date("2026-12-04T12:00:00.000Z"));
  const processLockRoot = join(fixture.workspace, rebuildRuntimeIsolation.processLockRoot);
  const profileRoot = join(fixture.stateRoot, "browsers");
  const directories = ["workflow-host", "workflow-host-ucpath"].map(name => join(profileRoot, name));
  const roots = createBrowserRoots(fixture.admission);
  const observed: (readonly RetainedBrowserProfile[])[] = [];
  const browserClosure = {
    workerDirectory: workerProfileDirectory,
    async probeClosed(profiles: readonly RetainedBrowserProfile[]) { observed.push(profiles); },
  };

  try {
    const emptyMembership = restoreBrowserMembershipDigest(fixture.admission);
    const input = { profileId: fixture.admission.profileBinding.profileId, profileRoot,
      credentialFingerprint: null, owner: { kind: "workflow-host" } } as const;
    assert.throws(() => roots.beginLaunch({ ...input, profileDirectory: join(profileRoot, "foreign") }));
    const launches = directories.map(profileDirectory => {
      const launch = roots.beginLaunch({ ...input, profileDirectory });
      mkdirSync(profileDirectory, { recursive: true, mode: 0o700 });
      launch.opened();
      assert.throws(() => roots.beginLaunch({ ...input, profileDirectory }));
      return launch;
    });
    assert.notEqual(launches[0]?.generation, launches[1]?.generation);
    for (const launch of launches) { launch.closing(); launch.closed(); }

    const membership = restoreBrowserMembershipDigest(fixture.admission);
    assert.notEqual(membership, emptyMembership);
    await withOfflineMaintenance(fixture.admission, async operation => {
      const stopped = fixture.admission.stopped.forStoppedMaintenance(operation);
      try {
        await probeStoppedProfileBrowsersClosed(stopped, clock, browserClosure, processLockRoot);
        const proof = await prepareStoppedBackupClosure(browserClosure, fixture.admission, operation, clock, processLockRoot);
        assertStoppedBackupClosure(proof, fixture.admission, operation);
      } finally { stopped.release(); }
    });
    await withOfflineMaintenance(fixture.admission,
      operation => probeRestoreProfileBrowsersClosed(fixture.admission, processLockRoot, operation, clock, browserClosure));
    assert.deepEqual(observed, Array.from({ length: 3 }, () => directories.map(profileDirectory => ({ profileRoot, profileDirectory, cleanupCompleted: true }))));
    const overflow = { ...input, profileDirectory: join(profileRoot, "workflow-host-ucpath") };
    await roots.withUnused(overflow.profileDirectory, { signal: new AbortController().signal, async probe(root, path) {
      assert.equal(root, profileRoot);
      assert.equal(path, overflow.profileDirectory);
    } }, async ({ remove }) => { remove(); }, overflow);
    assert.equal(existsSync(overflow.profileDirectory), false);
    assert.equal(existsSync(join(profileRoot, "workflow-host")), true);
    assert.equal(roots.inventory().roots.length, 1);
    assert.notEqual(restoreBrowserMembershipDigest(fixture.admission), emptyMembership);
    rmdirSync(join(profileRoot, "workflow-host"));
    assert.throws(() => restoreBrowserMembershipDigest(fixture.admission));
  } finally { await fixture.close(); }
});
