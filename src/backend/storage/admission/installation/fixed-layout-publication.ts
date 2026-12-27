import { publishLayoutStage } from "../../layout-stage.js";
import { lstatSync, readdirSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { rebuildRuntimeIsolation } from "../../../app/config/runtime-isolation.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { file as backupFile, hash as backupHash } from "../../maintenance/existing-data-backup-files.js";
import {
  assertFixedLayoutConfiguring, assertFixedLayoutEntries, assertFixedLayoutMove, fixedLayoutBindingEntries, fixedLayoutEntries,
  fixedLayoutSourceFence, fixedLayoutUnfinished, FixedLayoutIntentSchema, publishFixedLayoutIntent, readFixedLayoutIntent,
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

type MovingIds = (stateRoot: string, control: string, installationId: string) => readonly string[];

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
  for (const name of ["journal.json", "profile-publication.json", "flat-start-clean.json", "profile-control-upgrade.json"]) if (lstatMaybe(join(context.workspace, CONTROL, name))) fail("fixed-layout-source-operation-pending");
  for (const profileId of profiles) {
    assertLayoutProfileBackup({ profileId, machine, operation, sources, intent, assertStoppedBackupClosure });
  }
  proveProfileRootsUnused([readLocator().stateRoot]);
  assertFixedLayoutEntries(intent.data, fixedLayoutEntries(readLocator().stateRoot));
  assertFixedLayoutEntries(intent.control, fixedLayoutEntries(join(context.workspace, CONTROL)));
  lease.assertOfflineMaintenance(operation); publishFixedLayoutIntent(operation, intent);
  checkMovingLayout(movingProfileIds, intent);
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
    if (intent.phase === "moving") checkMovingLayout(movingProfileIds, intent); else assertFixedLayoutConfiguring(intent);
    proveProfileRootsUnused([join(intent.sourceWorkspace, rebuildRuntimeIsolation.stateRoot), join(targetWorkspace, rebuildRuntimeIsolation.stateRoot)]);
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

function checkMovingLayout(movingProfileIds: MovingIds, intent: FixedLayoutIntent, completed = false) {
  assertFixedLayoutMove(intent, completed);
  const location = (tree: string) => {
    const target = join(intent.targetWorkspace, ".tracker", tree);
    return lstatMaybe(target) ? target : join(intent.sourceWorkspace, ".tracker", tree);
  };
  const ids = movingProfileIds(location("data"), location("control"), intent.installationId);
  if (ids.length !== intent.profiles.length || intent.profiles.some(plan => !ids.includes(plan.profileId))) fail("fixed-layout-profile-membership-mismatch");
}

function moveFixedLayoutFiles(movingProfileIds: MovingIds, operation: OfflineMaintenanceOperation, intent: FixedLayoutIntent): FixedLayoutIntent {
  if (offlineMaintenanceWorkspace(operation) !== intent.sourceWorkspace || intent.phase !== "moving"
    || canonicalJsonStringify(readFixedLayoutIntent(intent.targetWorkspace)) !== canonicalJsonStringify(intent)) throw new Error("fixed-layout-move-unbound");
  const checkPrefix = retainJournal(intent, true);
  checkMovingLayout(movingProfileIds, intent);
  checkPrefix();
  publishFixedLayoutIntent(operation, intent);
  const checkJournal = retainJournal(intent);
  const checkStage = retainJournal(intent, true);
  const source = join(intent.sourceWorkspace, ".tracker"), target = join(intent.targetWorkspace, ".tracker");
  const held = () => {
    operation.assertHeld();
    checkMovingLayout(movingProfileIds, intent);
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
  publishBindings(intent, target, held, checkStage);
  operation.assertHeld();
  checkMovingLayout(movingProfileIds, intent, true);
  checkJournal();
  return publishFixedLayoutIntent(operation, { ...intent, phase: "configuring" });
}

function publishBindings(intent: FixedLayoutIntent, target: string, held: () => void, checkStage: () => void) {
  let first = true;
  for (const binding of fixedLayoutBindingEntries(intent)) {
    held();
    const path = join(target, binding.tree, binding.path);
    if (backupHash(backupFile(path, "managed data").bytes) === binding.after) continue;
    const stage = join(dirname(path), `.fixed-layout-${intent.operationId}.stage`);
    if (first) checkStage();
    publishLayoutStage(stage, path, Buffer.from(binding.content), { resume: first, before: held });
    first = false;
    fsyncPath(dirname(path));
  }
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
    assertFixedLayoutConfiguring(current);
    proveProfileRootsUnused([join(intent.sourceWorkspace, rebuildRuntimeIsolation.stateRoot), join(intent.targetWorkspace, rebuildRuntimeIsolation.stateRoot)]);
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
