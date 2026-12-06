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
import { createPrivateDirectory, fsyncPath, replacePrivateFile, writePrivateStage } from "../../private-path.js";
import { hasUnprovedSourceClosure, retainAuthoritySourceClosure } from "../../source-closure.js";
import { verifyStoppedBackupManifestAtPath } from "../../sqlite/backup-service.js";
import { requireRuntimeAdmission } from "../admission-identity.js";
import type { RuntimeAdmission } from "../admission.js";
import { offlineMaintenanceWorkspace, RuntimeLifetimeLock, type OfflineMaintenanceOperation } from "../lifetime-lock.js";
import { assertNoOldBuildRuntimeArtifacts, lstatMaybe } from "../process-root.js";
import { fail, readStrict } from "./control-files.js";
import type { FixedLayoutLease } from "./installation-types.js";
import { assertIssuedInstallationLease, hasLocalAdmission } from "./lease-custody.js";
import { InstallationSchema, LocatorSchema, type InstallationLocator } from "./locator-records.js";
import { CONTROL, MarkerSchema, markerPath } from "./root-ownership.js";

export type FixedLayoutPublication = Readonly<{ operationId: string }>;
const fixedLayoutPublications = new WeakMap<FixedLayoutPublication, { lifetime: RuntimeLifetimeLock; intent: FixedLayoutIntent; consumed: boolean }>();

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

function issueFixedLayoutPublication(lifetime: RuntimeLifetimeLock, intent: FixedLayoutIntent): FixedLayoutPublication {
  const proof = Object.freeze({ operationId: intent.operationId });
  fixedLayoutPublications.set(proof, { lifetime, intent: readFixedLayoutIntent(intent.targetWorkspace) ?? (() => { throw new Error("fixed-layout-journal-missing"); })(), consumed: false });
  return proof;
}

type ProfileSource = Readonly<{ admission: RuntimeAdmission; closure: StoppedBackupClosure }>;
type PreparePublication = FixedLayoutOwner & Readonly<{
  machine: RuntimeAdmission;
  operation: OfflineMaintenanceOperation;
  input: FixedLayoutIntent;
  sources: readonly ProfileSource[];
}>;

export async function prepareFixedLayoutPublication({ lease, readLocator, machine, operation, input, sources }: PreparePublication): Promise<FixedLayoutPublication> {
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
  assertFixedLayoutMove(intent);
  return issueFixedLayoutPublication(lease.lifetime, intent);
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

export function recoverFixedLayoutPublication(targetWorkspace: string, lifetime: RuntimeLifetimeLock): FixedLayoutPublication {
  const intent = readFixedLayoutIntent(targetWorkspace);
  if (intent === undefined || !fixedLayoutUnfinished(intent.phase)) fail("fixed-layout-recovery-missing");
  lifetime.assertExclusiveWorkspaceTarget(intent.sourceWorkspace);
  assertMaintenanceCustodyAvailable("layout-migration");
  const operation = lifetime.beginOfflineMaintenance(intent.sourceWorkspace);
  let retain = false;
  try {
    assertNoOldBuildRuntimeArtifacts(intent.sourceWorkspace);
    if (intent.phase === "moving") assertFixedLayoutMove(intent); else assertFixedLayoutConfiguring(intent);
    proveProfileRootsUnused([join(intent.sourceWorkspace, rebuildRuntimeIsolation.stateRoot), join(targetWorkspace, rebuildRuntimeIsolation.stateRoot)]);
    return issueFixedLayoutPublication(lifetime, intent);
  } catch (error) {
    retain = hasUnprovedSourceClosure(error);
    if (retain) {
      const failure = retainAuthoritySourceClosure([error], { restore: operation });
      lifetime.retainSourceClosure(failure); throw failure;
    }
    throw error;
  } finally { if (!retain) operation.release(); }
}

function moveFixedLayoutFiles(operation: OfflineMaintenanceOperation, intent: FixedLayoutIntent): FixedLayoutIntent {
  if (offlineMaintenanceWorkspace(operation) !== intent.sourceWorkspace || intent.phase !== "moving"
    || canonicalJsonStringify(readFixedLayoutIntent(intent.targetWorkspace)) !== canonicalJsonStringify(intent)) throw new Error("fixed-layout-move-unbound");
  publishFixedLayoutIntent(operation, intent);
  const source = join(intent.sourceWorkspace, ".tracker"), target = join(intent.targetWorkspace, ".tracker");
  const held = () => { operation.assertHeld(); assertFixedLayoutMove(intent); proveProfileRootsUnused([join(source, "data"), join(target, "data")]); operation.assertHeld(); };
  held();
  if (lstatSync(join(target, "data"), { throwIfNoEntry: false }) === undefined) {
    renameSync(join(source, "data"), join(target, "data")); fsyncPath(source); fsyncPath(target);
  }
  held();
  if (lstatSync(join(source, "data"), { throwIfNoEntry: false }) === undefined) {
    createPrivateDirectory(join(source, "data"), { mode: 0o700 }); fsyncPath(source);
  }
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
  for (const binding of fixedLayoutBindingEntries(intent)) {
    held(); const path = join(target, binding.tree, binding.path);
    if (backupHash(backupFile(path, "managed data").bytes) === binding.after) continue;
    const stage = join(dirname(path), `.fixed-layout-${intent.operationId}.stage`);
    if (lstatSync(stage, { throwIfNoEntry: false }) === undefined) writePrivateStage(stage, Buffer.from(binding.content));
    else if (backupHash(backupFile(stage, "managed data").bytes) !== binding.after) throw new Error("fixed-layout-binding-stage-changed");
    replacePrivateFile(stage, path); fsyncPath(dirname(path));
  }
  operation.assertHeld(); assertFixedLayoutMove(intent, true);
  return publishFixedLayoutIntent(operation, { ...intent, phase: "configuring" });
}

export function consumeFixedLayoutPublication(proof: FixedLayoutPublication, lifetime: RuntimeLifetimeLock): string {
  const source = fixedLayoutPublications.get(proof);
  if (source === undefined || source.lifetime !== lifetime || source.consumed) fail("fixed-layout-publication-unissued");
  const intent = source.intent;
  lifetime.assertExclusiveWorkspaceTarget(intent.sourceWorkspace);
  assertMaintenanceCustodyAvailable("layout-migration");
  if (hasLocalAdmission(join(intent.sourceWorkspace, CONTROL)) || hasLocalAdmission(join(intent.targetWorkspace, CONTROL))
    || canonicalJsonStringify(readFixedLayoutIntent(intent.targetWorkspace)) !== canonicalJsonStringify(intent)) fail("fixed-layout-publication-changed");
  const operation = lifetime.beginOfflineMaintenance(intent.sourceWorkspace);
  let retain = false;
  try {
    assertNoOldBuildRuntimeArtifacts(intent.sourceWorkspace);
    if (intent.phase === "moving") moveFixedLayoutFiles(operation, intent);
    else if (intent.phase !== "configuring") fail("fixed-layout-publication-phase-invalid");
    const current = readFixedLayoutIntent(intent.targetWorkspace);
    if (current === undefined || current.phase !== "configuring") fail("fixed-layout-publication-missing");
    assertFixedLayoutConfiguring(current);
    proveProfileRootsUnused([join(intent.sourceWorkspace, rebuildRuntimeIsolation.stateRoot), join(intent.targetWorkspace, rebuildRuntimeIsolation.stateRoot)]);
    source.consumed = true;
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
