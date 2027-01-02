import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { ProfileOperationSchema, readyPeople } from "../../../models/profiles/profile.js";
import { isRetainedBrowserRegistryStage } from "../browser-root-contract.js";
import { fixedLayoutAdmits, readFixedLayoutIntent } from "../maintenance/fixed-layout.js";
import { proveProfileRootsUnused } from "../maintenance/process-closure.js";
import { inspectReleaseStore, ShutdownBackupRequired } from "./release-store.js";
import { prepareReleaseUpgrade } from "../sqlite/backup-inspection.js";
import { withReadonlyAuthoritySnapshot } from "../sqlite/readonly-authority-snapshot.js";
import { captureRestoreWriteFenceProof } from "../sqlite/restore-write-fences.js";
import { assertLoginMembership, ProfileVerifierDocumentSchema, type StoppedRegistryV5Schema } from "../stopped-login-formats.js";
import { CONTROL, fail, readLocator, type InstallationLocator } from "./installation-locator.js";
import { assertAccountDeletionPublicationClear } from "./installation/account-deletion-intent.js";
import { assertBrowserFormats, privateDirectory, privateFile, readProfileEvidence } from "./installation/control-files.js";
import { assertNoRetainedVerifierStage, observeLoginArchive, readLoginSealKey } from "./installation/profile-login-journal.js";
import {
  matchesProfileRegistryContinuity, readProfileOperations, readProfilePublicationSource, stoppedOperations, stoppedPublicationSource,
} from "./installation/profile-registry-evidence.js";
import type { RuntimeLifetimeLock } from "./lifetime-lock.js";
import { assertNoSymlinkComponents, lstatMaybe } from "./process-root.js";
import { assertConversionStoreWitness } from "./stopped-store-witness.js";

const marker = z.strictObject({ schemaVersion: z.literal([9, 10, 11]) });
const pendingControl = new Set([
  ".login-removal.stage", ".installation-mutation.lock", "account-deletion.json", "browser-root-upgrade.json",
  "device-recertification.json", "flat-start-clean.json", "journal.json", "login-removal.json",
  "profile-control-upgrade.json", "profile-publication.json", "registry-initials-upgrade.json",
  "restore-control-upgrade.json", "security-key-only-upgrade.json",
]);
const stagedControl = /^(?:\.[0-9a-f-]{36}\.tmp|\.stopped-store\..+\.tmp)$/u;
const machineLocks = new Set([".profile-ops.lock", ".profile-registry.lock", ".browser-roots.lock"]);

type ReleaseRegistry = Readonly<{
  profiles: Parameters<typeof readyPeople>[0]; activeProfileId: string | null; revision: number; sessionGeneration: number;
}>;
type ReleaseOperation = Readonly<{ kind: string; phase?: string }>;
type ReleaseSource = ReturnType<typeof stoppedPublicationSource> | ReturnType<typeof readProfilePublicationSource>;

export function assertRetainedControlUpgradeExcludesProfile(control: string, installationId: string, profileId: string): void {
  observeLoginArchive({ control, ports: { fail, privateDirectory } }, installationId, profileId);
}

function hasUnfinishedOperation(operations: readonly ReleaseOperation[]): boolean {
  return operations.some(operation => operation.kind !== "logout" || operation.phase !== "complete");
}

export function requiresCredentialRecovery(workspace: string, lifetime: RuntimeLifetimeLock): boolean {
  lifetime.assertExclusiveWorkspaceTarget(workspace);
  const control = join(workspace, CONTROL);
  const { stateRoot } = readLocator(control, workspace);
  const version = readProfileEvidence(join(stateRoot, "machine", "profile-registry-version.json"), z.strictObject({ schemaVersion: z.int() }));
  if (version.schemaVersion < 6 || lstatMaybe(join(control, "account-deletion.json"))) return true;
  return hasUnfinishedOperation(version.schemaVersion === 10 ? stoppedOperations(stateRoot) : readProfileOperations(stateRoot, ProfileOperationSchema));
}

export function assertReleaseWorkspaceEligible(registry: ReleaseRegistry, operations: readonly ReleaseOperation[]): void {
  const { profiles, activeProfileId, revision, sessionGeneration } = registry;
  if (profiles.length > 1) throw new Error("Person Lookup workspace ownership is ambiguous.");
  if (hasUnfinishedOperation(operations)) {
    throw new Error("Person Lookup workspace has an unfinished profile operation.");
  }
  if (profiles.length === 0 && activeProfileId === null && revision === 0 && sessionGeneration === 0) return;
  const [owner] = readyPeople(profiles);
  if (owner?.credentialState !== "saved" || (activeProfileId !== null && activeProfileId !== owner.profileId)) {
    throw new Error("Person Lookup workspace owner is unavailable.");
  }
}

function assertRegistryContinuity(locator: InstallationLocator, source: ReleaseSource): void {
  const { profiles, activeProfileId } = source.document;
  const members = new Set(profiles.map(row => row.profileId));
  if (members.size !== profiles.length || activeProfileId !== null && !members.has(activeProfileId)) fail("release-profile-registry-membership-invalid");
  if (!matchesProfileRegistryContinuity(locator, source)) fail("profile-registry-continuity-mismatch");
}

function assertReleaseStore(store: Parameters<typeof assertConversionStoreWitness>[0], key: Buffer, paths: ReleasePaths): void {
  const { initialWorkspace, locator } = paths;
  const witness = assertConversionStoreWitness(store, key, initialWorkspace !== undefined);
  if (initialWorkspace !== undefined && witness !== null) fail("release-unexpected-store-enrollment");
  const root = join(store.stateRoot, "profiles", store.binding.profileId);
  const directory = join(root, "backups", "authority");
  if (initialWorkspace !== undefined) {
    assertNoSymlinkComponents(directory);
    privateDirectory(root);
    for (const folder of [join(root, "backups"), directory]) {
      if (lstatMaybe(folder)) privateDirectory(folder);
    }
  }
  const rehearse = initialWorkspace === undefined ? undefined
    : prepareReleaseUpgrade([initialWorkspace, locator.stateRoot, locator.artifactRoot, root], store.binding);
  withReadonlyAuthoritySnapshot(join(root, "state.db"), database => {
    const inspection = inspectReleaseStore(database, store.binding, initialWorkspace === undefined ? undefined : directory);
    using fences = captureRestoreWriteFenceProof(readSource => readSource(database));
    if (rehearse) return rehearse(database);
    if (witness === null) fail("release-stopped-store-witness-missing");
    if (inspection.schemaVersion !== witness.schemaVersion || inspection.authorityGeneration !== witness.generation
      || fences.digest !== witness.fences) fail("release-authority-witness-mismatch");
  });
}

type ReleasePaths = Readonly<{ control: string; machine: string; locator: InstallationLocator; initialWorkspace?: string }>;

function assertReleaseStores(paths: ReleasePaths, document: ReleaseRegistry, keyPath: string): void {
  if (document.profiles.length === 0) fail("release-person-lookup-workspace-required");
  const key = readLoginSealKey(keyPath, fail);
  const { control, locator: { stateRoot, installationId } } = paths;
  for (const { profileId } of document.profiles) {
    assertReleaseStore({ control, stateRoot, binding: { installationId, profileId } }, key, paths);
  }
}

function assertCurrentRelease(paths: ReleasePaths, document: ReleaseRegistry): void {
  const { machine, locator } = paths;
  if (lstatMaybe(join(machine, "profile-pepper")) || lstatMaybe(join(machine, "profile-verifiers.json"))) fail("profile-login-upgrade-obsolete-files");
  const seal = join(machine, "authority-seal-key");
  privateFile(seal);
  if (lstatMaybe(seal)?.size !== 32) fail("profile-authority-seal-key-invalid");
  assertReleaseWorkspaceEligible(document, readProfileOperations(locator.stateRoot, ProfileOperationSchema));
  assertReleaseStores(paths, document, seal);
}

function assertPredecessorRelease(paths: ReleasePaths, document: z.infer<typeof StoppedRegistryV5Schema>): void {
  const { control, machine, locator } = paths;
  const verifiers = join(machine, "profile-verifiers.json");
  if (lstatMaybe(join(machine, "authority-seal-key"))) fail("profile-login-upgrade-key-ambiguous");
  privateFile(verifiers);
  assertLoginMembership(document, readProfileEvidence(verifiers, ProfileVerifierDocumentSchema));
  const operations = stoppedOperations(locator.stateRoot);
  if (paths.initialWorkspace !== undefined && operations.every(row => row.kind === "logout") && hasUnfinishedOperation(operations)) {
    fail("release-sign-out-unfinished");
  }
  assertReleaseWorkspaceEligible(document, operations);
  observeLoginArchive({ control, ports: { fail, privateDirectory } }, locator.installationId);
  assertReleaseStores(paths, document, join(machine, "profile-pepper"));
}

function assertStoppedRegistry(workspace: string, control: string, locator: InstallationLocator): void {
  const machine = join(locator.stateRoot, "machine");
  assertNoRetainedVerifierStage({ machine, ports: { fail, privateDirectory } });
  if (readdirSync(machine).some(name => machineLocks.has(name) || stagedControl.test(name) || isRetainedBrowserRegistryStage(name))) {
    fail("release-profile-control-interrupted");
  }
  const { schemaVersion } = readProfileEvidence(join(machine, "profile-registry-version.json"), marker);
  const browsers = assertBrowserFormats({ control, machine, resolvedLocator: locator }, false, undefined);
  if (schemaVersion === 9) {
    if (browsers.roots.some(row => row.native !== undefined || !["closed", "open"].includes(row.launch.state))) fail("release-browser-closure-uncertain");
    if (browsers.roots.some(row => row.launch.state === "open")) fail("release-browser-custody-unproved");
    const operations = join(machine, "operations");
    const document = stoppedPublicationSource(control, locator, schemaVersion);
    if (lstatMaybe(operations) && readdirSync(operations).some(name => !name.endsWith(".json"))) fail("release-profile-control-interrupted");
    return assertPredecessorRelease({ control, machine, locator, initialWorkspace: workspace }, document);
  }
  if (schemaVersion === 11) {
    const source = readProfilePublicationSource(control, locator);
    assertRegistryContinuity(locator, source);
    return assertCurrentRelease({ control, machine, locator }, source.document);
  }
  const source = stoppedPublicationSource(control, locator);
  assertRegistryContinuity(locator, source);
  assertPredecessorRelease({ control, machine, locator }, source.document);
}

function releaseRecovery(cause: unknown): string {
  const stopped = "Keep production stopped for recovery.";
  const quit = "Press Control+Q, choose Pause all and quit, then run the release command again.";
  if (cause instanceof ShutdownBackupRequired) {
    return "No verified shutdown backup matches the stopped workspace. Open the installed version and resolve any unfinished work. "
      + quit + " A workspace held at startup gets no shutdown backup. If this check fails again after a clean quit, give support the refusal codes. "
      + "Keep production stopped for recovery in that case.";
  }
  if (!(cause instanceof Error)) return stopped;
  if (cause.message === "runtime-control: release-browser-custody-unproved") return "Open the installed version and close the browser session. " + quit;
  if (cause.message === "runtime-control: release-sign-out-unfinished") return "Open the installed version and finish signing out. " + quit;
  if (cause.message.startsWith("workbook-no-versions-historical-reference-unresolvable: ")) {
    return "Open the installed version and resolve the run that needs the missing workbook version. " + quit;
  }
  return stopped;
}

export function assertStoppedReleaseControl(workspace: string, lifetime: RuntimeLifetimeLock): void {
  try {
    lifetime.assertAdmissionOperation(undefined, workspace);
    if (resolve(workspace) !== workspace) fail("installation workspace must be canonical");
    const control = join(workspace, CONTROL);
    assertNoSymlinkComponents(control);
    const layout = readFixedLayoutIntent(workspace);
    if (!fixedLayoutAdmits(layout?.phase ?? "absent", false)) fail("fixed-layout-startup-recovery-required");
    const exists = lstatMaybe(control);
    if (exists) privateDirectory(control);
    const entries = exists ? readdirSync(control) : [];
    if (!entries.includes("installation.json")) fail("release-installation-control-missing");
    lifetime.assertExclusiveWorkspaceTarget(workspace);
    assertAccountDeletionPublicationClear(join(control, "account-deletion.json"));
    if (entries.some(name => pendingControl.has(name) || stagedControl.test(name))) fail("release-profile-control-interrupted");
    if (entries.some(name => /^stopped-store-.+\.lock$/u.test(name))) fail("release-stopped-store-witness-interrupted");
    const locator = readLocator(control, workspace);
    assertStoppedRegistry(workspace, control, locator);
    proveProfileRootsUnused([locator.stateRoot, locator.artifactRoot]);
  } catch (cause) {
    lifetime.retainSourceClosure(cause);
    throw Object.assign(new Error(releaseRecovery(cause), { cause }),
      { name: "ProductionStoragePreflightError" });
  }
}
