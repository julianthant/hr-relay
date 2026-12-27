import { existsSync } from "node:fs";
import { join } from "node:path";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import type { RuntimeAdmission } from "../admission/admission.js";
import { hasUnprovedSourceClosure, retainAuthoritySourceClosure } from "../source-closure.js";
import { assertMaintenanceCustodyAvailable } from "./custody-availability.js";
import { file, hash, profileAuthorityFileWitnesses } from "./existing-data-backup-files.js";
import { issueFixedLayoutProfile, readFixedLayoutIntent } from "./fixed-layout-claims.js";
import { assertFixedLayoutConfiguring, publishFixedLayoutIntent, type FixedLayoutActivation, type FixedLayoutIntent } from "./fixed-layout.js";
import { assertLayoutBackupBytes } from "./fixed-layout-witness.js";
import { completedLayoutWitness, needsLayoutConversion } from "./layout-conversion.js";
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
  const completed = new Map<string, ReturnType<typeof profileAuthorityFileWitnesses>>();
  await visitProfiles(machine, intent, true, completed);
  await visitProfiles(machine, intent, false, completed);
  machine.machine.assertOfflineMaintenance(operation);
  assertFixedLayoutConfiguring(intent);
  proveProfileRootsUnused([machine.stateRoot]);
  assertProfileFiles(completed);
  const complete = publishFixedLayoutIntent(operation, { ...intent, phase: "complete" });
  if (needsLayoutConversion(complete)) await convertLayoutProfiles(machine, complete);
}

type ProfileFiles = Map<string, ReturnType<typeof profileAuthorityFileWitnesses>>;

function assertProfileFiles(completed: ProfileFiles) {
  for (const [root, files] of completed) if (canonicalJsonStringify(profileAuthorityFileWitnesses(root)) !== canonicalJsonStringify(files)) throw new Error("fixed-layout-completed-person-changed");
}

function assertLayoutStage(intent: FixedLayoutIntent, state: string) {
  const stage = join(intent.targetWorkspace, ".tracker", `.fixed-layout-${intent.operationId}-complete.stage`);
  if (state === "prestate" && existsSync(stage)) throw new Error("fixed-layout-journal-stage-changed");
}

async function visitProfiles(machine: RuntimeAdmission, intent: FixedLayoutIntent, inspect: boolean, completed: ProfileFiles) {
  const operation = machine.machine.maintenanceOperation();
  const { RuntimeAdmission } = await import("../admission/admission.js");
  const { AuthorityDatabase } = await import("../sqlite/authority-database.js");
  const { verifyBackupManifestAtPath } = await import("../sqlite/backup-service.js");
  for (const plan of intent.profiles) {
    machine.machine.assertOfflineMaintenance(operation);
    assertFixedLayoutConfiguring(intent);
    const admission = RuntimeAdmission.issue.forFixedLayoutProfile(machine, issueFixedLayoutProfile(machine, operation, plan));
    let primary: { error: unknown } | undefined;
    try {
      const manifestPath = join(admission.stateRoot, "backups", "authority", `${plan.backupFileName}.manifest.json`);
      if (hash(file(manifestPath, "managed data").bytes) !== plan.backupManifestSha256) throw new Error("fixed-layout-backup-manifest-changed");
      const backup = await verifyBackupManifestAtPath(admission, manifestPath);
      checkActivationBackup(backup, plan);
      assertFixedLayoutConfiguring(intent);
      if (inspect) {
        assertLayoutStage(intent, AuthorityDatabase.stopped.inspectFixedLayoutActivation(admission).state);
      } else {
        assertProfileFiles(completed);
        AuthorityDatabase.stopped.publishFixedLayoutActivation(admission);
      }
      assertFixedLayoutConfiguring(intent);
      proveProfileRootsUnused([admission.stateRoot]);
      completed.set(admission.stateRoot, profileAuthorityFileWitnesses(admission.stateRoot));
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
  }
}

export async function convertLayoutProfiles(machine: RuntimeAdmission, intent: FixedLayoutIntent) {
  const { AuthorityDatabase } = await import("../sqlite/authority-database.js");
  const operation = machine.machine.maintenanceOperation();
  const check = () => {
    machine.checks.assertExclusive();
    machine.machine.assertOfflineMaintenance(operation);
    const ids = machine.machine.readStartupProfileIds();
    if (intent.phase !== "complete" || intent.installationId !== machine.locator.installationId || ids.length !== intent.profiles.length
      || intent.profiles.some(plan => !ids.includes(plan.profileId))
      || canonicalJsonStringify(readFixedLayoutIntent(intent.targetWorkspace)) !== canonicalJsonStringify(intent)) throw new Error("fixed-layout-claim-changed");
    proveProfileRootsUnused([machine.stateRoot]);
    assertFixedLayoutConfiguring(intent);
  };
  check();
  for (const plan of intent.profiles) assertLayoutBackupBytes(machine.stateRoot, intent.installationId, plan);
  const inspections = intent.profiles.map(plan => ({ plan, inspection: AuthorityDatabase.stopped.inspectRegisteredPersonAtStartup(machine, plan.profileId) }));
  for (const { plan, inspection } of inspections) {
    check();
    completedLayoutWitness(intent, plan, { machine, inspection });
  }
  check();
  if (needsLayoutConversion(intent)) throw new Error("fixed-layout-conversion-incomplete");
}
