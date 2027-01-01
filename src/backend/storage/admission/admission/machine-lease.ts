import type { LogoutOperation, ProfileOperation, ProfileRegistryDocument, ProfileSelectionChangeReason, SignUpOperation } from "../../../../models/profiles/profile.js";
import { createCanonicalCredentials, settleRetiredFirstDuo } from "../../configuration/canonical-credential-store.js";
import type { FixedLayoutIntent } from "../../maintenance/fixed-layout.js";
import type { StoppedBackupClosure } from "../../maintenance/profile-inventory.js";
import type { acquireStoppedProfileControlUpgrade, RuntimeAdmission, StoppedProfileControlUpgradeAdmission } from "../admission.js";
import { assertInstallationLease, fixedLayoutBindings, prepareFixedLayoutPublication,
  type ExclusiveInstallationLease, type FixedLayoutPublication, type InstallationLease } from "../installation.js";
import { RuntimeLifetimeLock, type OfflineMaintenanceOperation } from "../lifetime-lock.js";
import { recordOf } from "./admission-record.js";
import { readLaneFacet } from "./liveness-scope.js";

export const stoppedMaintenanceRestores = new WeakMap<InstallationLease, OfflineMaintenanceOperation>();

type SignUpFields = Omit<SignUpOperation, "operationId" | "profileId" | "commandId" | "writeId" | "schemaVersion" | "kind" | "phase" | "onboarding" | "credentials">;

export interface AdmissionMachine {
  assertProfileAccountDeletionArchiveClear: InstallationLease["assertProfileAccountDeletionArchiveClear"];
  prepareProfileAccountDeletion: InstallationLease["prepareProfileAccountDeletion"];
  deleteProfileAccount: InstallationLease["deleteProfileAccount"];
  abortUnpublishedProfile(operation: SignUpOperation, head?: Parameters<InstallationLease["abortUnpublishedProfile"]>[1]): boolean;
  firstDuoOperation(accountId: string): Extract<ProfileOperation, { kind: "duo-reenrol" }> | undefined;
  readProfileOperations(): readonly ProfileOperation[];
  withDashboardRegistryProof<T>(check: () => T): Promise<T>;
  withDashboardReadProof<T>(read: () => T): Promise<T>;
  readStartupProfileIds(): readonly string[];
  publishProfileRegistry(expected: ProfileRegistryDocument, document: ProfileRegistryDocument, reason?: ProfileSelectionChangeReason): void;
  beginProfileSignUp(fields: SignUpFields): SignUpOperation;
  publishProfileOperation(operation: ProfileOperation | string): void;
  assertColdPendingLogout(input: LogoutOperation): void;
  requiresFlatStoreMigration(): boolean;
  assertFixedProcessLockRoot(workspaceRoot: string, processLockRoot: string): void;
  beginOfflineMaintenance(): OfflineMaintenanceOperation;
  fixedLayoutBindings(targetWorkspace: string): FixedLayoutIntent["bindings"];
  prepareFixedLayoutPublication(intent: FixedLayoutIntent, sources: readonly Readonly<{ admission: RuntimeAdmission; closure: StoppedBackupClosure }>[]): Promise<FixedLayoutPublication>;
  assertOfflineMaintenance(operation: OfflineMaintenanceOperation): void;
  acquireOfflineMaintenance(): OfflineMaintenanceOperation;
  maintenanceOperation(): OfflineMaintenanceOperation;
  beginStoppedMachineControlUpgrade(restore: OfflineMaintenanceOperation): StoppedProfileControlUpgradeAdmission;
}

export function createMachine(self: RuntimeAdmission, acquire: typeof acquireStoppedProfileControlUpgrade): AdmissionMachine {
  const lease = () => installationLease(self);
  const machine: AdmissionMachine = {
    assertProfileAccountDeletionArchiveClear: (profileId, epoch) => {
      assertMachineRuntime(self);
      lease().assertProfileAccountDeletionArchiveClear(profileId, epoch);
    },
    prepareProfileAccountDeletion: (profileId, epoch, assistant) => {
      assertMachineRuntime(self);
      return lease().prepareProfileAccountDeletion(profileId, epoch, assistant);
    },
    deleteProfileAccount: (profileId, epoch, attempt) => {
      assertMachineRuntime(self);
      lease().deleteProfileAccount(profileId, epoch, attempt);
    },
    abortUnpublishedProfile: (operation, head) => { assertMachineRuntime(self); return lease().abortUnpublishedProfile(operation, head); },
    firstDuoOperation: accountId => firstDuoOperation(self, accountId),
    readProfileOperations: () => { assertInstallationScope(self); return lease().readProfileOperations(); },
    withDashboardRegistryProof: check => withDashboardRegistryProof(self, check),
    withDashboardReadProof: read => withDashboardReadProof(self, read),
    readStartupProfileIds: () => exclusiveInstallationLease(self).readStartupProfileIds(),
    publishProfileRegistry: (expected, document, reason) => {
      assertMachineRuntime(self);
      verifyFirstDuo(self, expected, document);
      lease().publishProfileRegistry(expected, document, reason);
    },
    beginProfileSignUp: fields => { assertMachineRuntime(self); return lease().beginProfileSignUp(fields); },
    publishProfileOperation: operation => { assertMachineRuntime(self); lease().publishProfileOperation(operation); },
    assertColdPendingLogout: input => { assertColdPendingLogout(self, input); },
    requiresFlatStoreMigration: () => { assertInstallationScope(self); return lease().requiresFlatStoreMigration(); },
    assertFixedProcessLockRoot: (workspaceRoot, processLockRoot) => { assertFixedProcessLockRoot(self, workspaceRoot, processLockRoot); },
    beginOfflineMaintenance: () => beginOfflineMaintenance(self),
    fixedLayoutBindings: targetWorkspace => fixedLayoutBindings(exclusiveInstallationLease(self), targetWorkspace),
    prepareFixedLayoutPublication: (intent, sources) =>
      prepareFixedLayoutPublication({ lease: exclusiveInstallationLease(self), machine: self, operation: maintenanceOperation(self), input: intent, sources }),
    assertOfflineMaintenance: operation => { assertOfflineMaintenance(self, operation); },
    acquireOfflineMaintenance: () => acquireOfflineMaintenance(self),
    maintenanceOperation: () => maintenanceOperation(self),
    beginStoppedMachineControlUpgrade: restore => beginStoppedMachineControlUpgrade(self, restore, acquire),
  };
  return Object.freeze(recordOf(self).scope === "read-lane" ? readLaneFacet(machine) : machine);
}

function installationLease(self: RuntimeAdmission): InstallationLease {
  return recordOf(self).authority as InstallationLease;
}

function assertInstallationScope(self: RuntimeAdmission): void {
  self.assertLive();
  if (recordOf(self).scope !== "installation") throw new Error("profile-machine-authority-required");
}

export function assertMachineRuntime(self: RuntimeAdmission): void {
  self.assertWritable();
  if (recordOf(self).scope !== "installation") throw new Error("profile-machine-authority-required");
  self.lifetime.assertRuntimeAvailable();
}

async function withDashboardRegistryProof<T>(self: RuntimeAdmission, check: () => T): Promise<T> {
  assertInstallationScope(self);
  return await installationLease(self).withDashboardRegistryProof(() => {
    self.assertLive();
    return check();
  });
}

function verifyFirstDuo(self: RuntimeAdmission, expected: ProfileRegistryDocument, document: ProfileRegistryDocument): void {
  for (const row of expected.profiles) {
    if (!row.registration.workspace || row.duoState !== "not-set-up"
      || !document.profiles.some(next => next.profileId === row.profileId && next.duoState === "ready")) continue;
    const operation = self.machine.readProfileOperations().find(entry => entry.kind === "duo-reenrol" && entry.profileId === row.profileId);
    if (operation?.kind !== "duo-reenrol" || !operation.commit?.first) throw new Error("profile-duo-publication-unproved");
    if (expected.activeProfileId === null) {
      const proof = settleRetiredFirstDuo(self, operation, false);
      if (proof.head !== "applied" || proof.record !== "applied") throw new Error("profile-duo-publication-unproved");
      continue;
    }
    const profile = self.profiles.admitProfile(row.profileId);
    try {
      const proof = createCanonicalCredentials(profile).inspectDuoReenrolCommit(operation.commit);
      if (proof.head !== "applied" || proof.record !== "applied") throw new Error("profile-duo-publication-unproved");
    } finally { profile.release(); }
  }
}

function firstDuoOperation(self: RuntimeAdmission, accountId: string) {
  if (recordOf(self).scope !== "profile") return undefined;
  self.assertProfileRuntime();
  const parent = recordOf(self).profileParent;
  if (parent === undefined) return undefined;
  const { profileId } = self.profileBinding;
  const document = parent.readProfileRegistry();
  const row = document.profiles.find(entry => entry.profileId === profileId);
  const operations = parent.machine.readProfileOperations().filter(entry => entry.kind === "duo-reenrol" && entry.profileId === profileId);
  const operation = operations[0];
  if (operations.length !== 1 || operation?.kind !== "duo-reenrol" || operation.first === undefined || operation.draft.accountId !== accountId
    || !row?.registration.workspace || row.duoState !== "not-set-up" || row.lifecycle !== "ready") return undefined;
  if (operation.abort === undefined && (document.activeProfileId !== profileId || document.sessionGeneration !== operation.first.epoch)) return undefined;
  return operation;
}

async function withDashboardReadProof<T>(self: RuntimeAdmission, read: () => T): Promise<T> {
  const r = recordOf(self);
  const machine = r.scope === "profile" ? r.profileParent : undefined;
  return machine === undefined ? read() : await machine.machine.withDashboardRegistryProof(read);
}

function assertColdPendingLogout(self: RuntimeAdmission, input: LogoutOperation): void {
  self.assertLive();
  if (recordOf(self).scope !== "installation") throw new Error("profile-logout-cold-machine-required");
  installationLease(self).assertColdPendingLogout(input);
}

function assertFixedProcessLockRoot(self: RuntimeAdmission, workspaceRoot: string, processLockRoot: string): void {
  self.assertLive();
  const r = recordOf(self);
  if (r.scope === "profile" || r.scope === "profile-maintenance" || r.scope === "profile-upgrade" || r.scope === "profile-restore") {
    if (r.profileParent === undefined) throw new Error("profile-parent-context-unavailable");
    r.profileParent.machine.assertFixedProcessLockRoot(workspaceRoot, processLockRoot);
    return;
  }
  if (r.scope !== "installation") throw new Error("runtime-admission: installation lock authority required");
  const lease = installationLease(self);
  assertInstallationLease(lease);
  lease.assertFixedProcessLockRoot(workspaceRoot, processLockRoot);
}

function beginOfflineMaintenance(self: RuntimeAdmission): OfflineMaintenanceOperation {
  self.assertLive();
  const parent = recordOf(self).profileParent;
  if (parent !== undefined) return parent.machine.beginOfflineMaintenance();
  return exclusiveInstallationLease(self).beginOfflineMaintenance();
}

function assertOfflineMaintenance(self: RuntimeAdmission, operation: OfflineMaintenanceOperation): void {
  self.assertLive();
  const parent = recordOf(self).profileParent;
  if (parent !== undefined) { parent.machine.assertOfflineMaintenance(operation); return; }
  exclusiveInstallationLease(self).assertOfflineMaintenance(operation);
}

function acquireOfflineMaintenance(self: RuntimeAdmission): OfflineMaintenanceOperation {
  self.assertLive();
  const parent = recordOf(self).profileParent;
  if (parent !== undefined) return parent.machine.acquireOfflineMaintenance();
  const lease = exclusiveInstallationLease(self);
  const issued = stoppedMaintenanceRestores.get(lease);
  if (issued !== undefined) { lease.assertOfflineMaintenance(issued); issued.assertAvailable(); return issued; }
  return lease.beginOfflineMaintenance();
}

function maintenanceOperation(self: RuntimeAdmission): OfflineMaintenanceOperation {
  self.assertLive();
  const parent = recordOf(self).profileParent;
  if (parent !== undefined) return parent.machine.maintenanceOperation();
  return exclusiveInstallationLease(self).offlineMaintenanceOperation();
}

export function exclusiveInstallationLease(self: RuntimeAdmission): ExclusiveInstallationLease {
  self.assertLive();
  const r = recordOf(self);
  if (r.scope !== "installation" || r.mode !== "exclusive") {
    throw new Error("runtime-admission: exclusive installation authority required");
  }
  const lease = r.authority as ExclusiveInstallationLease;
  assertInstallationLease(lease);
  if (lease.mode !== "exclusive") throw new Error("runtime-admission: exclusive installation lease required");
  return lease;
}

function installationRootLifetime(self: RuntimeAdmission): RuntimeLifetimeLock {
  assertInstallationScope(self);
  const lifetime = installationLease(self).lifetime;
  if (!(lifetime instanceof RuntimeLifetimeLock)) throw new Error("exclusive-root-lifetime-required");
  lifetime.assertHeld();
  return lifetime;
}

function beginStoppedMachineControlUpgrade(self: RuntimeAdmission, restore: OfflineMaintenanceOperation, acquire: typeof acquireStoppedProfileControlUpgrade): StoppedProfileControlUpgradeAdmission {
  self.assertLive();
  self.checks.assertExclusive();
  if (recordOf(self).scope !== "installation") throw new Error("profile-control-upgrade-machine-membership-unknown");
  const context = self.readInstallationContext();
  if (context === undefined) throw new Error("profile-control-upgrade-machine-membership-unknown");
  return acquire(context.workspace, restore, installationRootLifetime(self), installationLease(self));
}

export function stoppedMachineMaintenance(self: RuntimeAdmission): { lease: InstallationLease; restore: OfflineMaintenanceOperation } {
  self.assertLive();
  self.checks.assertExclusive();
  if (recordOf(self).scope !== "installation") throw new Error("profile-control-upgrade-machine-membership-unknown");
  const lease = installationLease(self);
  const restore = stoppedMaintenanceRestores.get(lease);
  if (restore === undefined) throw new Error("profile-control-upgrade-machine-membership-unknown");
  return { lease, restore };
}
