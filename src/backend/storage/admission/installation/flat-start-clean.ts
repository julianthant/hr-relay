import { randomBytes } from "node:crypto";
import { renameSync, rmdirSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ProfileRegistryDocument } from "../../../../models/profiles/profile.js";
import { systemClock } from "../../../../rules/time/clock.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { readPrivateFile } from "../../configuration/credential-safe-file.js";
import { SourceRecordSchema, file as backupFile, hash as backupHash, retainedStorageBackup } from "../../maintenance/existing-data-backup-files.js";
import { FlatStartCleanIntentSchema, assertFlatStartCleanCredentials, flatStartCleanAfter, assertFlatStartCleanFiles, flatStartCleanPlan, readFlatStartCleanSource, type FlatStartCleanIntent } from "../../maintenance/flat-start-clean.js";
import type { StoppedBackupClosure } from "../../maintenance/profile-inventory.js";
import { fsyncPath, writePrivateStage } from "../../private-path.js";
import type { RuntimeAdmission } from "../admission.js";
import type { OfflineMaintenanceOperation } from "../lifetime-lock.js";
import { lstatMaybe } from "../process-root.js";
import { atomicJson, fail, readStrict } from "./control-files.js";
import { flatStartCleanPepper, initializeMachineRegistry } from "./installation-adoption.js";
import type { InstallationMutation } from "./installation-types.js";
import type { InstallationLocator } from "./locator-records.js";

type FlatLease = Parameters<RuntimeAdmission["stopped"]["readIncompleteProfileRegistration"]>[0];

type FlatStartCleanPorts = Readonly<{
  control: string;
  workspace: string;
  resolvedLocator: InstallationLocator;
  assertHeld(): void;
  locatorCurrent(): boolean;
  readRegistry(recoverPublication?: boolean): ProfileRegistryDocument;
  assertStoppedMachineMaintenance(lease: FlatLease, operation: OfflineMaintenanceOperation): void;
  convertLogin(lease: FlatLease, restore: OfflineMaintenanceOperation): void;
  mutate: InstallationMutation;
}>;

export function createFlatStartClean(ports: FlatStartCleanPorts) {
  const { control, workspace, resolvedLocator: locator, assertHeld, locatorCurrent, readRegistry } = ports;
  return {
    requiresFlatStoreMigration() {
      assertHeld();
      if (!locatorCurrent()) fail("existing-data-owner-source-changed");
      if (lstatMaybe(join(control, "flat-start-clean.json"))) return true;
      const machine = lstatMaybe(join(locator.stateRoot, "machine")), continuity = lstatMaybe(join(control, "profile-registry.json"));
      if (machine !== undefined || continuity !== undefined) {
        readRegistry();
        if (lstatMaybe(join(locator.stateRoot, "state.db"))) fail("existing-data-source-ambiguous");
        return false;
      }
      if (lstatMaybe(join(locator.stateRoot, "profiles"))) fail("existing-data-source-ambiguous");
      if (readPrivateFile(join(locator.stateRoot, "state.db"), { label: "authority database", maxBytes: 512 * 1024 * 1024 }) === undefined) fail("existing-data-source-required");
      return true;
    },
    flatStoreMigrationPending() { assertHeld(); return lstatMaybe(join(control, "flat-start-clean.json")) !== undefined; },
    readFlatStartCleanIntent() {
      assertHeld();
      const path = join(control, "flat-start-clean.json");
      if (!lstatMaybe(path)) return undefined;
      const intent = readStrict(path, FlatStartCleanIntentSchema);
      readFlatStartCleanSource(workspace, locator.installationId, intent);
      flatStartCleanPepper(control, locator, intent);
      return intent;
    },
    prepareFlatStartClean(this: FlatLease, restore: OfflineMaintenanceOperation, backup: RuntimeAdmission, closure: StoppedBackupClosure) {
      return runFlatStartClean(ports, this, { restore, backup, closure }, "prepare");
    },
    startCleanFlatStore(this: FlatLease, restore: OfflineMaintenanceOperation, backup: RuntimeAdmission, closure: StoppedBackupClosure) {
      return runFlatStartClean(ports, this, { restore, backup, closure }, "execute");
    },
  };
}

function publishFlatStartCleanIntent({ control, workspace, resolvedLocator: locator }: FlatStartCleanPorts,
  timing: FlatStartCleanIntent["timing"], assertClosed: () => void): void {
  const reference = retainedStorageBackup(workspace, locator.installationId);
  if (reference === undefined) fail("flat-start-clean-backup-required");
  const bytes = backupFile(join(dirname(reference.backupPath), "source.json")).bytes;
  const source = SourceRecordSchema.parse(JSON.parse(bytes.toString("utf8")));
  const pepper = randomBytes(32);
  const intent = FlatStartCleanIntentSchema.parse({ schemaVersion: 2, kind: "flat-start-clean", installationId: locator.installationId,
    operationId: source.operationId, sourceDigest: backupHash(bytes), backup: reference, credentialLayout: "flat-plaintext",
    pepperDigest: backupHash(pepper), timing, phase: "erasing", cursor: 0, pending: false });
  readFlatStartCleanSource(workspace, locator.installationId, intent);
  assertFlatStartCleanFiles(source, intent);
  assertFlatStartCleanCredentials(source);
  const stage = join(control, `.flat-start-clean-${intent.operationId}.pepper`);
  if (lstatMaybe(stage)) fail("flat-start-clean-pepper-stage-exists");
  assertClosed();
  atomicJson(join(control, "flat-start-clean.json"), intent);
  writePrivateStage(stage, pepper);
  fsyncPath(control);
}

type FlatStartCleanProof = Readonly<{ restore: OfflineMaintenanceOperation; backup: RuntimeAdmission; closure: StoppedBackupClosure }>;

function assertFlatOwner({ assertStoppedMachineMaintenance, resolvedLocator: locator }: FlatStartCleanPorts,
  owner: FlatLease, { restore, backup }: FlatStartCleanProof): void {
  assertStoppedMachineMaintenance(owner, restore);
  if (!backup.checks.isFlatBackup() || backup.stateRoot !== locator.stateRoot || backup.artifactRoot !== locator.artifactRoot) fail("flat-start-clean-source-refused");
}

async function runFlatStartClean(ports: FlatStartCleanPorts, owner: FlatLease, proof: FlatStartCleanProof,
  phase: "prepare" | "execute"): Promise<void> {
  const { assertStoppedBackupClosure, flatBackupBrowserCensus } = await import("../../maintenance/profile-inventory.js");
  const { control, workspace, resolvedLocator: locator, assertStoppedMachineMaintenance, mutate, readRegistry, convertLogin } = ports;
  const { restore, backup, closure } = proof;
  const assertClosed = () => {
    assertFlatOwner(ports, owner, proof);
    assertStoppedBackupClosure(closure, backup, restore);
  };
  return mutate(() => {
    if (phase === "prepare") {
      assertFlatOwner(ports, owner, proof);
      if (!owner.requiresFlatStoreMigration() || owner.flatStoreMigrationPending()) fail("flat-start-clean-source-required");
      const { timing } = flatBackupBrowserCensus(backup.stateRoot, restore, systemClock);
      assertClosed();
      return publishFlatStartCleanIntent(ports, timing, assertClosed);
    }
    assertClosed();
    const intentPath = join(control, "flat-start-clean.json");
    const pending = owner.readFlatStartCleanIntent();
    if (pending === undefined) fail("flat-start-clean-backup-required");
    let intent: FlatStartCleanIntent = pending;
    const source = readFlatStartCleanSource(workspace, locator.installationId, intent), plan = flatStartCleanPlan(source);
    const current = () => {
      assertStoppedMachineMaintenance(owner, restore);
      const observed = owner.readFlatStartCleanIntent();
      if (observed === undefined || canonicalJsonStringify(observed) !== canonicalJsonStringify(intent)) fail("flat-start-clean-intent-changed");
      assertFlatStartCleanFiles(source, intent); assertClosed();
    };
    current();
    while (intent.cursor < plan.length) {
      if (!intent.pending) { intent = flatStartCleanAfter(intent, { type: "begin-member" }, plan.length); atomicJson(intentPath, intent); }
      current();
      const member = plan[intent.cursor];
      if (member === undefined) fail("flat-start-clean-cursor-invalid");
      const path = join(locator.stateRoot, ...member.path.split("/").slice(1));
      removeFlatMember(path, member.kind);
      intent = flatStartCleanAfter(intent, { type: "member-deleted" }, plan.length); atomicJson(intentPath, intent);
      current();
    }
    const published = flatStartCleanAfter(intent, { type: "all-deleted" }, plan.length);
    if (published !== intent) { intent = published; atomicJson(intentPath, intent); }
    current();
    const publishedRegistry = initializeMachineRegistry(control, locator, intent);
    current();
    const document = publishedRegistry.schemaVersion === 5 ? publishedRegistry : readRegistry(false);
    completeFlatStartClean(control, intent, plan.length, document);
    if (document.schemaVersion === 5) convertLogin(owner, restore);
  });
}

function completeFlatStartClean(control: string, intent: FlatStartCleanIntent, count: number, document: ReturnType<typeof initializeMachineRegistry>): void {
  const intentPath = join(control, "flat-start-clean.json");
  const registryDigest = backupHash(Buffer.from(canonicalJsonStringify(document)));
  const receipt = flatStartCleanAfter(intent, { type: "published", registryDigest }, count);
  atomicJson(intentPath, receipt);
  const completed = join(control, "flat-start-clean-complete.json");
  if (lstatMaybe(completed)) fail("flat-start-clean-completion-exists");
  renameSync(intentPath, completed);
  fsyncPath(control);
}

function removeFlatMember(path: string, kind: ReturnType<typeof flatStartCleanPlan>[number]["kind"]): void {
  if (lstatMaybe(path)) {
    if (kind === "directory") rmdirSync(path); else unlinkSync(path);
  }
  fsyncPath(dirname(path));
}

export function preflightFlatStartClean(control: string, workspace: string, locator: InstallationLocator): boolean {
  const completed = join(control, "flat-start-clean-complete.json");
  if (lstatMaybe(completed)) {
    const intent = readStrict(completed, FlatStartCleanIntentSchema);
    if (lstatMaybe(join(control, "flat-start-clean.json")) || intent.phase !== "complete" || intent.installationId !== locator.installationId) fail("flat-start-clean-completion-invalid");
    flatStartCleanPepper(control, locator, intent);
  }
  const clean = join(control, "flat-start-clean.json");
  if (lstatMaybe(clean)) {
    const intent = readStrict(clean, FlatStartCleanIntentSchema);
    const source = readFlatStartCleanSource(workspace, locator.installationId, intent);
    assertFlatStartCleanFiles(source, intent);
    flatStartCleanPepper(control, locator, intent);
    return true;
  }
  return false;
}
