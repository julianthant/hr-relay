import { fileStatus } from "../file-identity.js";
import { existsSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { type ProfileDatabaseBinding, type ProfileRegistryDocument } from "../../../models/profiles/profile.js";
import { rebuildRuntimeIsolation } from "../../app/config/runtime-isolation.js";
import { requireFixedLayoutProfileClaim, type FixedLayoutProfileClaim } from "../maintenance/fixed-layout.js";
import { privatePathRejects } from "../private-path.js";
import { assertSourceClosuresProved, AuthoritySourceClosureUnprovedError, hasUnprovedSourceClosure, rememberUnprovedSourceClosure, retainAuthoritySourceClosure, retainUnprovedSourceOwners } from "../source-closure.js";
import { assertCanonicalProfileBinding } from "../sqlite/profile-local-databases.js";
import { registerRuntimeAdmission, requireRuntimeAdmission } from "./admission-identity.js";
import { assertCurrentProfileAccess, READ_LANE_MEMBERS, ReadLaneWriteRefusedError } from "./admission/liveness-scope.js";
import { assertSyntheticDirectory, createChecks, type AdmissionChecks } from "./admission/path-checks.js";
import { bindRecord, type AdmissionAuthority, type AdmissionRecord, type AdmissionScope, type IssueAdmissionInput, type ReadyProfileUpgrade } from "./admission/admission-record.js";
import { createBrowserRegistry, type AdmissionBrowserRegistry } from "./admission/browser-registry.js";
import { createMachine, stoppedMaintenanceRestores, type AdmissionMachine } from "./admission/machine-lease.js";
import { createLogout, type AdmissionLogout } from "./admission/pending-logout.js";
import { createProfiles, type AdmissionProfiles } from "./admission/profile-issuance.js";
import { createRestore, type AdmissionRestore } from "./admission/profile-restore.js";
import { createUpgrade, type AdmissionUpgrade } from "./admission/ready-upgrade.js";
import { createStopped, type AdmissionStopped } from "./admission/derived-admissions.js";
import { createCopies, verifiedCopy, type AdmissionCopies } from "./admission/verified-copy.js";
import { acquireInstallation, assertInstallationLease, assertStoppedMachineMaintenance, requireStoppedControlProfileInventory, type AuthorityRestoreInput, type ExistingAuthorityEvidence, type FreshInitializationWitness, type InstallationLease, type ProfilePublicationRead, type RuntimeLocator, type RuntimePair, type StoppedControlProfileInventory } from "./installation.js";
import { RuntimeLifetimeLock, WorkerRuntimeLifetimeLock, type OfflineMaintenanceOperation } from "./lifetime-lock.js";

export { ReadLaneWriteRefusedError } from "./admission/liveness-scope.js";
export { ProfileFlatStoreMigrationError } from "./admission/flat-store.js";
export type { StartupRegistrationProof } from "./admission/profile-registration.js";

const issuanceToken = Symbol("runtime-admission-issuance");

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

  private constructor(token: typeof issuanceToken, authority: AdmissionAuthority, stateRoot: string, artifactRoot: string,
    authorityDatabasePaths: readonly string[],
    scope: AdmissionScope,
    mode: "shared" | "exclusive" | "synthetic", locator?: RuntimeLocator, binding?: ProfileDatabaseBinding, profileParent?: RuntimeAdmission,
    pendingLogout?: Readonly<{ owner: RuntimeAdmission; operation: string; copyPath?: string }>, readyUpgrade?: ReadyProfileUpgrade, flatBackup?: Readonly<{ sourcePath: string; processLockRoot: string }>) {
    if (token !== issuanceToken) throw new Error("runtime-admission: unissued capability");
    this.#r = { authority, stateRoot, artifactRoot, authorityDatabasePaths: new Set(authorityDatabasePaths), scope, mode, released: false,
      sourceFailures: new Set<unknown>(), stoppedControlInventory: undefined, layoutClaim: undefined, readLaneCheckpoint: false, stoppedLogout: undefined,
      profileBinding: binding === undefined ? undefined : Object.freeze({ ...binding }), profileParent, pendingLogout, automaticRestore: undefined,
      repairSchemaVersion: undefined, readyUpgrade, protectedSettingsUpgrade: undefined, flatBackup,
      locator: locator === undefined ? undefined : Object.freeze({ ...locator }) };
    bindRecord(this, this.#r);
    Object.defineProperty(this, "checks", { value: createChecks(this) });
    Object.defineProperty(this, "machine", { value: createMachine(this) });
    Object.defineProperty(this, "browserRegistry", { value: createBrowserRegistry(this) });
    Object.defineProperty(this, "profiles", { value: createProfiles(this, RuntimeAdmission.#issue) });
    Object.defineProperty(this, "restore", { value: createRestore(this, RuntimeAdmission.#issue) });
    Object.defineProperty(this, "upgrade", { value: createUpgrade(this, RuntimeAdmission.#issue) });
    Object.defineProperty(this, "logout", { value: createLogout(this, RuntimeAdmission.#issue, snapshot => verifiedCopy(this, RuntimeAdmission.#issue, { path: snapshot.path, expectedSha256: undefined, snapshot })) });
    Object.defineProperty(this, "stopped", { value: createStopped(this, RuntimeAdmission.#issue) });
    Object.defineProperty(this, "copies", { value: createCopies(this, RuntimeAdmission.#issue) });
    if (scope === "read-lane") {
      for (const [member, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(RuntimeAdmission.prototype))) {
        if (member === "constructor" || READ_LANE_MEMBERS.has(member)) continue;
        const refuse = () => { throw new ReadLaneWriteRefusedError(member); };
        Object.defineProperty(this, member, descriptor.get === undefined && descriptor.set === undefined ? { value: refuse } : { get: refuse, set: refuse });
      }
    }
    registerRuntimeAdmission(this);
    Object.freeze(this);
  }

  static readonly #issue = (input: IssueAdmissionInput): RuntimeAdmission =>
    new RuntimeAdmission(issuanceToken, input.authority, input.stateRoot, input.artifactRoot, input.authorityDatabasePaths,
      input.scope, input.mode, input.locator, input.binding, input.profileParent, input.pendingLogout, input.readyUpgrade, input.flatBackup);

  static forReadLane(input: Readonly<{ stateRoot: string; path: string; binding: ProfileDatabaseBinding; assertSource: () => void; checkpoint: boolean }>): RuntimeAdmission {
    if (!isAbsolute(input.stateRoot) || resolve(input.path) !== join(resolve(input.stateRoot), "state.db")) throw new Error("read-lane-path-refused");
    const authority: AdmissionAuthority = { assertHeld: input.assertSource, assertProfileRuntime: input.assertSource, release() {} };
    const admission = new RuntimeAdmission(issuanceToken, authority, input.stateRoot, input.stateRoot, [resolve(input.path)], "read-lane", "shared", undefined, input.binding);
    admission.#r.readLaneCheckpoint = input.checkpoint;
    return admission;
  }

  static forFixedLayoutProfile(machine: RuntimeAdmission, claim: FixedLayoutProfileClaim): RuntimeAdmission {
    const source = requireFixedLayoutProfileClaim(claim, machine);
    const admission = new RuntimeAdmission(issuanceToken, { assertHeld: source.assertHeld,
      readInstallationContext: () => machine.readInstallationContext(), release() {} },
      source.stateRoot, source.artifactRoot, [join(source.stateRoot, "state.db")], "profile-layout", "exclusive",
      machine.locator, source.binding, machine);
    admission.#r.layoutClaim = claim;
    return admission;
  }

  get locator(): RuntimeLocator {
    this.assertLive();
    if (this.#r.locator === undefined) throw new Error("runtime-admission: synthetic fixture has no installation locator");
    return this.#r.locator;
  }
  assertProfileRuntime(): void {
    this.assertLive();
    if (this.#r.scope === "read-lane") return;
    this.#assertProfileRuntime();
  }
  observeDashboardReadCustody(path: string): (() => boolean) | undefined {
    if (this.#r.scope !== "profile" || path !== join(this.#r.stateRoot, "state.db")) throw new Error("profile-database-open-source-changed");
    if (process.platform === "win32") return undefined;
    const parent = this.#r.profileParent;
    if (parent === undefined) return undefined;
    const unchanged = this.#r.authority.observeDashboardReadCustody?.(path);
    if (unchanged === undefined) return undefined;
    const lifetime = parent.lifetime;
    return () => {
      if (this.#r.released || parent.#r.released) throw new Error("runtime-admission: missing or released admission");
      lifetime.assertRuntimeAvailable();
      return unchanged();
    };
  }
  #assertProfileRuntime(): void {
    if (this.#r.scope !== "profile") throw new Error("profile-bound-authority-required");
    assertCurrentProfileAccess(this);
  }
  assertReadable(): void {
    this.assertLive();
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
    if ((this.#r.readyUpgrade !== undefined || this.#r.flatBackup !== undefined) && this.#r.profileParent !== undefined) return this.#r.profileParent.readInstallationContext();
    if (this.#r.scope === "profile-layout" || this.#r.scope === "stopped-incomplete-profile-inventory" || this.#r.scope === "stopped-control-inventory" || this.#r.scope === "profile-restore" || this.#r.scope === "stopped-staged" || this.#r.scope === "stopped-projection" || this.#r.scope === "synthetic-stopped-staged") {
      if (this.#r.authority.readInstallationContext === undefined) throw new Error("runtime-admission: staged installation context unavailable");
      return this.#r.authority.readInstallationContext();
    }
    if (this.#r.scope === "profile-maintenance" || this.#r.scope === "profile" || this.#r.scope === "profile-initialization" || this.#r.scope === "profile-upgrade" || this.#r.scope === "profile-settlement"
      || this.#r.scope === "profile-pending-logout-inventory") {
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
    if (this.#r.scope === "profile-layout") throw new Error("fixed-layout-runtime-refused");
    if (this.#r.flatBackup !== undefined) throw new Error("flat-backup-runtime-refused");
    if (this.#r.scope === "stopped-control-inventory" || this.#r.scope === "stopped-incomplete-profile-inventory") throw new Error("profile-control-upgrade-write-refused");
    if (this.#r.readyUpgrade !== undefined || this.#r.scope === "profile-upgrade") throw new Error("profile-stopped-upgrade-runtime-refused");
    if (this.#r.scope === "profile-maintenance" || this.#r.scope === "profile-settlement" || this.#r.scope === "profile-restore" || this.#r.scope === "profile-pending-logout-inventory") throw new Error("profile-settlement-runtime-refused");
    if (this.#r.scope === "profile" || this.#r.scope === "profile-initialization") assertCurrentProfileAccess(this);
    if (this.#r.scope === "profile-initialization") assertCanonicalProfileBinding(join(this.#r.stateRoot, "state.db"), this.profileBinding);
    if (this.#r.scope === "adoption-inspection") throw new Error("runtime-admission: adoption inspection is read-only");
    if (this.#r.scope === "adoption-initialization") throw new Error("runtime-admission: fresh initialization has database-only write authority");
    if (this.#r.scope === "verified-copy" || this.#r.scope === "synthetic-verified-copy"
     ) throw new Error("runtime-admission: verification is read-only");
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
  static forStoppedControlInventory(value: StoppedControlProfileInventory): RuntimeAdmission {
    const issued = requireStoppedControlProfileInventory(value);
    const admission = new RuntimeAdmission(issuanceToken, { assertHeld: issued.assertHeld, readInstallationContext: issued.readInstallationContext, retainSourceClosure: issued.retainSourceClosure, release() {} },
      issued.stateRoot, issued.artifactRoot, [join(issued.stateRoot, "state.db")], "stopped-control-inventory", "exclusive", issued.locator, issued.binding);
    admission.#r.stoppedControlInventory = { claim: value, source: issued };
    return admission;
  }
  static fromInstallationLease(lease: InstallationLease): RuntimeAdmission {
    assertInstallationLease(lease);
    const { stateRoot, artifactRoot } = lease.locator;
    return new RuntimeAdmission(issuanceToken, lease, stateRoot, artifactRoot,
      [join(stateRoot, "state.db")], "installation", lease.mode, lease.locator);
  }
  static acquireStoppedMachineControlMaintenance(workspace: string, lifetime: RuntimeLifetimeLock): RuntimeAdmission {
    if (!(lifetime instanceof RuntimeLifetimeLock)) throw new Error("runtime-lifetime-required");
    lifetime.assertHeld();
    const canonical = realpathSync(workspace);
    lifetime.assertExclusiveWorkspaceTarget(canonical);
    const restore = lifetime.beginOfflineMaintenance(canonical);
    let lease: InstallationLease | undefined;
    try {
      lease = acquireInstallation(canonical, "exclusive", lifetime, { stoppedControlForward: true, offlineOperation: restore });
      assertStoppedMachineMaintenance(lease, restore);
    } catch (error) {
      if (error instanceof AuthoritySourceClosureUnprovedError) throw retainAuthoritySourceClosure([error], { restore, admission: lease });
      try { restore.release(); }
      catch (cleanup) { throw retainAuthoritySourceClosure([error, cleanup], { restore, admission: lease }); }
      try { lease?.release(); }
      catch (cleanup) { throw retainAuthoritySourceClosure([error, cleanup], { restore, admission: lease }); }
      throw error;
    }
    stoppedMaintenanceRestores.set(lease, restore);
    return RuntimeAdmission.fromInstallationLease(lease);
  }
  static acquireDashboard(workspace: string, mode: "shared" | "exclusive", lifetime: RuntimeLifetimeLock): RuntimeAdmission {
    if (!(lifetime instanceof RuntimeLifetimeLock)) throw new Error("runtime-lifetime-required");
    lifetime.assertHeld();
    const canonical = realpathSync(workspace);
    if (!existsSync(join(canonical, ".tracker", "control", "installation.json"))) return RuntimeAdmission.acquireMachine(canonical, mode, lifetime);
    const lease = mode === "exclusive" ? acquireInstallation(canonical, "exclusive", lifetime) : acquireInstallation(canonical, "shared", lifetime);
    try { lease.requiresFlatStoreMigration(); return RuntimeAdmission.fromInstallationLease(lease); }
    catch (error) {
      if (error instanceof AuthoritySourceClosureUnprovedError) throw retainAuthoritySourceClosure([error], { admission: lease });
      try { lease.release(); }
      catch (cleanup) { throw retainAuthoritySourceClosure([error, cleanup], { admission: lease }); }
      throw error;
    }
  }
  static acquireWorker(workspace: string, lifetime: WorkerRuntimeLifetimeLock): RuntimeAdmission {
    if (!(lifetime instanceof WorkerRuntimeLifetimeLock)) throw new Error("runtime-lifetime-required");
    lifetime.assertHeld();
    const canonical = realpathSync(workspace);
    return RuntimeAdmission.fromInstallationLease(acquireInstallation(canonical, "shared", lifetime, { machine: true, readonlyControl: true }));
  }
  static acquireMachine(workspace: string, mode: "shared" | "exclusive", lifetime: RuntimeLifetimeLock): RuntimeAdmission {
    if (!(lifetime instanceof RuntimeLifetimeLock)) throw new Error("runtime-lifetime-required");
    lifetime.assertHeld();
    const canonical = realpathSync(workspace);
    const control = join(canonical, ".tracker/control/installation.json");
    if (fileStatus(control, true) === undefined) {
      const lease = acquireInstallation(canonical, "exclusive", lifetime, { machine: true, defaultPair: {
        stateRoot: resolve(canonical, rebuildRuntimeIsolation.stateRoot), artifactRoot: resolve(canonical, rebuildRuntimeIsolation.artifactRoot),
      } });
      if (mode === "exclusive") return RuntimeAdmission.fromInstallationLease(lease);
      lease.release();
    }
    const lease = mode === "exclusive" ? acquireInstallation(canonical, "exclusive", lifetime, { machine: true })
      : acquireInstallation(canonical, "shared", lifetime, { machine: true });
    return RuntimeAdmission.fromInstallationLease(lease);
  }

  static acquireInitial(workspace: string, lifetime: RuntimeLifetimeLock,
    verifyExisting: (pair: RuntimePair, inspection: RuntimeAdmission) => ExistingAuthorityEvidence,
    initializeFresh: (pair: RuntimePair, initialization: RuntimeAdmission) => void): RuntimeAdmission {
    if (!(lifetime instanceof RuntimeLifetimeLock)) throw new Error("runtime-lifetime-required");
    lifetime.assertHeld();
    const canonical = realpathSync(workspace);
    const defaults = Object.freeze({
      stateRoot: resolve(canonical, rebuildRuntimeIsolation.stateRoot),
      artifactRoot: resolve(canonical, rebuildRuntimeIsolation.artifactRoot),
    });
    const lease = acquireInstallation(canonical, "exclusive", lifetime, {
      defaultPair: defaults,
      verifyExisting: (pair) => {
        const inspection = new RuntimeAdmission(issuanceToken, { assertHeld: () => lifetime.assertWorkspace(canonical), release() {} }, pair.stateRoot, pair.artifactRoot,
          [join(pair.stateRoot, "state.db")], "adoption-inspection", "exclusive");
        try { return verifyExisting(pair, inspection); }
        finally { inspection.release(); }
      },
      initializeFresh: (witness: FreshInitializationWitness) => {
        const initialization = new RuntimeAdmission(issuanceToken,
          { assertHeld: () => witness.assertHeld(), release() {} }, witness.pair.stateRoot, witness.pair.artifactRoot,
          [join(witness.pair.stateRoot, "state.db")],
          "adoption-initialization", "exclusive");
        try {
          const completed: unknown = initializeFresh(witness.pair, initialization);
          if (completed !== undefined) throw new Error("runtime-admission: fresh initialization must complete synchronously");
        }
        finally { initialization.release(); }
      },
    });
    return RuntimeAdmission.fromInstallationLease(lease);
  }

  static syntheticFixture(databasePath: string): RuntimeAdmission {
    if (databasePath !== ":memory:") {
      assertSyntheticDirectory(dirname(databasePath));
      const file = fileStatus(databasePath, true);
      if (file !== undefined && (!file.isFile() || file.isSymbolicLink() || (file.nlink !== 1 && file.nlink !== 1n)
        || privatePathRejects(databasePath, file, "group-write"))) {
        throw new Error("runtime-admission: unsafe synthetic fixture database");
      }
      const components = databasePath.split(/[\\/]/u);
      if (components.some((part, index) => part === ".tracker" && components[index + 1] === "control")) {
        throw new Error("runtime-admission: fixture overlaps installation control");
      }
      for (const forbidden of [".runtime-owner.json", ".runtime-source-fence.json"]) {
        if (components.includes(forbidden)) throw new Error("runtime-admission: fixture overlaps installation control");
      }
    }
    const stateRoot = databasePath === ":memory:" ? ":memory:" : dirname(databasePath);
    const artifactRoot = databasePath === ":memory:" ? ":memory:" : join(stateRoot, "artifacts");
    const authority: AdmissionAuthority = { assertHeld() {}, release() {} };
    return new RuntimeAdmission(issuanceToken, authority, stateRoot, artifactRoot,
      [databasePath], "synthetic", "synthetic");
  }

  static syntheticRoots(stateRoot: string, artifactRoot: string): RuntimeAdmission {
    assertSyntheticDirectory(stateRoot);
    assertSyntheticDirectory(artifactRoot);
    const authority: AdmissionAuthority = { assertHeld() {}, release() {} };
    return new RuntimeAdmission(issuanceToken, authority, stateRoot, artifactRoot,
      [join(stateRoot, "state.db")], "synthetic", "synthetic");
  }
}
Object.freeze(RuntimeAdmission.prototype);

export function acquireSharedRuntimeAdmission(workspace: string, lifetime: RuntimeLifetimeLock | WorkerRuntimeLifetimeLock): RuntimeAdmission {
  return RuntimeAdmission.fromInstallationLease(acquireInstallation(workspace, "shared", lifetime));
}

export function acquireExclusiveRuntimeAdmission(workspace: string, lifetime: RuntimeLifetimeLock): RuntimeAdmission {
  return RuntimeAdmission.fromInstallationLease(acquireInstallation(workspace, "exclusive", lifetime));
}

export function acquireInitialRuntimeAdmission(workspace: string, lifetime: RuntimeLifetimeLock,
  verifyExisting: (pair: RuntimePair, inspection: RuntimeAdmission) => ExistingAuthorityEvidence,
  initializeFresh: (pair: RuntimePair, initialization: RuntimeAdmission) => void): RuntimeAdmission {
  return RuntimeAdmission.acquireInitial(workspace, lifetime, verifyExisting, initializeFresh);
}

export function acquireRecoveryRuntimeRestore(workspace: string, lifetime: RuntimeLifetimeLock, operationId: string,
  restore: OfflineMaintenanceOperation): Readonly<{ admission: RuntimeAdmission; input: AuthorityRestoreInput }> {
  const lease = acquireInstallation(workspace, "exclusive", lifetime, { offlineOperation: restore, recoverAuthorityRestore: { operationId, restoreAdmission: restore } });
  try {
    const admission = RuntimeAdmission.fromInstallationLease(lease);
    return Object.freeze({ admission: admission.restore.resumeProfileAuthorityRestore(operationId, restore), input: lease.readAuthorityRestore(operationId) });
  } catch (error) {
    if (hasUnprovedSourceClosure(error)) throw retainAuthoritySourceClosure([error], { admission: lease, restore });
    try { restore.release(); lease.release(); }
    catch (cleanup) { throw retainAuthoritySourceClosure([error, cleanup], { admission: lease, restore }); }
    throw error;
  }
}
