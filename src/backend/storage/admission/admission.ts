import { join } from "node:path";
import type { ProfileDatabaseBinding, ProfileRegistryDocument } from "../../../models/profiles/profile.js";
import { assertSourceClosuresProved, rememberUnprovedSourceClosure, retainAuthoritySourceClosure, retainUnprovedSourceOwners } from "../source-closure.js";
import { assertCanonicalProfileBinding } from "../sqlite/profile-local-databases.js";
import { registerRuntimeAdmission, requireRuntimeAdmission } from "./admission-identity.js";
import { assertCurrentProfileAccess, READ_LANE_MEMBERS, ReadLaneWriteRefusedError } from "./admission/liveness-scope.js";
import { createChecks, type AdmissionChecks } from "./admission/path-checks.js";
import { bindRecord, type AdmissionRecord, type AdmissionScope, type IssueAdmission, type IssueAdmissionInput } from "./admission/admission-record.js";
import { createBrowserRegistry, type AdmissionBrowserRegistry } from "./admission/browser-registry.js";
import { createMachine, stoppedMaintenanceRestores, type AdmissionMachine } from "./admission/machine-lease.js";
import { createLogout, type AdmissionLogout } from "./admission/pending-logout.js";
import { createProfiles, type AdmissionProfiles } from "./admission/profile-issuance.js";
import { createRestore, type AdmissionRestore } from "./admission/profile-restore.js";
import { createUpgrade, type AdmissionUpgrade } from "./admission/ready-upgrade.js";
import { createStopped, type AdmissionStopped } from "./admission/derived-admissions.js";
import { createCopies, verifiedCopy, type AdmissionCopies } from "./admission/verified-copy.js";
import { acquireRecoveryRestore, createIssuers, type AdmissionIssuers } from "./admission/acquisition.js";
import {
  acquireInstallation, assertInstallationLease, prepareStoppedProfileControlUpgrade,
  type AuthorityRestoreInput, type ExistingAuthorityEvidence, type InstallationLease,
  type ProfilePublicationRead, type RuntimeLocator, type RuntimePair,
} from "./installation.js";
import { openStoppedProfileControlUpgrade, type StoppedProfileControlUpgradeAdmission } from "./installation/stopped-control-upgrade.js";
import type { OfflineMaintenanceOperation, RuntimeLifetimeLock, WorkerRuntimeLifetimeLock } from "./lifetime-lock.js";

export { ReadLaneWriteRefusedError } from "./admission/liveness-scope.js";
export { ProfileFlatStoreMigrationError } from "./admission/flat-store.js";
export type { StartupRegistrationProof } from "./admission/profile-registration.js";
export type { IssueAdmission } from "./admission/admission-record.js";
export type StartupPredecessorRepair =(admission: RuntimeAdmission, operation: OfflineMaintenanceOperation) => Promise<unknown>;

const issuanceToken = Symbol("runtime-admission-issuance");
const scopeWriteRefusals: ReadonlyMap<AdmissionScope, string> = new Map<AdmissionScope, string>([
  ...(["profile-maintenance", "profile-settlement", "profile-restore", "profile-pending-logout-inventory"] as const).map(scope => [scope, "profile-settlement-runtime-refused"] as const),
  ["adoption-inspection", "runtime-admission: adoption inspection is read-only"],
  ["adoption-initialization", "runtime-admission: fresh initialization has database-only write authority"],
  ["verified-copy", "runtime-admission: verification is read-only"],
  ["synthetic-verified-copy", "runtime-admission: verification is read-only"],
]);
const inspectionMembers = new Set(["assertLive", "readInstallationContext", "retainSourceClosure", "release"]);
function refuseInspection(): never { throw new Error("profile-control-inspection-read-only"); }

function inspectionFacet<T extends object>(facet: T, allowed: Partial<T> = {}): T {
  return Object.freeze({ ...Object.fromEntries(Object.keys(facet).map(member => [member, refuseInspection])), ...allowed }) as T;
}

function inspectionMachine(self: RuntimeAdmission, inspection: NonNullable<IssueAdmissionInput["inspection"]>): Partial<AdmissionMachine> {
  return {
    acquireOfflineMaintenance() {
      self.assertLive();
      inspection.operation.assertAvailable();
      return inspection.operation;
    },
    maintenanceOperation() {
      self.assertLive();
      return inspection.operation;
    },
    assertFixedProcessLockRoot(workspace, root) {
      self.assertLive();
      inspection.assertFixedProcessLockRoot(workspace, root);
    },
    beginStoppedMachineControlUpgrade(operation) {
      self.assertLive();
      return openStoppedProfileControlUpgrade(inspection.prepareUpgrade(operation), issueStoppedControlInventory);
    },
  };
}

function bindFacets(self: RuntimeAdmission, issue: IssueAdmission, inspection: IssueAdmissionInput["inspection"]): void {
  const bind = <T extends object>(name: string, facet: T, allowed?: Partial<T>): void => {
    Object.defineProperty(self, name, { value: inspection === undefined ? facet : inspectionFacet(facet, allowed) });
  };
  bind("checks", createChecks(self), { assertExclusive: () => self.assertLive() });
  bind("machine", createMachine(self, acquireStoppedProfileControlUpgrade), inspection && inspectionMachine(self, inspection));
  bind("browserRegistry", createBrowserRegistry(self));
  bind("profiles", createProfiles(self, issue));
  bind("restore", createRestore(self, issue));
  bind("upgrade", createUpgrade(self, issue));
  bind("logout", createLogout(self, issue, snapshot => verifiedCopy(self, issue, { path: snapshot.path, expectedSha256: undefined, snapshot })));
  bind("stopped", createStopped(self, issue));
  bind("copies", createCopies(self, issue));
}

export class RuntimeAdmission {
  readonly #r: AdmissionRecord;
  declare readonly checks: AdmissionChecks;
  declare readonly machine: AdmissionMachine;
  declare readonly browserRegistry: AdmissionBrowserRegistry;
  declare readonly profiles: AdmissionProfiles;
  declare readonly logout: AdmissionLogout;
  declare readonly restore: AdmissionRestore;
  declare readonly upgrade: AdmissionUpgrade;
  declare readonly stopped: AdmissionStopped;
  declare readonly copies: AdmissionCopies;

  private constructor(token: typeof issuanceToken, input: IssueAdmissionInput) {
    if (token !== issuanceToken) throw new Error("runtime-admission: unissued capability");
    const { authority, stateRoot, artifactRoot, authorityDatabasePaths, scope, mode, locator,
      binding, profileParent, pendingLogout, readyUpgrade, flatBackup, predecessorBackup,
      predecessorRestore } = input;
    if ((scope === "stopped-control-inspection") !== (input.inspection !== undefined)) refuseInspection();
    this.#r = { authority, stateRoot, artifactRoot, authorityDatabasePaths: new Set(authorityDatabasePaths), scope, mode, released: false,
      sourceFailures: new Set<unknown>(), stoppedControlInventory: undefined, layoutClaim: undefined, readLaneCheckpoint: false, stoppedLogout: undefined,
      profileBinding: binding === undefined ? undefined : Object.freeze({ ...binding }), profileParent, pendingLogout, automaticRestore: undefined, predecessorRestore,
      repairSchemaVersion: undefined, readyUpgrade, protectedSettingsUpgrade: undefined, flatBackup, ...(predecessorBackup === true ? { predecessorBackup } : {}),
      locator: locator === undefined ? undefined : Object.freeze({ ...locator }) };
    bindRecord(this, this.#r);
    bindFacets(this, RuntimeAdmission.#issue, input.inspection);
    if (scope === "read-lane") restrictAdmission(this, READ_LANE_MEMBERS, member => { throw new ReadLaneWriteRefusedError(member); });
    if (scope === "stopped-control-inspection") restrictAdmission(this, inspectionMembers, refuseInspection);
    registerRuntimeAdmission(this);
    Object.freeze(this);
  }

  static readonly #issue = (input: IssueAdmissionInput): RuntimeAdmission =>
    new RuntimeAdmission(issuanceToken, input);

  static readonly issue: AdmissionIssuers = createIssuers(RuntimeAdmission.#issue);

  get locator(): RuntimeLocator {
    this.assertLive();
    if (this.#r.locator === undefined) throw new Error("runtime-admission: synthetic fixture has no installation locator");
    return this.#r.locator;
  }
  assertProfileRuntime(): void {
    if (!(#r in this) || this.#r.released || this.#r.scope !== "profile"
      || this.#r.profileParent === undefined || this.#r.authority.assertProfileRuntime === undefined) this.assertLive();
    if (this.#r.scope === "read-lane") return;
    if (this.#r.scope !== "profile") throw new Error("profile-bound-authority-required");
    assertCurrentProfileAccess(this);
  }
  assertReadable(): void {
    this.assertLive();
    if (this.#r.scope === "stopped-control-inspection") refuseInspection();
    if (this.#r.scope === "read-lane") return;
    if (this.#r.scope === "profile" || this.#r.scope === "profile-initialization") assertCurrentProfileAccess(this);
    if (this.#r.scope === "profile-upgrade") this.machine.assertOfflineMaintenance(this.machine.maintenanceOperation());
  }
  get profileBinding(): ProfileDatabaseBinding {
    this.assertLive();
    if (this.#r.profileBinding === undefined) throw new Error("profile-bound-authority-required");
    return this.#r.profileBinding;
  }
  readProfileRegistry(): ProfileRegistryDocument {
    if (!(#r in this) || this.#r.released) throw new Error("runtime-admission: missing or released admission");
    if (this.#r.scope !== "installation") {
      this.assertLive();
      throw new Error("profile-machine-authority-required");
    }
    return (this.#r.authority as InstallationLease).readProfileRegistry();
  }
  get stateRoot(): string { this.assertLive(); return this.#r.stateRoot; }
  get artifactRoot(): string { this.assertLive(); return this.#r.artifactRoot; }
  get lifetime(): RuntimeLifetimeLock | WorkerRuntimeLifetimeLock {
    requireRuntimeAdmission(this);
    if (this.#r.profileParent !== undefined) return this.#r.profileParent.lifetime;
    if (this.#r.scope !== "installation") throw new Error("runtime-lifetime-installation-required");
    const lifetime = (this.#r.authority as InstallationLease).lifetime;
    lifetime.assertHeld();
    return lifetime;
  }
  readInstallationContext(): Readonly<{ workspace: string; locator: RuntimeLocator }> | undefined {
    this.assertLive();
    if (this.#r.scope === "synthetic") return undefined;
    if (this.#r.scope === "stopped-control-inspection") return this.#r.authority.readInstallationContext?.();
    if ((this.#r.readyUpgrade !== undefined || this.#r.flatBackup !== undefined) && this.#r.profileParent !== undefined) return this.#r.profileParent.readInstallationContext();
    if (["profile-layout", "stopped-incomplete-profile-inventory", "stopped-control-inventory", "profile-restore", "stopped-staged", "stopped-projection", "synthetic-stopped-staged"].includes(this.#r.scope)) {
      if (this.#r.authority.readInstallationContext === undefined) throw new Error("runtime-admission: staged installation context unavailable");
      return this.#r.authority.readInstallationContext();
    }
    if (["profile-maintenance", "profile", "profile-initialization", "profile-upgrade", "profile-settlement", "profile-pending-logout-inventory"].includes(this.#r.scope)) {
      if (this.#r.authority.readInstallationContext === undefined) throw new Error("profile-parent-context-unavailable");
      return this.#r.authority.readInstallationContext();
    }
    if (this.#r.scope !== "installation") throw new Error("runtime-admission: installation context authority required");
    const lease = this.#r.authority as InstallationLease;
    assertInstallationLease(lease);
    return lease.readInstallationContext();
  }
  assertLive(publication?: ProfilePublicationRead): void {
    if (!(#r in this) || this.#r.released) throw new Error("runtime-admission: missing or released admission");
    this.#r.authority.assertHeld(publication);
  }
  assertWritable(): void {
    this.assertLive();
    if (this.#r.scope === "stopped-control-inspection") refuseInspection();
    if (this.#r.scope === "profile-layout") throw new Error("fixed-layout-runtime-refused");
    if (this.#r.flatBackup !== undefined) throw new Error("flat-backup-runtime-refused");
    if (this.#r.scope === "stopped-control-inventory" || this.#r.scope === "stopped-incomplete-profile-inventory") throw new Error("profile-control-upgrade-write-refused");
    if (this.#r.readyUpgrade !== undefined || this.#r.scope === "profile-upgrade") throw new Error("profile-stopped-upgrade-runtime-refused");
    const refusal = scopeWriteRefusals.get(this.#r.scope);
    if (refusal !== undefined) throw new Error(refusal);
    if (this.#r.scope === "profile" || this.#r.scope === "profile-initialization") assertCurrentProfileAccess(this);
    if (this.#r.scope === "profile-initialization") assertCanonicalProfileBinding(join(this.#r.stateRoot, "state.db"), this.profileBinding);
  }
  retainSourceClosure(error: unknown): void {
    if (!rememberUnprovedSourceClosure(this.#r.sourceFailures, error)) return;
    retainUnprovedSourceOwners(error, { admission: this });
    if (this.#r.profileParent !== undefined) this.#r.profileParent.retainSourceClosure(error);
    else if (this.#r.scope === "installation") {
      (this.#r.authority as InstallationLease).retainSourceClosure(error);
    } else this.#r.authority.retainSourceClosure?.(error);
  }
  release(): void {
    assertSourceClosuresProved(this.#r.sourceFailures);
    if (this.#r.released) return;
    const restore = this.#r.scope === "installation" ? stoppedMaintenanceRestores.get(this.#r.authority as InstallationLease) : undefined;
    if (restore !== undefined) {
      try { restore.release(); }
      catch (error) {
        const failure = retainAuthoritySourceClosure([error], { restore, admission: this });
        this.retainSourceClosure(failure); throw failure;
      }
    }
    try { this.#r.authority.release(); }
    catch (error) { this.retainSourceClosure(error); throw error; }
    this.#r.released = true;
    if (restore !== undefined) stoppedMaintenanceRestores.delete(this.#r.authority as InstallationLease);
  }
}
Object.freeze(RuntimeAdmission.prototype);

export type { StoppedProfileControlUpgradeAdmission };

const issueStoppedControlInventory = RuntimeAdmission.issue.forStoppedControlInventory;

export function acquireStoppedProfileControlUpgrade(workspacePath: string, restore: OfflineMaintenanceOperation, lifetime: RuntimeLifetimeLock, heldLease?: InstallationLease): StoppedProfileControlUpgradeAdmission {
  return openStoppedProfileControlUpgrade(prepareStoppedProfileControlUpgrade(workspacePath, restore, lifetime, heldLease), issueStoppedControlInventory);
}

function restrictAdmission(admission: RuntimeAdmission, allowed: ReadonlySet<string>, refuse: (member: string) => never): void {
  for (const [member, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(RuntimeAdmission.prototype))) {
    if (member === "constructor" || allowed.has(member)) continue;
    const denied = () => refuse(member);
    Object.defineProperty(admission, member, descriptor.get === undefined && descriptor.set === undefined ? { value: denied } : { get: denied, set: denied });
  }
}

export function acquireSharedRuntimeAdmission(workspace: string, lifetime: RuntimeLifetimeLock | WorkerRuntimeLifetimeLock): RuntimeAdmission {
  return RuntimeAdmission.issue.fromInstallationLease(acquireInstallation(workspace, "shared", lifetime));
}

export function acquireExclusiveRuntimeAdmission(workspace: string, lifetime: RuntimeLifetimeLock): RuntimeAdmission {
  return RuntimeAdmission.issue.fromInstallationLease(acquireInstallation(workspace, "exclusive", lifetime));
}

export function acquireInitialRuntimeAdmission(workspace: string, lifetime: RuntimeLifetimeLock,
  verifyExisting: (pair: RuntimePair, inspection: RuntimeAdmission) => ExistingAuthorityEvidence,
  initializeFresh: (pair: RuntimePair, initialization: RuntimeAdmission) => void): RuntimeAdmission {
  return RuntimeAdmission.issue.acquireInitial(workspace, lifetime, verifyExisting, initializeFresh);
}

export function acquireRecoveryRuntimeRestore(workspace: string, lifetime: RuntimeLifetimeLock, operationId: string,
  restore: OfflineMaintenanceOperation): Readonly<{ admission: RuntimeAdmission; input: AuthorityRestoreInput }> {
  return acquireRecoveryRestore(RuntimeAdmission.issue, { workspace, lifetime, operationId, restore });
}
