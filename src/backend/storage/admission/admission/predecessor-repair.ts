import { join } from "node:path";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { isOpenableAuthoritySchemaVersion } from "../../../../models/config/authority-schema-versions.js";
import { noSymlinkAncestry, type DirectoryIdentity } from "../../configuration/credential-safe-file.js";
import { assertMaintenanceCustodyAvailable } from "../../maintenance/custody-availability.js";
import { assertRestoreRootMembership } from "../../maintenance/automatic-restore-files.js";
import { proveProfileRootsUnused } from "../../maintenance/process-closure.js";
import { backUpAndConvertStoppedLogin } from "../../maintenance/stopped-login-backup.js";
import { hasUnprovedSourceClosure, retainAuthoritySourceClosure } from "../../source-closure.js";
import { AuthorityDatabase } from "../../sqlite/authority-database.js";
import { isSqliteDamage } from "../../sqlite/authority-errors.js";
import { readProfileDatabaseBinding } from "../../sqlite/profile-local-databases.js";
import type { IssueAdmission, RuntimeAdmission, StartupPredecessorRepair } from "../admission.js";
import type { acquireStartupPredecessorRestore, PredecessorRestoreClaim } from "../installation-runtime.js";
import type { OfflineMaintenanceOperation } from "../lifetime-lock.js";
import { assertLoss, captureUnavailableStore } from "../lost-store.js";
import { lstatMaybe } from "../process-root.js";
import { profileRestoreCustody } from "./profile-restore.js";

function findUnavailableProfile(plan: PredecessorRestoreClaim["plan"]) {
  plan.assertCurrent();
  return plan.profileIds.filter(profileId => {
    const root = join(plan.locator.stateRoot, "profiles", profileId);
    plan.backupDirectory(root);
    const path = join(root, "state.db");
    if (!lstatMaybe(path)) return true;
    try {
      const observed = readProfileDatabaseBinding(path);
      if (observed.state !== "bound" || !isOpenableAuthoritySchemaVersion(observed.schemaVersion)
        || observed.binding.installationId !== plan.locator.installationId || observed.binding.profileId !== profileId) {
        throw new Error("runtime-control: profile-login-upgrade-backup-source-mismatch");
      }
      return false;
    }
    catch (error) {
      if (error instanceof AggregateError) throw error;
      const damaged = isSqliteDamage(error);
      if (!damaged) throw error;
      return damaged;
    }
  })[0];
}

type RepairLease = ReturnType<typeof acquireStartupPredecessorRestore>;
type RepairHandoff = ReturnType<PredecessorRestoreClaim["lifetime"]["handOffOfflineMaintenance"]>;

function admitUnavailableProfile(issue: IssueAdmission, lease: RepairLease, profileId: string, operation: OfflineMaintenanceOperation) {
  const { locator, assertBeforeJournal } = lease;
  if (!lease.readStartupProfileIds().includes(profileId)) throw new Error("profile-repair-registration-required");
  const machine = issue({ authority: lease, scope: "installation",
    mode: "exclusive", locator, stateRoot: locator.stateRoot, artifactRoot: locator.artifactRoot, authorityDatabasePaths: [] });
  const stateRoot = join(locator.stateRoot, "profiles", profileId), binding = { installationId: locator.installationId, profileId };
  const store = { control: join(lease.readInstallationContext().workspace, ".tracker", "control"), stateRoot: locator.stateRoot, binding,
    assertRestoreHeld: assertBeforeJournal };
  const ancestry = new Map<string, DirectoryIdentity>();
  const assertRoot = () => {
    lease.assertOfflineMaintenance(operation);
    if (!noSymlinkAncestry(stateRoot, ancestry)) throw new Error("profile-storage-root-disappeared");
  };
  assertBeforeJournal();
  assertRoot();
  const loss = captureUnavailableStore(machine, store);
  if (loss === undefined) throw new Error("profile-restore-source-changed");
  return issueRestoreProfile({ issue, machine, lease, operation, stateRoot, store, loss, assertRoot });
}

function issueRestoreProfile({ issue, machine, lease, operation, stateRoot, store, loss, assertRoot }: Readonly<{
  issue: IssueAdmission; machine: RuntimeAdmission; lease: RepairLease; operation: OfflineMaintenanceOperation; stateRoot: string;
  store: Parameters<typeof assertLoss>[0]; loss: NonNullable<ReturnType<typeof captureUnavailableStore>>; assertRoot(): void;
}>) {
  const { custody, authority } = profileRestoreCustody(machine, store.binding.profileId, loss);
  const assertCurrent = () => {
    assertRoot();
    lease.assertBeforeJournal();
  };
  const assertHeld = () => {
    assertRoot();
    if (custody.settled) throw new Error("profile-restore-context-expired");
    if (custody.pending === undefined) assertCurrent();
    else lease.assertProfileRestoreHeld(custody.pending.input, operation);
  };
  let captured: string | undefined, browserDigest: string | undefined;
  const predecessorRestore = { generation: lease.generation, assertCurrent, recordBrowserClosure(digest: string) {
    assertCurrent();
    browserDigest = digest;
  } };
  const admission = issue({ authority: { ...authority, assertHeld, assertProfileRuntime: assertHeld,
    captureRestoreContext(credentials) {
      const context = authority.captureRestoreContext(credentials);
      captured = canonicalJsonStringify(context);
      return context;
    },
    beginAuthorityRestore(input, restore) {
      assertCurrent();
      if (restore !== operation || captured !== canonicalJsonStringify(input.profile)
        || browserDigest !== input.browserMembershipDigest) throw new Error("profile-restore-startup-proof-required");
      assertLoss(store, loss);
      const receipt = join(stateRoot, ".startup-inspection.json");
      if (lstatMaybe(receipt)) AuthorityDatabase.stopped.removeShutdownStartupReceipt(machine, store.binding.profileId);
      assertRestoreRootMembership(stateRoot, input.operationId);
      authority.beginAuthorityRestore(input, restore);
    },
    readInstallationContext: lease.readInstallationContext, release() {} },
    stateRoot, artifactRoot: join(stateRoot, "artifacts"), authorityDatabasePaths: [join(stateRoot, "state.db")],
    scope: "profile-maintenance", mode: "exclusive", locator: lease.locator, binding: store.binding, profileParent: machine, predecessorRestore });
  return { admission, assertSettled() {
    if (!custody.settled || lstatMaybe(join(store.control, "journal.json"))) throw new Error("profile-restore-settlement-unproved");
  } };
}

async function repairStartupPredecessor(issue: IssueAdmission, claim: PredecessorRestoreClaim, repair: StartupPredecessorRepair): Promise<OfflineMaintenanceOperation | undefined> {
  if (claim.plan.backups !== undefined) return undefined;
  const profileId = findUnavailableProfile(claim.plan);
  if (profileId === undefined) return undefined;
  assertMaintenanceCustodyAvailable("restore");
  proveProfileRootsUnused(claim.plan.roots);
  const lease = (await import("../installation-runtime.js")).acquireStartupPredecessorRestore(claim);
  let admission: RuntimeAdmission | undefined, handoff: RepairHandoff | undefined;
  let primary: { error: unknown } | undefined, successor: OfflineMaintenanceOperation | undefined;
  try {
    const admitted = admitUnavailableProfile(issue, lease, profileId, claim.restore);
    admission = admitted.admission;
    handoff = claim.lifetime.handOffOfflineMaintenance(claim.restore, claim.workspace);
    await repair(admission, claim.restore);
    successor = handoff.successor();
    admitted.assertSettled();
  } catch (error) {
    primary = { error };
    if (hasUnprovedSourceClosure(error)) {
      claim.lifetime.retainSourceClosure(error);
      throw retainAuthoritySourceClosure([error], { admission: { admission, lease }, restore: { restore: claim.restore, handoff } });
    }
  }
  return settleStartupRepair({ claim, lease, admission, handoff, primary, successor });
}

function settleStartupRepair({ claim, lease, admission, handoff, primary, successor }: Readonly<{
  claim: PredecessorRestoreClaim; lease: RepairLease; admission: RuntimeAdmission | undefined;
  handoff: RepairHandoff | undefined;
  primary: { error: unknown } | undefined; successor: OfflineMaintenanceOperation | undefined;
}>): OfflineMaintenanceOperation {
  try {
    if (primary !== undefined) handoff?.cancel();
    admission?.release();
    claim.restore.release();
    lease.release();
  } catch (cleanup) {
    const failure = retainAuthoritySourceClosure(primary === undefined ? [cleanup] : [primary.error, cleanup], { admission: { admission, lease }, restore: { restore: claim.restore, handoff } });
    claim.lifetime.retainSourceClosure(failure);
    throw failure;
  }
  if (primary !== undefined) throw primary.error;
  if (successor === undefined) throw new Error("profile-restore-settlement-unproved");
  return successor;
}

function admitLoginBackup(issue: IssueAdmission, { workspace, lifetime, plan }: PredecessorRestoreClaim, profileId: string): RuntimeAdmission {
  if (!plan.profileIds.includes(profileId)) throw new Error("runtime-control: profile-login-upgrade-backup-membership-changed");
  const { locator } = plan, stateRoot = join(locator.stateRoot, "profiles", profileId);
  const assertHeld = () => {
    plan.assertCurrent();
    plan.backupDirectory(stateRoot);
  };
  assertHeld();
  return issue({ authority: { assertHeld, retainSourceClosure: error => lifetime.retainSourceClosure(error),
    readInstallationContext: () => ({ workspace, locator }), release() {} },
    scope: "stopped-control-inventory", mode: "exclusive", binding: { installationId: locator.installationId, profileId },
    stateRoot, artifactRoot: join(stateRoot, "artifacts"), authorityDatabasePaths: [join(stateRoot, "state.db")], locator, predecessorBackup: true });
}

export async function repairOrConvertPredecessor(issue: IssueAdmission, claim: PredecessorRestoreClaim, repair?: StartupPredecessorRepair): Promise<OfflineMaintenanceOperation | undefined> {
  const successor = repair === undefined ? undefined : await repairStartupPredecessor(issue, claim, repair);
  if (successor !== undefined) return successor;
  await backUpAndConvertStoppedLogin({ ...claim, admit: profileId => admitLoginBackup(issue, claim, profileId) });
  return undefined;
}
