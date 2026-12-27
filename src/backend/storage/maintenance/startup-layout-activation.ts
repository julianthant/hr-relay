import { join } from "node:path";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import type { RuntimeAdmission } from "../admission/admission.js";
import { hasUnprovedSourceClosure, retainAuthoritySourceClosure } from "../source-closure.js";
import { assertMaintenanceCustodyAvailable } from "./custody-availability.js";
import { file, hash, profileAuthorityFileWitnesses } from "./existing-data-backup-files.js";
import { issueFixedLayoutProfile, readFixedLayoutIntent } from "./fixed-layout-claims.js";
import { assertFixedLayoutConfiguring, publishFixedLayoutIntent, type FixedLayoutActivation } from "./fixed-layout.js";
import { proveProfileRootsUnused } from "./process-closure.js";

function checkActivationBackup(backup: Awaited<ReturnType<typeof import("../sqlite/backup-service.js").verifyBackupManifestAtPath>>, plan: FixedLayoutActivation) {
  if (backup.manifest.sha256 !== plan.backupSha256 || backup.manifest.authorityGeneration !== plan.preAuthorityGeneration
    || backup.manifest.authorityContentFingerprint !== plan.preAuthorityContentFingerprint) throw new Error("fixed-layout-backup-changed");
}

export async function activateFixedLayoutProfiles(machine: RuntimeAdmission): Promise<void> {
  machine.checks.assertExclusive();
  assertMaintenanceCustodyAvailable("layout-migration");
  const context = machine.readInstallationContext(), operation = machine.machine.maintenanceOperation();
  if (context === undefined) throw new Error("fixed-layout-installation-required");
  const intent = readFixedLayoutIntent(context.workspace), profiles = machine.machine.readStartupProfileIds();
  if (intent?.phase !== "configuring" || intent.installationId !== machine.locator.installationId
    || intent.profiles.length !== profiles.length || profiles.some(profileId => !intent.profiles.some(plan => plan.profileId === profileId))) throw new Error("fixed-layout-profile-membership-mismatch");
  const { RuntimeAdmission } = await import("../admission/admission.js");
  const { AuthorityDatabase } = await import("../sqlite/authority-database.js");
  const { verifyBackupManifestAtPath } = await import("../sqlite/backup-service.js");
  const completed = new Map<string, ReturnType<typeof profileAuthorityFileWitnesses>>();
  for (const plan of intent.profiles) {
    machine.machine.assertOfflineMaintenance(operation);
    assertFixedLayoutConfiguring(intent);
    const admission = RuntimeAdmission.issue.forFixedLayoutProfile(machine, issueFixedLayoutProfile(machine, operation, plan));
    let retain = false;
    try {
      const manifestPath = join(admission.stateRoot, "backups", "authority", `${plan.backupFileName}.manifest.json`);
      if (hash(file(manifestPath, "managed data").bytes) !== plan.backupManifestSha256) throw new Error("fixed-layout-backup-manifest-changed");
      const backup = await verifyBackupManifestAtPath(admission, manifestPath);
      checkActivationBackup(backup, plan);
      AuthorityDatabase.stopped.publishFixedLayoutActivation(admission);
      assertFixedLayoutConfiguring(intent);
      proveProfileRootsUnused([admission.stateRoot]);
      completed.set(admission.stateRoot, profileAuthorityFileWitnesses(admission.stateRoot));
    } catch (error) {
      retain = hasUnprovedSourceClosure(error);
      if (retain) {
        machine.retainSourceClosure(error);
        throw retainAuthoritySourceClosure([error], { admission, restore: operation });
      }
      throw error;
    } finally { if (!retain) admission.release(); }
  }
  machine.machine.assertOfflineMaintenance(operation);
  assertFixedLayoutConfiguring(intent);
  proveProfileRootsUnused([machine.stateRoot]);
  for (const [root, files] of completed) if (canonicalJsonStringify(profileAuthorityFileWitnesses(root)) !== canonicalJsonStringify(files)) throw new Error("fixed-layout-completed-person-changed");
  publishFixedLayoutIntent(operation, { ...intent, phase: "complete" });
}
