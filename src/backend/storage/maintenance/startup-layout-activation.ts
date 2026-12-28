import { existsSync } from "node:fs";
import { join } from "node:path";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { fsyncPath } from "../private-path.js";
import { layoutProfileIds } from "../admission/installation.js";
import { withReadonlyAuthoritySnapshot } from "../sqlite/readonly-authority-snapshot.js";
import type { RuntimeAdmission } from "../admission/admission.js";
import { hasUnprovedSourceClosure, retainAuthoritySourceClosure } from "../source-closure.js";
import { assertMaintenanceCustodyAvailable } from "./custody-availability.js";
import { file, hash } from "./existing-data-backup-files.js";
import { issueFixedLayoutProfile, readFixedLayoutIntent } from "./fixed-layout-claims.js";
import { assertFixedLayoutConfiguring, assertFixedLayoutEntries, fixedLayoutEntries, publishFixedLayoutIntent,
  type FixedLayoutActivation, type FixedLayoutIntent } from "./fixed-layout.js";
import { assertLayoutBackupBytes } from "./fixed-layout-witness.js";
import { completedLayoutWitness, needsLayoutConversion } from "./layout-conversion.js";
import { proveProfileRootsUnused } from "./process-closure.js";
import { retainLayoutFiles, type LayoutFiles } from "./layout-files.js";

function checkActivationBackup(backup: Awaited<ReturnType<typeof import("../sqlite/backup-service.js").verifyBackupManifestAtPath>>, plan: FixedLayoutActivation) {
  if (backup.manifest.sha256 !== plan.backupSha256 || backup.manifest.authorityGeneration !== plan.preAuthorityGeneration
    || backup.manifest.authorityContentFingerprint !== plan.preAuthorityContentFingerprint) throw new Error("fixed-layout-backup-changed");
}

export async function preflightLayoutTarget(intent: FixedLayoutIntent) {
  const { AuthorityDatabase } = await import("../sqlite/authority-database.js");
  const root = join(intent.targetWorkspace, ".tracker"), data = join(root, "data"), source = join(intent.sourceWorkspace, ".tracker", "data");
  assertMaintenanceCustodyAvailable("layout-migration");
  const targetEntries = fixedLayoutEntries(root), fence = fixedLayoutEntries(source);
  const recheck = () => {
    assertFixedLayoutEntries(fence, fixedLayoutEntries(source));
    assertFixedLayoutEntries(targetEntries, fixedLayoutEntries(root));
  };
  layoutProfileIds(intent, "original");
  assertFixedLayoutConfiguring(intent, "preflight");
  proveProfileRootsUnused([source, data]);
  for (const plan of intent.profiles) {
    assertLayoutBackupBytes(data, intent.installationId, plan);
    const backup = join(data, "profiles", plan.profileId, "backups", "authority", plan.backupFileName);
    const state = withReadonlyAuthoritySnapshot(plan.authorityPath, database =>
      withReadonlyAuthoritySnapshot(backup, baseline =>
        AuthorityDatabase.stopped.inspectLayoutPrefix(database, baseline, plan, intent.installationId), 250, "reader"), 250, "reader");
    if (intent.phase === "complete" && state !== "committed") throw new Error("fixed-layout-activation-unproved");
    assertLayoutStage(intent, state);
  }
  recheck();
  return recheck;
}

export async function activateFixedLayoutProfiles(machine: RuntimeAdmission): Promise<void> {
  machine.checks.assertExclusive();
  assertMaintenanceCustodyAvailable("layout-migration");
  const context = machine.readInstallationContext(), operation = machine.machine.maintenanceOperation();
  if (context === undefined) throw new Error("fixed-layout-installation-required");
  const intent = readFixedLayoutIntent(context.workspace), profiles = machine.machine.readStartupProfileIds();
  if (intent?.phase !== "configuring" || intent.installationId !== machine.locator.installationId
    || intent.profiles.length !== profiles.length || profiles.some(profileId => !intent.profiles.some(plan => plan.profileId === profileId))) throw new Error("fixed-layout-profile-membership-mismatch");
  layoutProfileIds(intent, "original");
  const files = retainLayoutFiles(machine, intent);
  await visitProfiles(machine, intent, true, files);
  await visitProfiles(machine, intent, false, files);
  machine.machine.assertOfflineMaintenance(operation);
  assertFixedLayoutConfiguring(intent);
  files.check();
  proveProfileRootsUnused([machine.stateRoot]);
  const complete = publishFixedLayoutIntent(operation, { ...intent, phase: "complete" }, files);
  await convertLayoutProfiles(machine, complete, files);
}

function assertLayoutStage(intent: FixedLayoutIntent, state: string) {
  const stage = join(intent.targetWorkspace, ".tracker", `.fixed-layout-${intent.operationId}-complete.stage`);
  if (state === "prestate" && existsSync(stage)) throw new Error("fixed-layout-journal-stage-changed");
}

async function visitProfiles(machine: RuntimeAdmission, intent: FixedLayoutIntent, inspect: boolean, files: LayoutFiles) {
  const operation = machine.machine.maintenanceOperation();
  const { RuntimeAdmission } = await import("../admission/admission.js");
  const { AuthorityDatabase } = await import("../sqlite/authority-database.js");
  const { verifyBackupManifestAtPath } = await import("../sqlite/backup-service.js");
  for (const plan of intent.profiles) {
    machine.machine.assertOfflineMaintenance(operation);
    assertFixedLayoutConfiguring(intent);
    const admission = RuntimeAdmission.issue.forFixedLayoutProfile(machine, issueFixedLayoutProfile(machine, operation, plan, files));
    let primary: { error: unknown } | undefined;
    try {
      const manifestPath = join(admission.stateRoot, "backups", "authority", `${plan.backupFileName}.manifest.json`);
      if (hash(file(manifestPath, "managed data").bytes) !== plan.backupManifestSha256) throw new Error("fixed-layout-backup-manifest-changed");
      const backup = await verifyBackupManifestAtPath(admission, manifestPath);
      checkActivationBackup(backup, plan);
      assertFixedLayoutConfiguring(intent);
      files.check();
      if (inspect) {
        assertLayoutStage(intent, AuthorityDatabase.stopped.inspectFixedLayoutActivation(admission).state);
      } else {
        const result = AuthorityDatabase.stopped.publishFixedLayoutActivation(admission);
        if (result.state === "activated") files.closed(plan.profileId);
      }
      assertFixedLayoutConfiguring(intent);
      if (!inspect) {
        AuthorityDatabase.stopped.inspectCommittedLayout(machine, plan);
      }
      files.check();
    } catch (error) {
      if (hasUnprovedSourceClosure(error)) {
        machine.retainSourceClosure(error);
        throw retainAuthoritySourceClosure([error], { admission, restore: operation });
      }
      primary = { error };
    }
    try { admission.release(); }
    catch (error) {
      const failure = retainAuthoritySourceClosure(primary ? [primary.error, error] : [error], { admission, restore: operation });
      machine.retainSourceClosure(failure);
      throw failure;
    }
    if (primary) throw primary.error;
    proveProfileRootsUnused([join(machine.stateRoot, "profiles", plan.profileId)]);
    files.check();
  }
}

export async function convertLayoutProfiles(machine: RuntimeAdmission, intent: FixedLayoutIntent, retained?: LayoutFiles) {
  const { AuthorityDatabase } = await import("../sqlite/authority-database.js");
  const operation = machine.machine.maintenanceOperation();
  machine.checks.assertExclusive();
  machine.machine.assertOfflineMaintenance(operation);
  if (intent.phase !== "complete" || machine.locator.installationId !== intent.installationId
    || machine.readInstallationContext()?.workspace !== intent.targetWorkspace) throw new Error("fixed-layout-claim-changed");
  proveProfileRootsUnused([machine.stateRoot]);
  layoutProfileIds(intent, "original");
  const members = [...machine.machine.readStartupProfileIds()];
  const files = retained ?? retainLayoutFiles(machine, intent, members);
  files.check();
  if (!retained) {
    if (canonicalJsonStringify(readFixedLayoutIntent(intent.targetWorkspace)) !== canonicalJsonStringify(intent)) throw new Error("fixed-layout-claim-changed");
    fsyncPath(join(intent.targetWorkspace, ".tracker"));
    files.check();
    if (!needsLayoutConversion(intent)) throw new Error("fixed-layout-claim-changed");
  }
  if (members.length !== intent.profiles.length || intent.profiles.some(plan => !members.includes(plan.profileId))) throw new Error("fixed-layout-profile-membership-mismatch");
  assertFixedLayoutConfiguring(intent);
  files.check();
  const checked = intent.profiles.map(plan => {
    assertLayoutBackupBytes(machine.stateRoot, intent.installationId, plan);
    const fingerprint = AuthorityDatabase.stopped.inspectCommittedLayout(machine, plan);
    files.check();
    return { plan, fingerprint };
  });
  for (const { plan, fingerprint } of checked) {
    files.check();
    proveProfileRootsUnused([machine.stateRoot]);
    completedLayoutWitness(intent, plan, { files, fingerprint });
    files.check();
  }
  assertFixedLayoutConfiguring(intent);
  files.check();
  if (needsLayoutConversion(intent)) throw new Error("fixed-layout-conversion-incomplete");
}
