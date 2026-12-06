import { fileStatus } from "../file-identity.js";
import { assertMaintenanceCustodyAvailable } from "../maintenance/custody-availability.js";
import { randomUUID } from "node:crypto";
import { existsSync,realpathSync,type Stats,type BigIntStats } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import { ProfileVerifierDocumentSchema, SignUpOperationSchema, type ProfileDatabaseBinding, type ProfileRegistryDocument, type SignUpOperation } from "../../../models/profiles/profile.js";
import { systemClock,type Clock } from "../../../rules/time/clock.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { rebuildRuntimeIsolation } from "../../app/config/runtime-isolation.js";
import { captureStoppedIncompleteCredentials } from "../configuration/canonical-credential-store.js";
import { fileIdentityObservation,privateFileNumber,noSymlinkAncestry,readPrivateFile,unpublishedDraftAbortMembership,type DirectoryIdentity } from "../configuration/credential-safe-file.js";
import { authenticateDocument } from "../configuration/credential-store.js";
import { emailKey,passwordMatches } from "../configuration/synthetic-verifier.js";
import { PROFILE_LOG_FILES } from "../events/log-mutations.js";
import { profileAuthorityFileWitnesses } from "../maintenance/existing-data-backup-files.js";
import { requireFixedLayoutProfileClaim,type FixedLayoutActivation,type FixedLayoutProfileClaim } from "../maintenance/fixed-layout.js";
import type { ProfileBrowserClosure } from "../maintenance/profile-inventory.js";
import { privatePathRejects } from "../private-path.js";
import { assertSourceClosuresProved,AuthoritySourceClosureUnprovedError,hasUnprovedSourceClosure,rememberUnprovedSourceClosure,retainAuthoritySourceClosure,retainUnprovedSourceOwners } from "../source-closure.js";
import { assertCanonicalProfileBinding, assertExistingLogPair, assertProfileRestoreDatabaseBinding } from "../sqlite/profile-local-databases.js";
import { createReadonlyAuthoritySnapshot } from "../sqlite/readonly-authority-snapshot.js";
import { registerRuntimeAdmission,requireRuntimeAdmission } from "./admission-identity.js";
import { assertCurrentProfileAccess,READ_LANE_MEMBERS,ReadLaneWriteRefusedError } from "./admission/liveness-scope.js";
import { assertSyntheticDirectory, createChecks, stoppedControlBackupPath, type AdmissionChecks } from "./admission/path-checks.js";
import { bindRecord, within, type AdmissionAuthority, type AdmissionRecord, type AdmissionScope, type IssueAdmissionInput, type ReadyProfileUpgrade } from "./admission/admission-record.js";
import { createBrowserRegistry, type AdmissionBrowserRegistry } from "./admission/browser-registry.js";
import { createMachine, stoppedMachineMaintenance, stoppedMaintenanceRestores, type AdmissionMachine } from "./admission/machine-lease.js";
import { createLogout, type AdmissionLogout } from "./admission/pending-logout.js";
import { createProfiles, type AdmissionProfiles } from "./admission/profile-issuance.js";
import { createRestore, type AdmissionRestore } from "./admission/profile-restore.js";
import { createUpgrade, type AdmissionUpgrade } from "./admission/ready-upgrade.js";
import { prepareVerifiedReadOnlyCopy } from "./copy-verifier.js";
import { acquireInstallation,assertInstallationLease,assertStoppedMachineMaintenance,requireStoppedControlProfileInventory,type AuthorityRestoreInput,type ExistingAuthorityEvidence,type FreshInitializationWitness,type InstallationLease,type ProfilePublicationRead,type RuntimeLocator,type RuntimePair,type StoppedControlProfileInventory } from "./installation.js";
import { RuntimeLifetimeLock,WorkerRuntimeLifetimeLock,type OfflineMaintenanceOperation } from "./lifetime-lock.js";
import { assertOfflineMaintenanceForProcessRoot } from "./process-root.js";

export { ReadLaneWriteRefusedError } from "./admission/liveness-scope.js";
export type { StartupRegistrationProof } from "./admission/profile-registration.js";

export class ProfileFlatStoreMigrationError extends Error {
  readonly code = "PROFILE_FLAT_STORE_MIGRATION_FAILED";
  constructor(cause: unknown) { super(ERROR_CATALOG.PROFILE_FLAT_STORE_MIGRATION_FAILED.text, { cause }); this.name = "ProfileFlatStoreMigrationError"; }
}

const issuanceToken = Symbol("runtime-admission-issuance");

/** A lifetime-bound, path-specific authority to open this installation's physical storage. */
export class RuntimeAdmission {
  readonly #r: AdmissionRecord;
  declare readonly checks: AdmissionChecks;
  declare readonly machine: AdmissionMachine;
  declare readonly browserRegistry: AdmissionBrowserRegistry;
  declare readonly profiles: AdmissionProfiles;
  declare readonly logout: AdmissionLogout;
  declare readonly restore: AdmissionRestore;
  declare readonly upgrade: AdmissionUpgrade;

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
    Object.defineProperty(this, "logout", { value: createLogout(this, RuntimeAdmission.#issue, snapshot => this.#verifiedReadOnlyCopy(snapshot.path, undefined, snapshot)) });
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

  /** A worker thread's read-only authority over one profile store, issued from a start record its host already admitted. */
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
  fixedLayoutActivation(): FixedLayoutActivation {
    this.assertLive();
    if (this.#r.scope !== "profile-layout" || this.#r.layoutClaim === undefined || this.#r.profileParent === undefined) throw new Error("fixed-layout-admission-required");
    return requireFixedLayoutProfileClaim(this.#r.layoutClaim, this.#r.profileParent).activation;
  }
  assertFixedLayoutDatabase(path: string): void {
    this.assertLive();
    if (this.#r.scope !== "profile-layout" || this.#r.layoutClaim === undefined || this.#r.profileParent === undefined) throw new Error("fixed-layout-admission-required");
    const source = requireFixedLayoutProfileClaim(this.#r.layoutClaim, this.#r.profileParent);
    if (path !== join(source.stateRoot, "state.db") || this.#r.stateRoot !== source.stateRoot) throw new Error("fixed-layout-database-path-refused");
  }

  get locator(): RuntimeLocator {
    this.assertLive();
    if (this.#r.locator === undefined) throw new Error("runtime-admission: synthetic fixture has no installation locator");
    return this.#r.locator;
  }
  assertReleasedProfileInitialization(machine: RuntimeAdmission): void {
    machine.assertWritable();
    if (!this.#r.released || this.#r.scope !== "profile-initialization" || this.#r.profileParent !== machine) throw new Error("profile-draft-closure-unproved");
  }
  assertProfileRuntime(): void {
    this.assertLive();
    if (this.#r.scope === "read-lane") return;
    this.#assertProfileRuntime();
  }
  observeDashboardReadCustody(path: string): (() => boolean) | undefined {
    if (this.#r.scope !== "profile" || path !== join(this.#r.stateRoot, "state.db")) throw new Error("profile-database-open-source-changed");
    // Windows access checks use native ACLs and reparse checks beyond lstat metadata.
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
  assertProfileRestoreOwner(path: string): void {
    this.checks.assertExclusive();
    if (this.#r.scope !== "profile" && this.#r.scope !== "profile-maintenance") throw new Error("profile-bound-authority-required");
    if (resolve(path) !== join(this.#r.stateRoot, "state.db")) throw new Error("profile-restore-authority-path-refused");
    this.checks.assertStateRoot(path);
  }
  assertStoppedProfile(operation: OfflineMaintenanceOperation): void {
    this.checks.assertExclusive();
    if (this.#r.scope !== "profile" && this.#r.scope !== "profile-maintenance") throw new Error("profile-bound-authority-required");
    this.machine.assertOfflineMaintenance(operation);
    if (this.#r.authority.assertProfileRuntime === undefined) throw new Error("profile-runtime-authority-unavailable");
    this.#r.authority.assertProfileRuntime();
  }
  forStoppedMaintenance(operation: OfflineMaintenanceOperation): RuntimeAdmission {
    this.machine.assertOfflineMaintenance(operation);
    if (this.#r.scope === "profile-maintenance" || this.#r.scope === "profile-upgrade"
      || this.#r.readyUpgrade !== undefined || this.#r.flatBackup !== undefined) return this;
    this.checks.assertExclusive();
    if (this.#r.scope === "profile-initialization") {
      if (this.#r.authority.assertProfileRuntime === undefined) throw new Error("profile-runtime-authority-unavailable");
      this.#r.authority.assertProfileRuntime();
    } else this.assertStoppedProfile(operation);
    return new RuntimeAdmission(issuanceToken, { ...this.#r.authority,
      assertHeld: () => {
        this.assertLive(); this.machine.assertOfflineMaintenance(operation);
        if (this.#r.scope === "profile-initialization") this.#r.authority.assertProfileRuntime?.();
      }, release() {} },
      this.#r.stateRoot, this.#r.artifactRoot, [join(this.#r.stateRoot, "state.db")], this.#r.scope === "profile-initialization" ? "profile-upgrade" : "profile-maintenance", "exclusive",
      this.#r.locator, this.profileBinding, this.#r.profileParent);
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
  stoppedRestoreProjection(path: string, restore: OfflineMaintenanceOperation): RuntimeAdmission {
    this.assertStoppedProfile(restore);
    if (!isAbsolute(path) || resolve(path) !== path || dirname(path) !== this.#r.stateRoot
      || !/^\.restore-[0-9a-f-]{36}\.sqlite\.tmp$/u.test(path.slice(this.#r.stateRoot.length + 1))) throw new Error("profile-restore-projection-path-refused");
    const context = this.readInstallationContext();
    if (context === undefined) throw new Error("profile-restore-projection-parent-required");
    const assertHeld = () => {
      this.assertLive();
      assertOfflineMaintenanceForProcessRoot(restore, resolve(context.workspace, rebuildRuntimeIsolation.processLockRoot));
      assertProfileRestoreDatabaseBinding(path, this.profileBinding);
    };
    assertHeld();
    return new RuntimeAdmission(issuanceToken, { assertHeld, readInstallationContext: () => this.readInstallationContext(), release() {} },
      this.#r.stateRoot, this.#r.artifactRoot, [path], "stopped-projection", "exclusive", this.#r.locator, this.profileBinding);
  }
  assertStoppedRestoreProjection(path: string): void {
    this.assertLive();
    if (this.#r.scope !== "stopped-projection" || resolve(path) !== path || this.#r.authorityDatabasePaths.size !== 1 || !this.#r.authorityDatabasePaths.has(path)) throw new Error("profile-restore-projection-capability-required");
    this.checks.assertAuthorityDatabase(path);
    assertProfileRestoreDatabaseBinding(path, this.profileBinding);
  }

  stoppedStagedAuthority(path: string): RuntimeAdmission {
    this.checks.assertExclusive();
    if ((this.#r.scope !== "profile-maintenance" && this.#r.scope !== "profile" && this.#r.scope !== "synthetic") || dirname(resolve(path)) !== this.#r.stateRoot
      || !/^\.restore-[0-9a-f-]{36}\.sqlite\.tmp$/u.test(resolve(path).slice(this.#r.stateRoot.length + 1))) {
      throw new Error("runtime-admission: staged authority path is not an owned restore copy");
    }
    return new RuntimeAdmission(issuanceToken, { assertHeld: () => this.assertLive(), readInstallationContext: () => this.readInstallationContext(), release() {} },
      this.#r.stateRoot, this.#r.artifactRoot, [resolve(path)], this.#r.scope === "synthetic" ? "synthetic-stopped-staged" : "stopped-staged", "exclusive", this.#r.locator, this.#r.profileBinding);
  }
  verifiedReadOnlyCopy(path: string, expectedSha256: string): RuntimeAdmission {
    if (this.#r.pendingLogout !== undefined) throw new Error("profile-pending-logout-copy-delegation-refused");
    return this.#verifiedReadOnlyCopy(path, expectedSha256);
  }
  async verifiedReadOnlyCopyAsync(path: string, expectedSha256: string): Promise<RuntimeAdmission> {
    if (this.#r.pendingLogout !== undefined) throw new Error("profile-pending-logout-copy-delegation-refused");
    const copy = await this.machine.withDashboardReadProof(() => this.#prepareCopyAdmission(path, expectedSha256));
    const assertHeld = await this.machine.withDashboardReadProof(copy.verifyAsync);
    return this.machine.withDashboardReadProof(() => copy.issue(assertHeld));
  }
  #verifiedReadOnlyCopy(path: string, expectedSha256: string | undefined, snapshot?: ReturnType<typeof createReadonlyAuthoritySnapshot>): RuntimeAdmission {
    const copy = this.#prepareCopyAdmission(path, expectedSha256, snapshot);
    return copy.issue(copy.verifySync);
  }
  #prepareCopyAdmission(path: string, expectedSha256: string | undefined, snapshot?: ReturnType<typeof createReadonlyAuthoritySnapshot>) {
    this.assertReadable();
    if (snapshot !== undefined) {
      this.logout.assertPendingLogoutSettlementDatabase(join(this.#r.stateRoot, "state.db"));
      if (snapshot.path !== path) throw new Error("profile-logout-inspection-copy-refused");
      snapshot.assertUnchanged();
    }
    if (this.#r.readyUpgrade !== undefined && (this.#r.readyUpgrade.copyPath !== undefined
      || !isAbsolute(path) || resolve(path) !== path
      || dirname(resolve(path)) !== join(this.#r.stateRoot, "backups", "authority")
      || !/^(?:\.authority-[0-9a-f-]{36}\.sqlite\.tmp|authority-g\d+-\d+-[0-9a-f-]{36}(?:\.shutdown|\.session)?\.sqlite)$/u.test(resolve(path).slice(dirname(resolve(path)).length + 1)))) throw new Error("profile-stopped-upgrade-copy-refused");
    if (this.#r.pendingLogout?.copyPath !== undefined) throw new Error("profile-pending-logout-copy-delegation-refused");
    if (this.#r.scope === "adoption-initialization") throw new Error("runtime-admission: fresh initialization cannot delegate copy authority");
    if (expectedSha256 === undefined ? snapshot === undefined : !/^[0-9a-f]{64}$/u.test(expectedSha256)) {
      throw new Error("runtime-admission: invalid copy digest");
    }
    const checked = resolve(path);
    if (this.#r.scope === "stopped-control-inventory" && !within(this.#r.stateRoot, checked) && !stoppedControlBackupPath(this, checked)) throw new Error("profile-control-upgrade-copy-path-refused");
    if (snapshot === undefined && !within(this.#r.stateRoot, checked) && !stoppedControlBackupPath(this, checked)) this.checks.assertExclusive();
    const verification = prepareVerifiedReadOnlyCopy(checked, expectedSha256, () => this.assertReadable(),
      snapshot === undefined ? undefined : () => snapshot.assertUnchanged(), within);
    const issue = (assertHeld: () => void) => {
      assertHeld();
      if (this.#r.scope === "stopped-control-inventory") return new RuntimeAdmission(issuanceToken,
        { assertHeld, readInstallationContext: () => this.readInstallationContext(), release() {} },
        this.#r.stateRoot, this.#r.artifactRoot, [checked], "stopped-control-inventory", this.#r.mode, this.#r.locator, this.profileBinding);
      return new RuntimeAdmission(issuanceToken, { assertHeld, release() {} },
        this.#r.stateRoot, this.#r.artifactRoot, [checked],
        this.#r.readyUpgrade !== undefined ? "profile-ready-upgrade" : this.#r.scope === "profile-pending-logout-inventory" ? "profile-pending-logout-inventory"
          : this.#r.scope === "synthetic" || this.#r.scope === "synthetic-verified-copy" ? "synthetic-verified-copy" : "verified-copy", this.#r.mode,
        this.#r.pendingLogout === undefined && this.#r.readyUpgrade === undefined ? undefined : this.#r.locator,
        this.#r.pendingLogout === undefined && this.#r.readyUpgrade === undefined ? undefined : this.#r.profileBinding,
        this.#r.pendingLogout === undefined && this.#r.readyUpgrade === undefined ? undefined : this.#r.profileParent,
        this.#r.pendingLogout === undefined ? undefined : { ...this.#r.pendingLogout, copyPath: checked },
        this.#r.readyUpgrade === undefined ? undefined : { ...this.#r.readyUpgrade, copyPath: checked });
    };
    return { ...verification, issue };
  }

  static forStoppedControlInventory(value: StoppedControlProfileInventory): RuntimeAdmission {
    const issued = requireStoppedControlProfileInventory(value);
    const admission = new RuntimeAdmission(issuanceToken, { assertHeld: issued.assertHeld, readInstallationContext: issued.readInstallationContext, retainSourceClosure: issued.retainSourceClosure, release() {} },
      issued.stateRoot, issued.artifactRoot, [join(issued.stateRoot, "state.db")], "stopped-control-inventory", "exclusive", issued.locator, issued.binding);
    admission.#r.stoppedControlInventory = { claim: value, source: issued };
    return admission;
  }
  readStoppedControlCredentialInventorySource(claim: StoppedControlProfileInventory): ReturnType<typeof requireStoppedControlProfileInventory> {
    requireRuntimeAdmission(this);
    if (this.#r.scope !== "stopped-control-inventory" || this.#r.stoppedControlInventory?.claim !== claim) throw new Error("stopped-control-inventory-unissued");
    return this.#r.stoppedControlInventory.source;
  }
  static fromInstallationLease(lease: InstallationLease): RuntimeAdmission {
    assertInstallationLease(lease);
    const { stateRoot, artifactRoot } = lease.locator;
    return new RuntimeAdmission(issuanceToken, lease, stateRoot, artifactRoot,
      [join(stateRoot, "state.db")], "installation", lease.mode, lease.locator);
  }
  forStoppedIncompleteProfileInventory(profileId: string): RuntimeAdmission {
    const { lease, restore } = stoppedMachineMaintenance(this);
    const id = z.uuid().parse(profileId), document = lease.readProfileRegistry();
    const row = document.profiles.find(profile => profile.profileId === id);
    if (row === undefined || row.registration.onboardingCompletion !== undefined) throw new Error("profile-incomplete-publication-required");
    const source = canonicalJsonStringify(document), root = join(this.#r.stateRoot, "profiles", id);
    const binding = { installationId: this.locator.installationId, profileId: id };
    const ancestry = new Map<string, DirectoryIdentity>();
    noSymlinkAncestry(root, ancestry);
    const assertHeld = () => {
      this.assertLive(); assertStoppedMachineMaintenance(lease, restore);
      if (canonicalJsonStringify(lease.readProfileRegistry()) !== source || !noSymlinkAncestry(root, ancestry)) throw new Error("profile-incomplete-publication-changed");
      assertCanonicalProfileBinding(join(root, "state.db"), binding);
    };
    assertHeld();
    return new RuntimeAdmission(issuanceToken, { assertHeld, release() {}, readInstallationContext: () => this.readInstallationContext() },
      root, join(root, "artifacts"), [join(root, "state.db")], "stopped-incomplete-profile-inventory", "exclusive", this.#r.locator, binding, this);
  }
  async upgradeBrowserRoots(createProbe: import("../browser-roots.js").BrowserProfileProbeFactory, clock: Clock): Promise<"current" | "upgraded" | "deferred"> {
    const { lease, restore } = stoppedMachineMaintenance(this);
    const { upgradeBrowserRoots } = await import("../maintenance/browser-root-upgrade.js");
    return upgradeBrowserRoots(lease, restore, createProbe, clock);
  }
  async startCleanFlatStore(browserClosure: ProfileBrowserClosure): Promise<void> {
    const { lease, restore } = stoppedMachineMaintenance(this);
    try {
      assertMaintenanceCustodyAvailable("layout-migration");
      if (!lease.flatStoreMigrationPending()) {
        const { captureFlatArchiveSource } = await import("../maintenance/existing-data-backup-files.js");
        const { assertFlatStartCleanCredentials } = await import("../maintenance/flat-start-clean.js");
        assertFlatStartCleanCredentials(captureFlatArchiveSource({ workspace: lease.readInstallationContext().workspace,
          stateRoot: this.stateRoot, installationId: this.locator.installationId, operationId: restore.operationId }).document);
      }
      const backup = await this.#forStoppedFlatSource();
      const { prepareStoppedBackupClosure, assertStoppedBackupClosure, flatBackupBrowserCensus } = await import("../maintenance/profile-inventory.js");
      const closure = await prepareStoppedBackupClosure(browserClosure, backup, restore, systemClock,
        join(lease.readInstallationContext().workspace, rebuildRuntimeIsolation.processLockRoot));
      const current = () => { assertStoppedBackupClosure(closure, backup, restore); };
      if (!lease.flatStoreMigrationPending()) {
        const { backupFlatStorage } = await import("../maintenance/existing-data-backup.js");
        await backupFlatStorage(closure, backup, systemClock);
        const { timing } = flatBackupBrowserCensus(backup.stateRoot, restore, systemClock);
        current(); lease.prepareFlatStartClean(restore, timing);
      }
      await lease.startCleanFlatStore(restore, backup, closure);
    } catch (error) {
      if (hasUnprovedSourceClosure(error)) throw retainAuthoritySourceClosure([error], { admission: this });
      throw new ProfileFlatStoreMigrationError(error);
    }
  }
  async forStoppedFlatBackup(): Promise<RuntimeAdmission> {
    const { lease } = stoppedMachineMaintenance(this);
    assertMaintenanceCustodyAvailable("backup");
    if (lease.flatStoreMigrationPending()) throw new Error("flat-start-clean-pending");
    return this.#forStoppedFlatSource();
  }
  async #forStoppedFlatSource(): Promise<RuntimeAdmission> {
    const { lease, restore } = stoppedMachineMaintenance(this), context = lease.readInstallationContext();
    const root = join(context.workspace, rebuildRuntimeIsolation.stateRoot), path = join(root, "state.db");
    const processLockRoot = join(context.workspace, rebuildRuntimeIsolation.processLockRoot);
    const ancestry = new Map<string, DirectoryIdentity>();
    noSymlinkAncestry(root, ancestry); noSymlinkAncestry(join(root, "artifacts"), ancestry);
    const { assertFlatStartCleanFiles, readFlatStartCleanSource } = await import("../maintenance/flat-start-clean.js");
    let cleanupIdentity: string | undefined;
    const assertSource = () => {
      this.assertLive(); assertStoppedMachineMaintenance(lease, restore);
      if (this.stateRoot !== root || this.artifactRoot !== join(root, "artifacts")) throw new Error("flat-backup-source-refused");
      if (!noSymlinkAncestry(root, ancestry) || !noSymlinkAncestry(join(root, "artifacts"), ancestry)) throw new Error("flat-backup-source-changed");
      const pending = lease.readFlatStartCleanIntent();
      if (pending !== undefined) {
        const { cursor: _cursor, pending: _pending, phase: _phase, result: _result, ...identity } = pending;
        const current = canonicalJsonStringify(identity);
        if (cleanupIdentity !== undefined && current !== cleanupIdentity) throw new Error("flat-start-clean-intent-changed");
        cleanupIdentity = current;
        assertFlatStartCleanFiles(readFlatStartCleanSource(context.workspace, this.locator.installationId, pending), pending);
        return;
      }
      if (this.stateRoot !== root || this.artifactRoot !== join(root, "artifacts")
        || ["machine", "profiles"].some(name => existsSync(join(root, name)))
        || ["profile-registry.json", "profile-flat-claim.json", "profile-publication.json", "profile-owner-claims"].some(name => existsSync(join(context.workspace, ".tracker", "control", name)))) throw new Error("flat-backup-source-refused");
    };
    assertSource();
    if (!this.machine.requiresFlatStoreMigration()) throw new Error("flat-backup-source-required");
    const sources = ["", "-wal", "-shm", "-journal"].map(suffix => {
      const sourcePath = `${path}${suffix}`;
      const value = readPrivateFile(sourcePath, { label: "authority database", maxBytes: 512 * 1024 * 1024 });
      const identity = (info: Stats | BigIntStats | undefined) => info === undefined ? undefined : {
        ...fileIdentityObservation({ device: info.dev, inode: info.ino }), mode: privateFileNumber(info.mode), owner: privateFileNumber(info.uid), links: privateFileNumber(info.nlink),
        size: privateFileNumber(info.size), modified: "mtimeNs" in info ? info.mtimeNs.toString() : info.mtimeMs, changed: "ctimeNs" in info ? info.ctimeNs.toString() : info.ctimeMs };
      return { sourcePath, before: canonicalJsonStringify(identity(value?.stat) ?? null), identity };
    });
    const assertHeld = () => {
      assertSource();
      if (lease.flatStoreMigrationPending()) return;
      for (const source of sources) if (canonicalJsonStringify(source.identity(fileStatus(source.sourcePath, true)) ?? null) !== source.before) throw new Error("flat-backup-source-changed");
    };
    const child = new RuntimeAdmission(issuanceToken, { assertHeld, readInstallationContext: () => this.readInstallationContext(), release: () => this.release() },
      root, join(root, "artifacts"), [path], "flat-backup", "exclusive", this.#r.locator, undefined, this, undefined, undefined,
      { sourcePath: path, processLockRoot });
    try {
      const { AuthorityDatabase } = await import("../sqlite/authority-database.js");
      if (!lease.flatStoreMigrationPending()) AuthorityDatabase.readFlatArchiveInventory(path, restore);
      return child;
    } catch (error) {
      if (hasUnprovedSourceClosure(error)) throw retainAuthoritySourceClosure([error], { admission: child });
      child.release(); throw error;
    }
  }
  readIncompleteProfileRegistration(lease: InstallationLease, expected?: SignUpOperation) {
    try {
    this.assertStoppedIncompleteProfileInventory();
    if (this.#r.profileParent === undefined || this.#r.profileParent.#r.authority !== lease) throw new Error("profile-incomplete-owner-mismatch");
    const registry = lease.readProfileRegistry(), row = registry.profiles.find(profile => profile.profileId === this.profileBinding.profileId);
    if (row === undefined || row.registration.onboardingCompletion !== undefined || row.duoState !== "not-set-up" || row.lifecycle !== "ready"
      || row.credentialState !== "saved" || row.migratedFromLegacy !== undefined) throw new Error("profile-incomplete-publication-required");
    const captured = captureStoppedIncompleteCredentials(this), document = authenticateDocument(captured.record.value);
    if (captured.record.revision !== document.record.revision || document.latestRequest?.kind !== "apply"
      || document.record.revision !== row.registration.credentialRevision || document.history.length !== 1
      || document.retiredLegacy.commandIds.length !== 0 || document.retiredLegacy.writeIds.length !== 0 || document.retiredLegacy.valueIds.length !== 0) throw new Error("profile-incomplete-original-apply-required");
    const request = document.latestRequest.request;
    if (request.commandId !== row.registration.commandId || request.writeId !== row.registration.writeId) throw new Error("profile-incomplete-original-apply-required");
    const machineRoot = this.#r.profileParent.stateRoot;
    const verifiers = readPrivateFile(join(machineRoot, "machine", "profile-verifiers.json"), { label: "lock", maxBytes: 1_048_576 });
    if (verifiers === undefined) throw new Error("profile-incomplete-verifier-required");
    const verifier = ProfileVerifierDocumentSchema.parse(JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(verifiers.bytes))).profiles.find(profile => profile.profileId === row.profileId);
    const pepper = readPrivateFile(join(machineRoot, "machine", "profile-pepper"), { label: "lock", maxBytes: 32 });
    const email = document.record.entries.ucpathUserId?.value, password = document.record.entries.ucpathPassword?.value;
    if (pepper === undefined || pepper.bytes.length !== 32 || verifier === undefined || email === undefined || password === undefined
      || emailKey(pepper.bytes, email) !== verifier.emailKey || !passwordMatches(password, verifier)) throw new Error("profile-incomplete-verifier-binding-mismatch");
    const membership = unpublishedDraftAbortMembership(this.stateRoot);
    const allowed = new Set(["", "credentials", "credentials/protected.json", "credentials/chatgpt-account.json", "artifacts", "state.db", "state.db-wal", "state.db-shm", "state.db-journal", ...PROFILE_LOG_FILES]);
    if (membership.some(entry => PROFILE_LOG_FILES.includes(entry.path))) assertExistingLogPair(this.stateRoot, this.profileBinding, "stopped");
    if (membership.some(entry => !allowed.has(entry.path)) || membership.some(entry => entry.path === "artifacts" && !entry.directory)) throw new Error("profile-incomplete-copy-membership-unproved");
    const operation = SignUpOperationSchema.parse({ schemaVersion: 2, kind: "sign-up", operationId: row.registration.operationId, profileId: row.profileId,
      commandId: request.commandId, writeId: request.writeId, emailKey: verifier.emailKey, firstName: row.firstName, lastName: row.lastName,
      createdAt: request.updatedAt, commandFingerprint: request.commandFingerprint, expectedRevision: request.expectedRevision,
      credentials: { operationId: row.registration.operationId, keyId: captured.keyId, generation: captured.generation, phase: "ready", protectedRevision: captured.record.revision },
      onboarding: { accountId: expected?.onboarding?.accountId ?? randomUUID(), generation: 1, attempts: [] }, phase: "applying" });
    if (expected !== undefined && canonicalJsonStringify(operation) !== canonicalJsonStringify(expected)) throw new Error("profile-incomplete-source-changed");
    return { operation, credentials: captured.credentials, membership, databases: profileAuthorityFileWitnesses(this.stateRoot) };
    } catch (error) {
      if (hasUnprovedSourceClosure(error)) { this.retainSourceClosure(error); retainUnprovedSourceOwners(error, { admission: this }); }
      throw error;
    }
  }
  async reclassifyIncompleteProfileAsDraft(profileId: string): Promise<void> {
    const { AuthorityDatabase } = await import("../sqlite/authority-database.js");
    const { lease, restore } = stoppedMachineMaintenance(this);
    if (lease.resumeIncompleteProfileDraft(profileId, restore)) return;
    const admission = this.forStoppedIncompleteProfileInventory(profileId);
    try {
      if (!AuthorityDatabase.readIncompleteOnboardingInventory(admission).empty) throw new Error("profile-incomplete-activity-present");
      lease.reclassifyIncompleteProfile(admission);
    } catch (error) {
      if (hasUnprovedSourceClosure(error)) { this.retainSourceClosure(error); admission.retainSourceClosure(error); retainUnprovedSourceOwners(error, { admission: { owner: this, admission } }); throw error; }
      throw error;
    } finally { admission.release(); }
  }
  assertStoppedIncompleteProfileInventory(): void {
    this.assertLive();
    if (this.#r.scope !== "stopped-incomplete-profile-inventory") throw new Error("profile-incomplete-inventory-purpose-required");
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

  /** Bounded synthetic authority for tests; never accepts an installation or checkout path. */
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
