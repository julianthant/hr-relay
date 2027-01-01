import { createNativeBrowserProbe } from "../../../../src/backend/runtime/browser/native-browser.js";
import { AuthorityBackupManifestSchema } from "../../../../src/backend/storage/sqlite/recovery-contracts.js";
import { inspectAuthorityBackupReadOnly } from "../../../../src/backend/storage/sqlite/backup-inspection.js";
import { backupLogPaths } from "../../../../src/backend/storage/sqlite/backup-service.js";
import { ChatGptCredentialRecordSchema, type ChatGptCredentialRecord } from "../../../../src/backend/storage/configuration/chatgpt-credential-repository.js";
import { RuntimeLifetimeLock, type OfflineMaintenanceOperation } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { BrowserRootsSchema } from "../../../../src/backend/storage/browser-root-contract.js";
import { acquireStoppedProfileControlUpgrade } from "../../../../src/backend/storage/admission/installation.js";
import { retainAuthoritySourceClosure } from "../../../../src/backend/storage/source-closure.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION } from "../../../../src/backend/storage/sqlite/migrations.js";
import { FakeKeyringEntry } from "../../../support/helpers/credential-keychain-fake.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { writeStoppedProfileControlPredecessor } from "../../../support/fixtures/storage/stopped-profile-control-predecessor.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import nativeFs, { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { tmpdir } from "node:os";
import { z } from "zod";
import { RuntimeAdmission } from "../../../../src/backend/storage/admission/admission.js";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { releaseStoppedMachineControlUpgrade, upgradeStoppedMachineControl } from "../../../../src/backend/storage/maintenance/upgrade.js";
import { composeStoppedControlCredentialInventory } from "../../../../src/backend/app/composition/profile-credential-inventory.js";
import { systemClock } from "../../../../src/rules/time/clock.js";
import { assertClosedWorkspace, createHistoricalIncompleteProfileFixture } from "../../../support/fixtures/storage/historical-incomplete-profile-fixture.js";
import { storageTree } from "../../../support/helpers/integration/storage-recovery-fixture.js";

export const hostFacts = { primaryDisplay: null };

export async function priorFormatFixture(version: 1 | 2 | 3 | 4 = 1, keyFormat: "metadata" | "inline" = "metadata", chatgpt?: ChatGptCredentialRecord) {
  const f = await createHistoricalIncompleteProfileFixture({ keyFormat });
  if (chatgpt !== undefined) writeFileSync(join(f.profileRoot, "credentials", "chatgpt-account.json"), JSON.stringify(ChatGptCredentialRecordSchema.parse(chatgpt)), { mode: 0o600 });
  writeStoppedProfileControlPredecessor(f, version);
  const key = z.looseObject({ keyId: z.uuid(), installationId: z.uuid(), profileId: z.uuid() }).parse(JSON.parse(readFileSync(f.keyPath, "utf8")));
  const originalKey = keyFormat === "inline" ? z.looseObject({ key: z.string() }).parse(JSON.parse(readFileSync(f.keyPath, "utf8"))).key
    : new FakeKeyringEntry("Relay", `${key.installationId}:${key.profileId}`).getPassword(); assert.ok(originalKey);
  const witness = (path: string) => {
    const stat = nativeFs.lstatSync(path, { throwIfNoEntry: false });
    return stat === undefined ? { state: "absent" as const } : { state: "present" as const, device: stat.dev, inode: stat.ino,
      digest: createHash("sha256").update(readFileSync(path)).digest("hex") };
  };
  const maintenance = RuntimeAdmission.issue.acquireStoppedMachineControlMaintenance(f.workspace, f.lifetime);
  const restore = maintenance.machine.maintenanceOperation(), control = maintenance.machine.beginStoppedMachineControlUpgrade(restore);
  let sourceInspection: ReturnType<typeof inspectAuthorityBackupReadOnly> | undefined;
  let primary: { error: unknown } | undefined;
  try { sourceInspection = inspectAuthorityBackupReadOnly(RuntimeAdmission.issue.forStoppedControlInventory(control.profileInventory(f.profileId)), f.databasePath); }
  catch (error) { primary = { error }; }
  releaseStoppedMachineControlUpgrade(control, restore, false, { primary, admission: maintenance });
  maintenance.release();
  assert.ok(sourceInspection);
  assert.equal(sourceInspection.schemaVersion, CURRENT_AUTHORITY_SCHEMA_VERSION);
  const settingsPath = join(f.profileRoot, "config", "settings.json");
  return { ...f, sourceInspection, originalTokens: chatgpt?.session === null || chatgpt?.session === undefined ? [] : [chatgpt.session.accessToken, chatgpt.session.refreshToken, chatgpt.session.idToken].filter((value): value is string => value !== null), originalKeyId: key.keyId, originalKey,
    settingsPath, settingsBefore: existsSync(settingsPath) ? readFileSync(settingsPath) : undefined,
    priorHead: witness(f.keyPath),
    priorFiles: { protected: witness(f.protectedPath), duo: witness(join(f.machineRoot, "duo-credentials", `${f.profileId}.json`)),
      chatgpt: witness(join(f.profileRoot, "credentials", "chatgpt-account.json")) },
    beforeTuple: Object.entries({ registry: f.registryPath, control: f.controlPath, marker: f.markerPath }).map(([role, path]) => ({ role, bytes: readFileSync(path) })) };
}

export function sourceBytes(f: Awaited<ReturnType<typeof priorFormatFixture>>) {
  return [f.verifierPath, f.databasePath].map(path => ({ path, bytes: readFileSync(path) }));
}

const retainedStoppedControlSetupOwners = new Set<object>();
export async function stoppedControlFixture() {
  const held: { fixture?: Awaited<ReturnType<typeof priorFormatFixture>>; restore?: OfflineMaintenanceOperation;
    upgrade?: ReturnType<typeof acquireStoppedProfileControlUpgrade>; primary?: unknown } = {};
  retainedStoppedControlSetupOwners.add(held);
  try {
    const fixture = await priorFormatFixture(1);
    held.fixture = fixture;
    const restore = fixture.lifetime.beginOfflineMaintenance(fixture.workspace);
    held.restore = restore;
    const upgrade = acquireStoppedProfileControlUpgrade(fixture.workspace, restore, fixture.lifetime);
    held.upgrade = upgrade;
    retainedStoppedControlSetupOwners.delete(held);
    return { ...fixture, stateRoot: fixture.profileRoot, path: fixture.databasePath, upgrade, restore,
      async close(afterRelease?: () => Promise<void>) {
        restore.assertHeld();
        upgrade.release();
        assert.throws(() => restore.assertHeld(), /offline-maintenance-unissued/u);
        restore.release();
        try { await afterRelease?.(); }
        finally { await fixture.close(); }
      } };
  } catch (error) { held.primary = error; throw retainAuthoritySourceClosure([error], { admission: held }); }
}

let canonicalSeed: ReturnType<typeof createCanonicalSeed> | undefined;
export let closeCanonicalSeed: (() => Promise<void>) | undefined;

async function createCanonicalSeed() {
  const seed = await priorFormatFixture(4);
  closeCanonicalSeed = () => seed.close();
  const maintenance = RuntimeAdmission.issue.acquireStoppedMachineControlMaintenance(seed.workspace, seed.lifetime);
  const result = await upgradeStoppedMachineControl(maintenance, { plan: false, hostFacts }, { clock: systemClock,
    composeInventory: composeStoppedControlCredentialInventory, createProbe: createNativeBrowserProbe })
    .finally(() => maintenance.release());
  assert.equal(result.state, "upgraded");
  await seed.lifetime.close();
  assertClosedWorkspace(seed.workspace);
  const browser = BrowserRootsSchema.parse(JSON.parse(readFileSync(join(seed.machineRoot, "browser-roots.json"), "utf8")));
  assert.deepEqual(browser.roots, []); assert.equal(browser.nextGeneration, 1);
  const key = new FakeKeyringEntry("Relay", seed.nativeKeyAccount);
  assert.equal(key.getPassword(), seed.originalKey);
  key.deletePassword();
  return { seed, operationId: z.uuid().parse(result.receiptId), seedBefore: storageTree(seed.workspace), key };
}
export async function offlineCanonicalPredecessor() {
  const { seed, operationId, seedBefore, key } = await (canonicalSeed ??= createCanonicalSeed());
  const workspace = nativeFs.realpathSync(nativeFs.mkdtempSync(join(tmpdir(), "offline-canonical-predecessor-")));
  const previousUmask = process.umask(0o077);
  try { nativeFs.cpSync(seed.workspace, workspace, { recursive: true }); }
  finally { process.umask(previousUmask); }
  const target = (path: string) => join(workspace, relative(seed.workspace, path));
  const stateRoot = target(seed.stateRoot), machineRoot = target(seed.machineRoot);
  const controlRoot = join(workspace, ".tracker", "control"), backupRoot = join(controlRoot, "profile-control-upgrades");
  const json = (path: string) => z.record(z.string(), z.unknown()).parse(JSON.parse(readFileSync(path, "utf8")));
  const write = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
  const artifactRoot = join(workspace, rebuildRuntimeIsolation.artifactRoot);
  write(join(controlRoot, "installation.json"), { ...json(join(controlRoot, "installation.json")), workspace });
  for (const root of [stateRoot, artifactRoot]) write(join(root, ".runtime-owner.json"), { ...json(join(root, ".runtime-owner.json")), workspace });
  const registry = z.looseObject({ profiles: z.array(z.looseObject({})) }).parse(json(target(seed.registryPath)));
  const priorRegistry = { ...registry, schemaVersion: 3, profiles: registry.profiles.map(({ timekeeperInitials: _initials, ...row }) => row) };
  write(target(seed.registryPath), priorRegistry);
  write(target(seed.controlPath), { ...json(target(seed.controlPath)), schemaVersion: 5, completedRestores: [],
    digest: createHash("sha256").update(canonicalJsonStringify(priorRegistry)).digest("hex") });
  write(target(seed.markerPath), { schemaVersion: 6 });
  nativeFs.unlinkSync(join(machineRoot, "browser-roots.json"));
  const receiptPath = join(backupRoot, `${operationId}.receipt.json`);
  const receipt = z.looseObject({ operationId: z.uuid(), installationId: z.uuid(),
    backups: z.array(z.strictObject({ profileId: z.uuid(), directory: z.string(),
      verifiedBackup: z.strictObject({ manifest: AuthorityBackupManifestSchema, manifestSha256: z.string() }) })) }).parse(json(receiptPath));
  assert.equal(receipt.operationId, operationId); assert.equal(receipt.backups.length, 1);
  const backup = receipt.backups[0]; assert.ok(backup); assert.equal(backup.profileId, seed.profileId);
  assert.equal(backup.directory, `${operationId}.${seed.profileId}.authority`);
  const sqlDirectory = join(backupRoot, backup.directory), manifest = backup.verifiedBackup.manifest;
  assert.deepEqual(readdirSync(sqlDirectory).sort(),
    [manifest.backupFileName, `${manifest.backupFileName}.manifest.json`, ...backupLogPaths(manifest.backupFileName)].sort());
  assert.equal(createHash("sha256").update(readFileSync(join(sqlDirectory, manifest.backupFileName))).digest("hex"), manifest.sha256);
  assert.equal(createHash("sha256").update(readFileSync(join(sqlDirectory, `${manifest.backupFileName}.manifest.json`))).digest("hex"), backup.verifiedBackup.manifestSha256);
  write(receiptPath, { schemaVersion: 2, phase: "publishing", operationId, installationId: receipt.installationId, backups: receipt.backups });
  const preserved = [seed.databasePath, seed.keyPath, seed.protectedPath, join(seed.profileRoot, "credentials", "chatgpt-account.json"), join(seed.machineRoot, "duo-credentials", `${seed.profileId}.json`)]
    .map(path => ({ path: target(path), bytes: readFileSync(path) }));
  for (const row of preserved) assert.deepEqual(readFileSync(row.path), row.bytes);
  const lifetime = await RuntimeLifetimeLock.acquire(0);
  key.setPassword(seed.originalKey);
  return { workspace, lifetime, backupRoot, backup, receiptPath, preserved, seed,
    assertSeedUnchanged() { assert.deepEqual(storageTree(seed.workspace), seedBefore); },
    async close() { await lifetime.close(); key.deletePassword(); nativeFs.rmSync(workspace, { recursive: true }); } };
}
