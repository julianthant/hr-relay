import { publishLayoutBindings } from "../../layout-stage.js";
import { lstatSync, readdirSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { AuthorityDatabase } from "../../sqlite/authority-database.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { file as backupFile, hash as backupHash } from "../../maintenance/existing-data-backup-files.js";
import {
  assertMovingWitnesses, assertFixedLayoutConfiguring, assertFixedLayoutEntries, assertFixedLayoutMove, fixedLayoutBindingEntries, fixedLayoutEntries,
  fixedLayoutDataRoot, fixedLayoutSourceFence, fixedLayoutUnfinished, FixedLayoutIntentSchema, publishFixedLayoutIntent, readFixedLayoutIntent,
  type FixedLayoutIntent,
} from "../../maintenance/fixed-layout.js";
import { assertMaintenanceCustodyAvailable } from "../../maintenance/custody-availability.js";
import { proveProfileRootsUnused } from "../../maintenance/process-closure.js";
import type { StoppedBackupClosure } from "../../maintenance/profile-inventory.js";
import { createPrivateDirectory, fsyncPath, writePrivateStage } from "../../private-path.js";
import { hasUnprovedSourceClosure, retainAuthoritySourceClosure } from "../../source-closure.js";
import { verifyStoppedBackupManifestAtPath } from "../../sqlite/backup-service.js";
import { requireRuntimeAdmission } from "../admission-identity.js";
import type { RuntimeAdmission } from "../admission.js";
import { offlineMaintenanceWorkspace, RuntimeLifetimeLock, type OfflineMaintenanceOperation } from "../lifetime-lock.js";
import { assertNoOldBuildRuntimeArtifacts, lstatMaybe } from "../process-root.js";
import { issuePublication } from "../layout-transfer.js";
import { fail, readStrict } from "./control-files.js";
import type { FixedLayoutLease } from "./installation-types.js";
import { assertIssuedInstallationLease, hasLocalAdmission } from "./lease-custody.js";
import { InstallationSchema, LocatorSchema, type InstallationLocator } from "./locator-records.js";
import { CONTROL, MarkerSchema, markerPath } from "./root-ownership.js";

export type FixedLayoutPublication = Readonly<{ operationId: string }>;

type MovingIds = (stateRoot: string, control: string, installationId: string, plans: FixedLayoutIntent["profiles"]) => readonly string[];

type FixedLayoutOwner = Readonly<{ lease: FixedLayoutLease; readLocator(): InstallationLocator }>;

export function fixedLayoutBindings({ lease, readLocator }: FixedLayoutOwner, targetWorkspace: string): FixedLayoutIntent["bindings"] {
  assertIssuedInstallationLease(lease); lease.assertHeld();
  const context = lease.readInstallationContext(), control = join(context.workspace, CONTROL);
  return [
    ...(["state", "artifact"] as const).map(role => ({ role, content: `${JSON.stringify({
      ...readStrict(markerPath(role === "state" ? readLocator().stateRoot : readLocator().artifactRoot), MarkerSchema), workspace: targetWorkspace,
    })}\n` })),
    { role: "installation", content: `${JSON.stringify({ ...readStrict(join(control, "installation.json"), InstallationSchema), workspace: targetWorkspace })}\n` },
    { role: "locator", content: `${JSON.stringify(LocatorSchema.parse({ schemaVersion: 3, installationId: readLocator().installationId, generation: 0 }))}\n` },
  ];
}

function treePath(intent: FixedLayoutIntent, tree: string) {
  const target = join(intent.targetWorkspace, ".tracker", tree);
  return lstatMaybe(target) ? target : join(intent.sourceWorkspace, ".tracker", tree);
}

function expectedLocator(intent: FixedLayoutIntent, before: string, bytes: Buffer) {
  const stateRoot = fixedLayoutDataRoot(intent.sourceWorkspace);
  const roots = { stateRoot, artifactRoot: join(stateRoot, "artifacts") };
  const locator = LocatorSchema.parse({ schemaVersion: 3, installationId: intent.installationId, generation: 0 });
  const generations = { stateRootGeneration: 0, artifactRootGeneration: 0 };
  const sources = [locator, { ...locator, schemaVersion: 1, ...roots },
    { ...locator, schemaVersion: 2, ...roots, ...generations }, { ...locator, schemaVersion: 2, ...generations, ...roots }];
  const images = sources.flatMap(value => [JSON.stringify(value), JSON.stringify(value) + "\n"]);
  if (!images.some(image => backupHash(Buffer.from(image)) === before)) fail("fixed-layout-locator-unproved");
  const expected = JSON.stringify(locator);
  if (backupHash(bytes) !== before && !bytes.equals(Buffer.from(expected + "\n"))) fail("fixed-layout-locator-foreign");
  return expected;
}

function assertOwnerBindings(intent: FixedLayoutIntent) {
  const { installationId, sourceWorkspace, targetWorkspace } = intent;
  for (const binding of fixedLayoutBindingEntries(intent)) {
    const path = join(treePath(intent, binding.tree), binding.path);
    const { bytes } = backupFile(path);
    const published = backupHash(bytes) === binding.after;
    const workspace = published ? targetWorkspace : sourceWorkspace;
    let expected: string;
    if (binding.role === "locator") {
      expected = expectedLocator(intent, binding.before, bytes);
    } else {
      const record = binding.role === "installation" ? readStrict(path, InstallationSchema) : readStrict(path, MarkerSchema);
      if (record.workspace !== workspace || record.installationId !== installationId
        || "role" in record && (record.role !== binding.role || record.generation !== 0)) fail("fixed-layout-owner-foreign");
      expected = JSON.stringify({ ...record, workspace: targetWorkspace });
      const original = JSON.stringify({ ...record, workspace: sourceWorkspace }) + "\n";
      if (backupHash(Buffer.from(original)) !== binding.before) fail("fixed-layout-owner-unproved");
    }
    if (binding.content !== expected + "\n") fail("fixed-layout-binding-unbound");
  }
}

function retainJournal(intent: FixedLayoutIntent, includeBindings = false) {
  const root = join(intent.targetWorkspace, ".tracker");
  const observe = () => {
    const names = readdirSync(root).filter(name => name === "fixed-layout.json" || name.startsWith(".fixed-layout-"));
    if (includeBindings && intent.phase === "moving") {
      for (const dir of ["data", "data/artifacts", "control"]) {
        const stage = join(dir, `.fixed-layout-${intent.operationId}.stage`);
        if (lstatMaybe(join(root, stage))) names.push(stage);
      }
    }
    if (includeBindings) {
      for (const binding of fixedLayoutBindingEntries(intent)) {
        const dir = treePath(intent, binding.tree);
        if (dir === join(root, binding.tree)) names.push(join(binding.tree, binding.path));
      }
    }
    return names.sort().map(name => {
      const { identity, bytes } = backupFile(join(root, name));
      return { name, device: String(identity.device), inode: String(identity.inode), digest: backupHash(bytes) };
    });
  };
  const initial = canonicalJsonStringify(observe());
  return () => {
    if (canonicalJsonStringify(observe()) !== initial) fail("fixed-layout-journal-changed");
  };
}

function issueFixedLayoutPublication(movingProfileIds: MovingIds, lifetime: RuntimeLifetimeLock, intent: FixedLayoutIntent): FixedLayoutPublication {
  const journal = readFixedLayoutIntent(intent.targetWorkspace);
  if (journal === undefined || canonicalJsonStringify(journal) !== canonicalJsonStringify(intent)) throw new Error("fixed-layout-journal-changed");
  const checkJournal = retainJournal(journal, true);
  return issuePublication(intent.operationId, lifetime, consume => {
    checkJournal();
    return publishLayout(movingProfileIds, journal, lifetime, consume);
  });
}

type ProfileSource = Readonly<{ admission: RuntimeAdmission; closure: StoppedBackupClosure }>;
type PreparePublication = FixedLayoutOwner & Readonly<{
  movingProfileIds: MovingIds;
  machine: RuntimeAdmission;
  operation: OfflineMaintenanceOperation;
  input: FixedLayoutIntent;
  sources: readonly ProfileSource[];
}>;

export async function prepareFixedLayoutPublication({ movingProfileIds, lease, readLocator, machine, operation, input, sources }: PreparePublication): Promise<FixedLayoutPublication> {
  const { assertStoppedBackupClosure } = await import("../../maintenance/profile-inventory.js");
  assertIssuedInstallationLease(lease); lease.assertHeld(); lease.assertOfflineMaintenance(operation);
  requireRuntimeAdmission(machine).checks.assertExclusive();
  assertMaintenanceCustodyAvailable("layout-migration");
  if (!(lease.lifetime instanceof RuntimeLifetimeLock)) fail("fixed-layout-root-required");
  const intent = FixedLayoutIntentSchema.parse(input), context = lease.readInstallationContext(), profiles = machine.machine.readStartupProfileIds();
  if (intent.phase !== "moving" || intent.sourceWorkspace !== context.workspace || intent.operationId !== operation.operationId
    || intent.installationId !== readLocator().installationId || sources.length !== profiles.length
    || intent.profiles.length !== profiles.length
    || canonicalJsonStringify(intent.bindings) !== canonicalJsonStringify(fixedLayoutBindings({ lease, readLocator }, intent.targetWorkspace))) fail("fixed-layout-source-unbound");
  assertLayoutMembers(movingProfileIds, intent, true);
  for (const profileId of profiles) {
    assertLayoutProfileBackup({ profileId, machine, operation, sources, intent, assertStoppedBackupClosure });
  }
  proveProfileRootsUnused([readLocator().stateRoot]);
  assertFixedLayoutEntries(intent.data, fixedLayoutEntries(readLocator().stateRoot));
  assertFixedLayoutEntries(intent.control, fixedLayoutEntries(join(context.workspace, CONTROL)));
  assertOwnerBindings(intent);
  assertMovingWitnesses(intent, readLocator().stateRoot, join(context.workspace, CONTROL), AuthorityDatabase.stopped.inspectMovingLayout.bind(undefined, operation));
  lease.assertOfflineMaintenance(operation);
  publishFixedLayoutIntent(operation, intent);
  checkMovingLayout(movingProfileIds, operation, intent);
  return issueFixedLayoutPublication(movingProfileIds, lease.lifetime, intent);
}

function assertLayoutProfileBackup({ profileId, machine, operation, sources, intent, assertStoppedBackupClosure }:
  Pick<PreparePublication, "machine" | "operation" | "sources"> & Readonly<{
    profileId: string;
    intent: FixedLayoutIntent;
    assertStoppedBackupClosure: typeof import("../../maintenance/profile-inventory.js").assertStoppedBackupClosure;
  }>): void {
  const source = sources.filter(source => source.admission.profileBinding.profileId === profileId), plan = intent.profiles.find(plan => plan.profileId === profileId);
  if (source.length !== 1 || source[0] === undefined || plan === undefined) fail("fixed-layout-profile-membership-mismatch");
  source[0].admission.upgrade.assertReadyStoppedProfileLayoutOwner(machine);
  assertStoppedBackupClosure(source[0].closure, source[0].admission, operation);
  const manifestPath = join(source[0].admission.stateRoot, "backups", "authority", `${plan.backupFileName}.manifest.json`);
  const backup = verifyStoppedBackupManifestAtPath(source[0].admission, manifestPath);
  if (backup.manifest.installationId !== intent.installationId || backup.manifest.profileId !== profileId
    || backup.manifest.sha256 !== plan.backupSha256 || backupHash(backupFile(manifestPath, "managed data").bytes) !== plan.backupManifestSha256
    || backup.manifest.authorityGeneration !== plan.preAuthorityGeneration
    || backup.manifest.authorityContentFingerprint !== plan.preAuthorityContentFingerprint) fail("fixed-layout-backup-changed");
}

export function recoverFixedLayoutPublication(movingProfileIds: MovingIds, targetWorkspace: string, lifetime: RuntimeLifetimeLock): FixedLayoutPublication {
  const intent = readFixedLayoutIntent(targetWorkspace);
  if (intent === undefined || !fixedLayoutUnfinished(intent.phase)) fail("fixed-layout-recovery-missing");
  lifetime.assertExclusiveWorkspaceTarget(intent.sourceWorkspace);
  assertMaintenanceCustodyAvailable("layout-migration");
  const operation = lifetime.beginOfflineMaintenance(intent.sourceWorkspace);
  let retain = false;
  try {
    assertNoOldBuildRuntimeArtifacts(intent.sourceWorkspace);
    if (intent.phase === "moving") checkMovingLayout(movingProfileIds, operation, intent);
    else {
      assertLayoutMembers(movingProfileIds, intent);
      assertFixedLayoutConfiguring(intent, "preflight");
    }
    proveProfileRootsUnused([fixedLayoutDataRoot(intent.sourceWorkspace), fixedLayoutDataRoot(targetWorkspace)]);
    return issueFixedLayoutPublication(movingProfileIds, lifetime, intent);
  } catch (error) {
    retain = hasUnprovedSourceClosure(error);
    if (retain) {
      const failure = retainAuthoritySourceClosure([error], { restore: operation });
      lifetime.retainSourceClosure(failure); throw failure;
    }
    throw error;
  } finally { if (!retain) operation.release(); }
}

function assertNoSourceOperation(control: string) {
  for (const name of ["journal.json", "account-deletion.json", "profile-publication.json", "flat-start-clean.json", "profile-control-upgrade.json", ".installation-mutation.lock"]) {
    if (lstatMaybe(join(control, name))) fail("fixed-layout-source-operation-pending");
  }
}

export function assertLayoutMembers(movingProfileIds: MovingIds, intent: FixedLayoutIntent, fresh = false) {
  const control = fresh ? join(intent.sourceWorkspace, CONTROL) : treePath(intent, "control");
  const data = fresh ? fixedLayoutDataRoot(intent.sourceWorkspace) : treePath(intent, "data");
  if (!fresh) assertOwnerBindings(intent);
  assertNoSourceOperation(control);
  const ids = movingProfileIds(data, control, intent.installationId, intent.profiles);
  if (ids.length !== intent.profiles.length || intent.profiles.some(plan => !ids.includes(plan.profileId))) fail("fixed-layout-profile-membership-mismatch");
  return ids;
}

function checkMovingLayout(movingProfileIds: MovingIds, operation: OfflineMaintenanceOperation, intent: FixedLayoutIntent, completed = false) {
  assertLayoutMembers(movingProfileIds, intent);
  assertFixedLayoutMove(intent, completed, AuthorityDatabase.stopped.inspectMovingLayout.bind(undefined, operation));
}

function moveFixedLayoutFiles(movingProfileIds: MovingIds, operation: OfflineMaintenanceOperation, intent: FixedLayoutIntent): FixedLayoutIntent {
  if (offlineMaintenanceWorkspace(operation) !== intent.sourceWorkspace || intent.phase !== "moving"
    || canonicalJsonStringify(readFixedLayoutIntent(intent.targetWorkspace)) !== canonicalJsonStringify(intent)) throw new Error("fixed-layout-move-unbound");
  const checkPrefix = retainJournal(intent, true);
  checkMovingLayout(movingProfileIds, operation, intent);
  proveProfileRootsUnused([fixedLayoutDataRoot(intent.sourceWorkspace), fixedLayoutDataRoot(intent.targetWorkspace)]);
  checkPrefix();
  publishFixedLayoutIntent(operation, intent);
  const checkJournal = retainJournal(intent);
  const checkStage = retainJournal(intent, true);
  const resumed = lstatMaybe(join(intent.targetWorkspace, ".tracker", "control")) !== undefined;
  const source = join(intent.sourceWorkspace, ".tracker"), target = join(intent.targetWorkspace, ".tracker");
  const held = () => {
    operation.assertHeld();
    checkMovingLayout(movingProfileIds, operation, intent);
    proveProfileRootsUnused([join(source, "data"), join(target, "data")]);
    checkJournal();
    operation.assertHeld();
  };
  held();
  if (lstatSync(join(target, "data"), { throwIfNoEntry: false }) === undefined) {
    renameSync(join(source, "data"), join(target, "data")); fsyncPath(source); fsyncPath(target);
  }
  held();
  if (lstatSync(join(source, "data"), { throwIfNoEntry: false }) === undefined) {
    createPrivateDirectory(join(source, "data"), { mode: 0o700 }); fsyncPath(source);
  }
  held();
  const fence = join(source, "data", ".runtime-source-fence.json");
  if (lstatSync(fence, { throwIfNoEntry: false }) === undefined) {
    if (readdirSync(join(source, "data")).length !== 0) throw new Error("fixed-layout-source-fence-unknown");
    writePrivateStage(fence, Buffer.from(fixedLayoutSourceFence(intent))); fsyncPath(dirname(fence));
  }
  held();
  if (lstatSync(join(target, "control"), { throwIfNoEntry: false }) === undefined) {
    renameSync(join(source, "control"), join(target, "control")); fsyncPath(source); fsyncPath(target);
  }
  held();
  publishLayoutBindings(fixedLayoutBindingEntries(intent), { target, held, operationId: intent.operationId,
    checkStage: resumed ? checkStage : retainJournal(intent, true) });
  operation.assertHeld();
  checkMovingLayout(movingProfileIds, operation, intent, true);
  checkJournal();
  return publishFixedLayoutIntent(operation, { ...intent, phase: "configuring" });
}

function publishLayout(movingProfileIds: MovingIds, intent: FixedLayoutIntent, lifetime: RuntimeLifetimeLock, consume: () => void): string {
  lifetime.assertExclusiveWorkspaceTarget(intent.sourceWorkspace);
  assertMaintenanceCustodyAvailable("layout-migration");
  if (hasLocalAdmission(join(intent.sourceWorkspace, CONTROL)) || hasLocalAdmission(join(intent.targetWorkspace, CONTROL))
    || canonicalJsonStringify(readFixedLayoutIntent(intent.targetWorkspace)) !== canonicalJsonStringify(intent)) fail("fixed-layout-publication-changed");
  const operation = lifetime.beginOfflineMaintenance(intent.sourceWorkspace);
  let retain = false;
  try {
    assertNoOldBuildRuntimeArtifacts(intent.sourceWorkspace);
    if (intent.phase === "moving") moveFixedLayoutFiles(movingProfileIds, operation, intent);
    else if (intent.phase !== "configuring") fail("fixed-layout-publication-phase-invalid");
    const current = readFixedLayoutIntent(intent.targetWorkspace);
    if (current === undefined || current.phase !== "configuring") fail("fixed-layout-publication-missing");
    assertLayoutMembers(movingProfileIds, current);
    assertFixedLayoutConfiguring(current, "preflight");
    if (intent.phase === "configuring") publishFixedLayoutIntent(operation, current);
    proveProfileRootsUnused([fixedLayoutDataRoot(intent.sourceWorkspace), fixedLayoutDataRoot(intent.targetWorkspace)]);
    consume();
  } catch (error) {
    retain = hasUnprovedSourceClosure(error);
    if (retain) {
      const failure = retainAuthoritySourceClosure([error], { restore: operation });
      lifetime.retainSourceClosure(failure); throw failure;
    }
    throw error;
  } finally { if (!retain) operation.release(); }
  return intent.targetWorkspace;
}
