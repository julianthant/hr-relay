import { join, resolve } from "node:path";
import { LogoutOperationSchema, type LogoutOperation } from "../../../../models/profiles/profile.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { deepFreeze } from "../../../../rules/validation/immutability.js";
import { rebuildRuntimeIsolation } from "../../../app/config/runtime-isolation.js";
import { sameDirectory } from "../../configuration/credential-safe-file.js";
import { fileStatus } from "../../file-identity.js";
import { privatePathRejects } from "../../private-path.js";
import { assertSourceClosuresProved, hasUnprovedSourceClosure, retainAuthoritySourceClosure, retainUnprovedSourceOwners } from "../../source-closure.js";
import type { AuthorityDatabase } from "../../sqlite/authority-database.js";
import { createReadonlyAuthoritySnapshot } from "../../sqlite/readonly-authority-snapshot.js";
import { requireRuntimeAdmission } from "../admission-identity.js";
import type { RuntimeAdmission } from "../admission.js";
import type { InstallationLease, ProfilePublicationRead } from "../installation.js";
import { RuntimeLifetimeLock, type OfflineMaintenanceOperation } from "../lifetime-lock.js";
import { assertOfflineMaintenanceForProcessRoot } from "../process-root.js";
import { recordOf, type IssueAdmission } from "./admission-record.js";
import { readLaneFacet } from "./liveness-scope.js";
import { machineOperationMatches } from "./profile-registration.js";

type ReadonlySnapshot = ReturnType<typeof createReadonlyAuthoritySnapshot>;
export type SnapshotCopy = (snapshot: ReadonlySnapshot) => RuntimeAdmission;

function assertPendingLogoutNativeClose(self: RuntimeAdmission, machine: RuntimeAdmission, input: LogoutOperation): void {
  self.assertLive(); requireRuntimeAdmission(machine);
  const r = recordOf(self), m = recordOf(machine);
  if (r.profileParent !== machine || r.scope !== "profile" || m.scope !== "installation"
    || r.profileBinding?.profileId !== input.profileId) throw new Error("profile-logout-native-owner-mismatch");
  const operation = LogoutOperationSchema.parse(input), document = machine.readProfileRegistry();
  const row = document.profiles.find(profile => profile.profileId === operation.profileId);
  if (document.sessionGeneration !== operation.sessionGeneration + 1 || document.activeProfileId !== null || row?.lifecycle !== "cancelling") throw new Error("profile-logout-native-epoch-changed");
  if (!machineOperationMatches(m.stateRoot, operation, LogoutOperationSchema)) throw new Error("profile-logout-native-operation-changed");
  const lifetime = machine.lifetime;
  if (!(lifetime instanceof RuntimeLifetimeLock)) throw new Error("profile-logout-native-controller-required");
  lifetime.assertRuntimeAvailable();
}

function forStoppedLogoutSettlement(self: RuntimeAdmission, issue: IssueAdmission, input: Readonly<{ owner: RuntimeAdmission; operation: LogoutOperation; restore: OfflineMaintenanceOperation }>): RuntimeAdmission {
  const { owner, restore } = input;
  self.assertLive(); requireRuntimeAdmission(owner);
  const r = recordOf(self), o = recordOf(owner);
  if (r.scope !== "installation" || o.profileParent !== self || o.profileBinding?.profileId !== input.operation.profileId
    || o.scope !== "profile" && o.scope !== "profile-settlement") throw new Error("profile-logout-settlement-owner-mismatch");
  const lifetime = self.lifetime, context = self.readInstallationContext();
  if (!(lifetime instanceof RuntimeLifetimeLock) || context === undefined) throw new Error("profile-logout-settlement-controller-required");
  lifetime.assertOfflineMaintenance(restore, context.workspace);
  assertOfflineMaintenanceForProcessRoot(restore, resolve(context.workspace, rebuildRuntimeIsolation.processLockRoot));
  const operation = deepFreeze(LogoutOperationSchema.parse(input.operation)), lease = r.authority as InstallationLease;
  const state = { operation, restore, witness: lease.capturePendingProfileLogout(operation) };
  const held = (publication?: ProfilePublicationRead) => {
    self.assertLive(); owner.assertLive();
    lifetime.assertOfflineMaintenance(restore, context.workspace); state.witness.assertHeld(publication);
  };
  held();
  const admission = issue({
    authority: { assertHeld: held, readInstallationContext: () => self.readInstallationContext(),
      retainSourceClosure: error => { self.retainSourceClosure(error); }, release() {} },
    stateRoot: o.stateRoot, artifactRoot: o.artifactRoot, authorityDatabasePaths: [join(o.stateRoot, "state.db")],
    scope: "profile-pending-logout-inventory", mode: "exclusive", locator: r.locator, binding: o.profileBinding, profileParent: self,
    pendingLogout: { owner, operation: canonicalJsonStringify(operation) },
  });
  recordOf(admission).stoppedLogout = state;
  return admission;
}

function assertPendingLogoutPublicationOwner(self: RuntimeAdmission, lease: InstallationLease, restore: OfflineMaintenanceOperation, publication: ProfilePublicationRead): void {
  self.assertLive(publication);
  const r = recordOf(self);
  if (r.stoppedLogout?.restore !== restore || (r.profileParent === undefined || recordOf(r.profileParent).authority !== lease)) throw new Error("profile-logout-publication-owner-mismatch");
}

function assertPendingLogoutSettlementDatabase(self: RuntimeAdmission, path: string): LogoutOperation {
  self.assertLive();
  const r = recordOf(self);
  if (r.scope !== "profile-pending-logout-inventory" || r.stoppedLogout === undefined || r.pendingLogout?.copyPath !== undefined
    || resolve(path) !== path || path !== join(r.stateRoot, "state.db")) throw new Error("profile-logout-settlement-required");
  return r.stoppedLogout.operation;
}

function commitPendingLogoutSettlement(self: RuntimeAdmission, next: LogoutOperation, source: AuthorityDatabase): void {
  const r = recordOf(self);
  const current = assertPendingLogoutSettlementDatabase(self, join(r.stateRoot, "state.db"));
  const state = r.stoppedLogout, parent = r.profileParent;
  if (state === undefined || parent === undefined) throw new Error("profile-logout-settlement-required");
  const lease = recordOf(parent).authority as InstallationLease;
  try {
    lease.publishStoppedLogoutSettlement({ admission: self, expected: current, input: next, restore: state.restore, source });
    state.operation = deepFreeze(LogoutOperationSchema.parse(next));
    state.witness = lease.capturePendingProfileLogout(state.operation);
  } catch (error) {
    if (hasUnprovedSourceClosure(error)) { self.retainSourceClosure(error); retainUnprovedSourceOwners(error, { admission: self, restore: state.restore, database: source }); }
    throw error;
  }
}

function assertPendingLogoutInspectionDatabase(self: RuntimeAdmission, path: string): void {
  self.checks.assertReadOnlyAuthorityDatabase(path);
  const r = recordOf(self);
  if (r.scope !== "profile-pending-logout-inventory" || r.pendingLogout?.copyPath !== path) throw new Error("profile-logout-inspection-copy-required");
}

function completePendingLogout(self: RuntimeAdmission, source: AuthorityDatabase): void {
  const r = recordOf(self), state = r.stoppedLogout, parent = r.profileParent;
  assertSourceClosuresProved(r.sourceFailures);
  if (r.released || r.scope !== "profile-pending-logout-inventory" || state?.operation.settlement?.phase !== "done" || parent === undefined) throw new Error("profile-logout-completion-owner-required");
  (recordOf(parent).authority as InstallationLease).completeStoppedLogout(self, state.operation, state.restore, source);
}

function assertPendingLogoutCompletionOwner(self: RuntimeAdmission, lease: InstallationLease, operation: LogoutOperation, restore: OfflineMaintenanceOperation): void {
  const r = recordOf(self);
  assertSourceClosuresProved(r.sourceFailures);
  if (r.released || r.stoppedLogout?.restore !== restore || r.stoppedLogout.operation.settlement?.phase !== "done"
    || r.profileParent === undefined || recordOf(r.profileParent).authority !== lease
    || canonicalJsonStringify(r.stoppedLogout.operation) !== canonicalJsonStringify(operation)) throw new Error("profile-logout-completion-owner-required");
}

function ownedSnapshotCopy(self: RuntimeAdmission, snapshot: ReadonlySnapshot, copy: RuntimeAdmission) {
  let disposalFailure: { error: unknown } | undefined;
  return Object.freeze({ snapshot, admission: copy, dispose: () => {
    if (disposalFailure !== undefined) throw disposalFailure.error;
    try { copy.release(); snapshot.dispose(); }
    catch (error) {
      self.retainSourceClosure(error); retainUnprovedSourceOwners(error, { admission: { owner: self, copy }, snapshot });
      disposalFailure = { error }; throw error;
    }
  } });
}

function capturePendingLogoutSnapshot(self: RuntimeAdmission, copySnapshot: SnapshotCopy) {
  const path = join(recordOf(self).stateRoot, "state.db");
  const operation = assertPendingLogoutSettlementDatabase(self, path);
  const checkSource = () => {
    assertPendingLogoutSettlementDatabase(self, path);
    const file = fileStatus(path);
    if (!file.isFile() || (file.nlink !== 1 && file.nlink !== 1n) || privatePathRejects(path, file, "owner")
      || !sameDirectory({ device: file.dev, inode: file.ino }, operation.source.database)) throw new Error("profile-logout-native-source-changed");
  };
  checkSource();
  let snapshot: ReadonlySnapshot | undefined, admission: RuntimeAdmission | undefined;
  try {
    snapshot = createReadonlyAuthoritySnapshot(path);
    checkSource();
    admission = copySnapshot(snapshot);
    return ownedSnapshotCopy(self, snapshot, admission);
  } catch (error) {
    if (hasUnprovedSourceClosure(error)) {
      self.retainSourceClosure(error); retainUnprovedSourceOwners(error, { admission: { owner: self, admission }, snapshot }); throw error;
    }
    try { admission?.release(); snapshot?.dispose(); }
    catch (cleanup) {
      const failure = retainAuthoritySourceClosure([error, cleanup], { admission: { owner: self, admission }, snapshot });
      self.retainSourceClosure(failure); throw failure;
    }
    throw error;
  }
}

export type AdmissionLogout = ReturnType<typeof createLogout>;

export function createLogout(self: RuntimeAdmission, issue: IssueAdmission, copySnapshot: SnapshotCopy) {
  const logout = {
    assertPendingLogoutNativeClose: (machine: RuntimeAdmission, input: LogoutOperation) => { assertPendingLogoutNativeClose(self, machine, input); },
    forStoppedLogoutSettlement: (owner: RuntimeAdmission, operation: LogoutOperation, restore: OfflineMaintenanceOperation) => forStoppedLogoutSettlement(self, issue, { owner, operation, restore }),
    assertPendingLogoutPublicationOwner: (lease: InstallationLease, restore: OfflineMaintenanceOperation, publication: ProfilePublicationRead) => { assertPendingLogoutPublicationOwner(self, lease, restore, publication); },
    commitPendingLogoutSettlement: (next: LogoutOperation, source: AuthorityDatabase) => { commitPendingLogoutSettlement(self, next, source); },
    assertPendingLogoutInspectionDatabase: (path: string) => { assertPendingLogoutInspectionDatabase(self, path); },
    completePendingLogout: (source: AuthorityDatabase) => { completePendingLogout(self, source); },
    assertPendingLogoutCompletionOwner: (lease: InstallationLease, operation: LogoutOperation, restore: OfflineMaintenanceOperation) => { assertPendingLogoutCompletionOwner(self, lease, operation, restore); },
    assertPendingLogoutSettlementDatabase: (path: string) => assertPendingLogoutSettlementDatabase(self, path),
    capturePendingLogoutSnapshot: () => capturePendingLogoutSnapshot(self, copySnapshot),
  };
  return Object.freeze(recordOf(self).scope === "read-lane" ? readLaneFacet(logout) : logout);
}
