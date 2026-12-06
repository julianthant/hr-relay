import { AuthorityEvidenceSchemaUpgradeRecordSchema } from "../../../models/config/authority.js";
import type { inspectProtectedSettingsSource } from "../configuration/protected-settings-upgrade.js";
import { fileModified, fileChanged, fileStatus } from "../file-identity.js";
import { assertMaintenanceCustodyAvailable } from "../maintenance/custody-availability.js";
import { createHash,createHmac,timingSafeEqual,randomUUID } from "node:crypto";
import { existsSync,readdirSync,realpathSync,type Stats,type BigIntStats } from "node:fs";
import { basename,dirname,isAbsolute,join,resolve } from "node:path";
import { z } from "zod";
import { DuoCredentialRecordSchema } from "../../../models/config/duo-credential-store.js";
import type { HostConfigFacts } from "../../../models/config/host-display.js";
import { PROTECTED_SETTINGS_SCHEMA_HASH } from "../../../models/config/protected-settings.js";
import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import { assertFinishedProfileOnboarding,LogoutOperationSchema,ProfileOperationSchema,ProfileVerifierDocumentSchema,SignUpOperationSchema,type DuoReenrolOperation,type LogoutOperation,type ProfileDatabaseBinding,type ProfileOperation,type ProfileRegistryDocument,type ProfileSelectionChangeReason,type SignUpOperation } from "../../../models/profiles/profile.js";
import { systemClock,type Clock } from "../../../rules/time/clock.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { deepFreeze } from "../../../rules/validation/immutability.js";
import { rebuildRuntimeIsolation } from "../../app/config/runtime-isolation.js";
import { captureCanonicalCredentialPublication,captureStoppedStartupCredentialPublication,captureStoppedCanonicalCredentialHead,captureStoppedIncompleteCredentials } from "../configuration/canonical-credential-store.js";
import { sameDirectory,fileIdentityObservation,privateFileNumber,ensureChildDirectory,noSymlinkAncestry,outermostOperationProof,readPrivateFile,unpublishedDraftAbortMembership,type DirectoryIdentity } from "../configuration/credential-safe-file.js";
import { authenticateDocument } from "../configuration/credential-store.js";
import { validateDuoKeyPair } from "../configuration/duo-signing.js";
import { emailKey,passwordMatches } from "../configuration/synthetic-verifier.js";
import { PROFILE_LOG_FILES } from "../events/log-mutations.js";
import { profileAuthorityFileWitnesses } from "../maintenance/existing-data-backup-files.js";
import { requireFixedLayoutProfileClaim,type FixedLayoutActivation,type FixedLayoutIntent,type FixedLayoutProfileClaim } from "../maintenance/fixed-layout.js";
import type { ProfileBrowserClosure,StoppedBackupClosure } from "../maintenance/profile-inventory.js";
import { privatePathRejects } from "../private-path.js";
import { assertSourceClosuresProved,AuthoritySourceClosureUnprovedError,hasUnprovedSourceClosure,rememberUnprovedSourceClosure,retainAuthoritySourceClosure,retainUnprovedSourceOwners } from "../source-closure.js";
import type { AuthorityDatabase } from "../sqlite/authority-database.js";
import { inspectAuthorityBackupReadOnly } from "../sqlite/backup-inspection.js";
import type { AuthorityBackupExpectedSource } from "../sqlite/database-identity.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION, OPENABLE_AUTHORITY_SCHEMA_VERSIONS, isOpenableAuthoritySchemaVersion, isUpgradeableAuthoritySchemaVersion, type MaintenanceAuthoritySchemaVersion, type OpenableAuthoritySchemaVersion } from "../../../models/config/authority-schema-versions.js";
import { assertCanonicalProfileBinding,assertExistingLogPair,assertLiveProfileDatabaseBinding,assertProfileRestoreDatabaseBinding,readProfileDatabaseBinding } from "../sqlite/profile-local-databases.js";
import { createReadonlyAuthoritySnapshot } from "../sqlite/readonly-authority-snapshot.js";
import { registerRuntimeAdmission,requireRuntimeAdmission } from "./admission-identity.js";
import { assertCurrentProfileAccess,READ_LANE_MEMBERS,ReadLaneWriteRefusedError } from "./admission/liveness-scope.js";
import { assertSyntheticDirectory, createChecks, stoppedControlBackupPath, type AdmissionChecks } from "./admission/path-checks.js";
import { AuthorityBackupWriteName,bindRecord,within,type AdmissionAuthority,type AdmissionRecord,type AdmissionScope,type ReadyProfileUpgrade } from "./admission/admission-record.js";
import { prepareVerifiedReadOnlyCopy } from "./copy-verifier.js";
import { acquireInstallation,acquireStoppedProfileControlUpgrade,assertInstallationLease,assertStoppedMachineMaintenance,AuthorityRestoreInputSchema,fixedLayoutBindings,prepareFixedLayoutPublication,PROFILE_CUSTODY_PROOF,readProfilePublicationRegistry,requireStoppedControlProfileInventory,type AuthorityRestoreInput,type AuthorityRestoreVerifier,type ExclusiveInstallationLease,type ExistingAuthorityEvidence,type FixedLayoutPublication,type FreshInitializationWitness,type InstallationLease,type ProfilePublicationRead,type ProfileRestoreContext,type RuntimeLocator,type RuntimePair,type StoppedControlProfileInventory,type StoppedProfileControlUpgradeAdmission } from "./installation.js";
import { RuntimeLifetimeLock,WorkerRuntimeLifetimeLock,type OfflineMaintenanceOperation } from "./lifetime-lock.js";
import { assertOfflineMaintenanceForProcessRoot } from "./process-root.js";

export { ReadLaneWriteRefusedError } from "./admission/liveness-scope.js";

export class ProfileFlatStoreMigrationError extends Error {
  readonly code = "PROFILE_FLAT_STORE_MIGRATION_FAILED";
  constructor(cause: unknown) { super(ERROR_CATALOG.PROFILE_FLAT_STORE_MIGRATION_FAILED.text, { cause }); this.name = "ProfileFlatStoreMigrationError"; }
}

interface ProfileAccess {
  readonly profileId: string;
  readonly phase: "setup" | "runtime" | "settlement";
  readonly operationId?: string;
  verify(purpose: "issue" | "custody" | "runtime" | "repair", publication?: ProfilePublicationRead): void;
}

const issuanceToken = Symbol("runtime-admission-issuance");
const stoppedMaintenanceRestores = new WeakMap<InstallationLease, OfflineMaintenanceOperation>();

const StartupRegistrationProofSchema = z.strictObject({ operationId: z.uuid() });
export type StartupRegistrationProof = z.infer<typeof StartupRegistrationProofSchema>;
const startupRegistrationProofs = new WeakMap<StartupRegistrationProof, {
  lifetime: RuntimeLifetimeLock | WorkerRuntimeLifetimeLock; installationId: string; operation: string;
  source: ReturnType<typeof captureCanonicalCredentialPublication>["source"];
  document: ReturnType<typeof inspectProtectedSettingsSource>;
}>();

/** A lifetime-bound, path-specific authority to open this installation's physical storage. */
export class RuntimeAdmission {
  readonly #r: AdmissionRecord;
  /** Storage scope and path checks; non-enumerable so strict schemas that read the admission's roots see no extra key. */
  declare readonly checks: AdmissionChecks;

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
  forStoppedProfileUpgrade(): RuntimeAdmission;
  forStoppedProfileUpgrade(browserClosure: ProfileBrowserClosure, profileId: string, restore: OfflineMaintenanceOperation, clock: Clock, hostFacts: HostConfigFacts): Promise<RuntimeAdmission>;
  forStoppedProfileUpgrade(...args: [] | [ProfileBrowserClosure, string, OfflineMaintenanceOperation, Clock, HostConfigFacts]): RuntimeAdmission | Promise<RuntimeAdmission> {
    if (args.length !== 0) return this.#readyStoppedProfileUpgrade(...args);
    this.checks.assertExclusive();
    if (this.#r.scope !== "profile-initialization" && this.#r.scope !== "profile-upgrade") throw new Error("profile-initialization-authority-required");
    const operation = this.maintenanceOperation();
    const stopped = this.forStoppedMaintenance(operation);
    try {
      stopped.assertReadable();
      if (readProfileDatabaseBinding(join(this.#r.stateRoot, "state.db")).state !== "unbound") throw new Error("profile-stopped-conversion-not-required");
      return stopped;
    } catch (error) { if (stopped !== this) stopped.release(); throw error; }
  }
  forStoppedProfileLayout(browserClosure: ProfileBrowserClosure, profileId: string, restore: OfflineMaintenanceOperation, clock: Clock, hostFacts: HostConfigFacts): Promise<RuntimeAdmission> {
    return this.#readyStoppedProfileUpgrade(browserClosure, profileId, restore, clock, hostFacts, "layout");
  }
  forStartupProfileUpgrade(browserClosure: ProfileBrowserClosure, profileId: string, restore: OfflineMaintenanceOperation, clock: Clock, hostFacts: HostConfigFacts): Promise<RuntimeAdmission> {
    return this.#readyStoppedProfileUpgrade(browserClosure, profileId, restore, clock, hostFacts, "startup");
  }
  async #readyStoppedProfileUpgrade(browserClosure: ProfileBrowserClosure, profileId: string | undefined, restore: OfflineMaintenanceOperation | undefined,
    clock: Clock | undefined, hostFacts: HostConfigFacts | undefined, purpose: "manual" | "startup" | "layout" = "manual"): Promise<RuntimeAdmission> {
    const lease = this.#exclusiveInstallationLease();
    if (profileId === undefined || restore === undefined || clock === undefined || hostFacts === undefined) throw new Error("profile-stopped-upgrade-runtime-claim-required");
    const id = z.uuid().parse(profileId);
    const claim = purpose === "manual" ? this.#captureProfileAccess(id) : undefined;
    if (claim !== undefined && claim.phase !== "runtime") throw new Error("profile-stopped-upgrade-runtime-claim-required");
    claim?.verify("issue");
    const context = lease.readInstallationContext();
    const processLockRoot = resolve(context.workspace, rebuildRuntimeIsolation.processLockRoot);
    lease.assertFixedProcessLockRoot(context.workspace, processLockRoot);
    lease.assertOfflineMaintenance(restore);
    assertOfflineMaintenanceForProcessRoot(restore, processLockRoot);
    if (purpose === "layout") assertMaintenanceCustodyAvailable("layout-migration");
    const root = join(this.#r.stateRoot, "profiles", id), artifacts = join(root, "artifacts");
    const path = join(root, "state.db");
    const binding = { installationId: this.locator.installationId, profileId: id };
    const observed = readProfileDatabaseBinding(path);
    if (observed.state !== "bound" || !isOpenableAuthoritySchemaVersion(observed.schemaVersion)) throw new Error("profile-stopped-upgrade-bound-required");
    if (purpose === "layout" && observed.schemaVersion !== CURRENT_AUTHORITY_SCHEMA_VERSION) throw new Error("fixed-layout-current-schema-required");
    assertCanonicalProfileBinding(path, binding);
    if (observed.schemaVersion !== CURRENT_AUTHORITY_SCHEMA_VERSION) assertMaintenanceCustodyAvailable("schema-upgrade");
    const ancestry = new Map<string, DirectoryIdentity>();
    noSymlinkAncestry(root, ancestry);
    noSymlinkAncestry(artifacts, ancestry);
    const physical = fileStatus(path);
    const capture = lease.captureStoppedProfileUpgrade(id, purpose);
    const qualification: ReadyProfileUpgrade["qualification"] = { current: { kind: "inspection" } };
    const assertHeld = () => {
      if (qualification.current.kind === "revoked") throw new Error("profile-stopped-upgrade-source-changed");
      try {
        this.assertLive();
        lease.assertFixedProcessLockRoot(context.workspace, processLockRoot);
        assertOfflineMaintenanceForProcessRoot(restore, processLockRoot);
        claim?.verify("issue");
        capture.assertHeld();
        if (!noSymlinkAncestry(root, ancestry) || !noSymlinkAncestry(artifacts, ancestry)) throw new Error("profile-stopped-upgrade-root-changed");
        const current = fileStatus(path, true);
        if (current === undefined || !current.isFile() || current.isSymbolicLink() || (current.nlink !== 1 && current.nlink !== 1n)
          || current.dev !== physical.dev || current.ino !== physical.ino || current.uid !== physical.uid || current.mode !== physical.mode) throw new Error("profile-stopped-upgrade-source-changed");
      } catch (error) { qualification.current = { kind: "revoked" }; throw error; }
    };
    assertHeld();
    const admission = new RuntimeAdmission(issuanceToken, { assertHeld, readInstallationContext: () => this.readInstallationContext(), release() {} },
      root, artifacts, [path], "profile-ready-upgrade", "exclusive", this.#r.locator, binding, this, undefined,
      { purpose, sourcePath: path, processLockRoot, sourceSchemaVersion: observed.schemaVersion, qualification, capture });
    const assertUnpublishedSource = () => {
      assertHeld();
      const current = fileStatus(path);
      if (current.size !== physical.size || fileModified(current) !== fileModified(physical) || fileChanged(current) !== fileChanged(physical)) throw new Error("profile-stopped-upgrade-source-changed");
    };
    try {
      const { AuthorityDatabase } = await import("../sqlite/authority-database.js");
      assertUnpublishedSource();
      // Close the first inspection copy before the browser and backup inventory stages.
      const before = AuthorityDatabase.inspectStoppedUpgrade(admission, path, processLockRoot, clock, "reader");
      const { readStoppedProfileUpgradeInventory, readStoppedProfileLayoutInventory, probeStoppedProfileBrowsersClosed } = await import("../maintenance/profile-inventory.js");
      assertUnpublishedSource();
      await probeStoppedProfileBrowsersClosed(admission, clock, browserClosure);
      (purpose === "layout" ? readStoppedProfileLayoutInventory : readStoppedProfileUpgradeInventory)({ machine: this, admission, clock, hostFacts, browserClosure });
      const after = AuthorityDatabase.inspectStoppedUpgrade(admission, path, processLockRoot, clock);
      if (before.schemaVersion !== observed.schemaVersion || before.authorityGeneration !== after.authorityGeneration
        || before.authorityContentFingerprint !== after.authorityContentFingerprint) throw new Error("profile-stopped-upgrade-source-changed");
      qualification.current = { kind: "qualified", sourceFingerprint: before.authorityContentFingerprint };
      assertHeld();
      return admission;
    } catch (error) {
      if (hasUnprovedSourceClosure(error)) {
        admission.retainSourceClosure(error);
        throw retainAuthoritySourceClosure([error], { admission, restore });
      }
      try { admission.release(); }
      catch (cleanup) { throw retainAuthoritySourceClosure([error, cleanup], { admission, restore }); }
      throw error;
    }
  }
  assertStoppedAuthorityBackup(path: string, processLockRoot: string): void {
    if (this.#r.scope === "profile") {
      this.assertStoppedProfile(this.maintenanceOperation());
      if (resolve(path) !== join(this.#r.stateRoot, "state.db")) throw new Error("profile-maintenance-source-refused");
      const context = this.readInstallationContext();
      if (context === undefined) throw new Error("profile-parent-context-unavailable");
      this.assertFixedProcessLockRoot(context.workspace, processLockRoot);
      return;
    }
    if (this.#r.flatBackup === undefined) { this.assertStoppedProfileUpgrade(path, processLockRoot); return; }
    this.assertLive();
    if (path !== this.#r.flatBackup.sourcePath || processLockRoot !== this.#r.flatBackup.processLockRoot) throw new Error("flat-backup-source-refused");
  }
  flatBackupTiming() {
    this.assertLive();
    const parent = this.#r.profileParent;
    if (!this.checks.isFlatBackup() || parent === undefined || parent.#r.scope !== "installation") throw new Error("flat-backup-authority-required");
    return (parent.#r.authority as InstallationLease).readFlatStartCleanIntent()?.timing;
  }
  assertStoppedProfileUpgrade(path: string, processLockRoot: string): void {
    if (this.#r.scope === "profile-maintenance") {
      this.checks.assertReadOnlyAuthorityDatabase(path);
      const context = this.readInstallationContext();
      if (context === undefined) throw new Error("profile-parent-context-unavailable");
      this.assertFixedProcessLockRoot(context.workspace, processLockRoot);
      return;
    }
    if (this.#r.flatBackup !== undefined) throw new Error("flat-backup-upgrade-refused");
    if (this.#r.readyUpgrade !== undefined) {
      this.assertLive();
      if (this.#r.readyUpgrade.copyPath !== undefined || path !== this.#r.readyUpgrade.sourcePath
        || processLockRoot !== this.#r.readyUpgrade.processLockRoot) throw new Error("profile-stopped-upgrade-source-refused");
      return;
    }
    this.checks.assertExclusive();
    this.checks.assertAuthorityDatabase(path);
  }
  assertReadyStoppedProfileUpgradeOwner(machine: RuntimeAdmission): "manual" | "startup" {
    const purpose = this.#r.readyUpgrade?.purpose;
    if (purpose !== "manual" && purpose !== "startup") throw new Error("profile-stopped-upgrade-owner-required");
    this.#assertReadyStoppedProfileOwner(machine, purpose);
    return purpose;
  }
  assertReadyStoppedProfileLayoutOwner(machine: RuntimeAdmission): void {
    this.#assertReadyStoppedProfileOwner(machine, "layout");
  }
  #assertReadyStoppedProfileOwner(machine: RuntimeAdmission, purpose: "manual" | "startup" | "layout"): void {
    this.assertLive();
    if (this.#r.readyUpgrade === undefined || this.#r.readyUpgrade.copyPath !== undefined || this.#r.profileParent !== machine
      || this.#r.readyUpgrade.purpose !== purpose) throw new Error("profile-stopped-upgrade-owner-required");
    this.assertStoppedProfileUpgrade(this.#r.readyUpgrade.sourcePath, this.#r.readyUpgrade.processLockRoot);
  }
  preservesUnfinishedProfileState(): boolean {
    this.assertLive();
    return this.#r.readyUpgrade?.purpose === "startup" || this.#r.readyUpgrade?.purpose === "layout";
  }
  stoppedUpgradeLogout(): LogoutOperation | undefined {
    this.assertLive();
    return this.#r.readyUpgrade !== undefined && this.#r.readyUpgrade.purpose !== "manual" && this.#r.readyUpgrade.copyPath === undefined ? this.#r.readyUpgrade.capture.logout : undefined;
  }
  assertStartupUpgradeLease(lease: InstallationLease): void {
    this.assertLive();
    if (this.#r.readyUpgrade?.purpose !== "startup" || this.#r.readyUpgrade.copyPath !== undefined
      || this.#r.profileParent === undefined || this.#r.profileParent.#r.authority !== lease) throw new Error("profile-startup-upgrade-lease-required");
  }
  async completeStartupUpgradeLogout(): Promise<void> {
    const operation = this.stoppedUpgradeLogout(), upgrade = this.#r.readyUpgrade;
    if (operation?.settlement === undefined || upgrade?.purpose !== "startup") return;
    assertMaintenanceCustodyAvailable("schema-upgrade");
    const { AuthorityDatabase } = await import("../sqlite/authority-database.js");
    const conversion = await AuthorityDatabase.prepareStartupLogoutConversion(this, operation);
    if (conversion !== undefined) upgrade.capture.settleLogout(conversion);
  }
  assertProfileMigration(path: string, sourceVersion: number, sourceFingerprint?: string): "ready" | "setup" {
    if (this.#r.readyUpgrade !== undefined) {
      if (this.#r.readyUpgrade.purpose === "layout") throw new Error("fixed-layout-schema-mutation-refused");
      this.assertStoppedProfileUpgrade(path, this.#r.readyUpgrade.processLockRoot);
      if (!isUpgradeableAuthoritySchemaVersion(this.#r.readyUpgrade.sourceSchemaVersion) || sourceVersion !== this.#r.readyUpgrade.sourceSchemaVersion) throw new Error("profile-stopped-upgrade-version-refused");
      const proof = this.#r.readyUpgrade.qualification.current;
      if (proof.kind !== "qualified" || sourceFingerprint !== undefined && sourceFingerprint !== proof.sourceFingerprint) {
        this.#r.readyUpgrade.qualification.current = { kind: "revoked" };
        throw new Error("profile-stopped-upgrade-source-changed");
      }
      return "ready";
    }
    this.checks.assertProfileInitialization();
    return "setup";
  }
  assertAuthorityBackupWrite(path: string): void {
    if (this.#r.scope === "stopped-control-inventory") {
      this.assertLive();
      if (!stoppedControlBackupPath(this, path)) throw new Error("profile-control-upgrade-backup-path-refused");
      return;
    }
    if (this.#r.scope === "profile-maintenance" || (this.#r.scope === "profile-upgrade" && this.#r.readyUpgrade === undefined)) {
      this.assertLive();
      const directory = join(this.#r.stateRoot, "backups", "authority");
      if (!isAbsolute(path) || resolve(path) !== path || path !== directory && (dirname(path) !== directory
        || !AuthorityBackupWriteName.test(basename(path)))) throw new Error("profile-maintenance-backup-path-refused");
      this.checks.assertStateRoot(path);
      return;
    }
    if (this.#r.flatBackup !== undefined) throw new Error("flat-backup-archive-only");
    const backup = this.#r.readyUpgrade;
    if (backup !== undefined) {
      this.assertLive();
      const directory = join(this.#r.stateRoot, "backups", "authority");
      if (backup.copyPath !== undefined || backup.qualification.current.kind !== "qualified"
        || !isAbsolute(path) || resolve(path) !== path || path !== directory && (dirname(path) !== directory
          || !AuthorityBackupWriteName.test(basename(path)))) throw new Error("profile-stopped-upgrade-backup-refused");
      this.checks.assertStateRoot(path);
      return;
    }
    this.assertWritable();
  }
  assertAuthorityBackupSource(path: string, sourceFingerprint: string): void {
    if (this.#r.flatBackup !== undefined) throw new Error("flat-backup-archive-only");
    const backup = this.#r.readyUpgrade;
    this.checks.assertReadOnlyAuthorityDatabase(path);
    if (backup !== undefined) {
      const proof = backup.qualification.current;
      if (backup.copyPath !== undefined || path !== backup.sourcePath || proof.kind !== "qualified"
        || proof.sourceFingerprint !== sourceFingerprint) {
        backup.qualification.current = { kind: "revoked" };
        throw new Error("profile-stopped-upgrade-source-changed");
      }
    }
  }
  authorityBackupExpectedSource(): AuthorityBackupExpectedSource {
    this.assertLive();
    const path = join(this.#r.stateRoot, "state.db");
    if (this.#r.flatBackup !== undefined) throw new Error("flat-backup-archive-only");
    if (this.#r.scope === "profile-upgrade") {
      this.checks.assertReadOnlyAuthorityDatabase(path);
      this.assertOfflineMaintenance(this.maintenanceOperation());
      const observed = readProfileDatabaseBinding(path);
      if (observed.state === "unbound") {
        const inspection = inspectAuthorityBackupReadOnly(this, path, observed.schemaVersion);
        this.assertReadable();
        return Object.freeze({ kind: "unbound-predecessor", schemaVersion: observed.schemaVersion,
          authorityContentFingerprint: inspection.authorityContentFingerprint });
      }
      if (this.#r.profileBinding === undefined || observed.binding.installationId !== this.#r.profileBinding.installationId
        || observed.binding.profileId !== this.#r.profileBinding.profileId) throw new Error("authority-backup-profile-binding-mismatch");
    }
    if (this.#r.profileBinding === undefined) throw new Error("authority-backup-profile-binding-required");
    return Object.freeze({ kind: "profile", binding: this.#r.profileBinding });
  }
  profileMaintenanceSchemaVersion(): MaintenanceAuthoritySchemaVersion {
    if (this.#r.repairSchemaVersion !== undefined) { this.assertLive(); return this.#r.repairSchemaVersion; }
    this.assertLive();
    if (this.#r.flatBackup !== undefined) return 6;
    const backup = this.#r.readyUpgrade;
    if (this.#r.scope === "stopped-control-inventory" && this.#r.stoppedControlInventory !== undefined) return requireStoppedControlProfileInventory(this.#r.stoppedControlInventory.claim).schemaVersion;
    if (backup === undefined) return CURRENT_AUTHORITY_SCHEMA_VERSION;
    const observed = readProfileDatabaseBinding(backup.copyPath ?? backup.sourcePath);
    if (backup.sourceSchemaVersion === 6) {
      if (observed.state !== "unbound" || observed.schemaVersion !== 6) throw new Error("existing-data-owner-source-changed");
      return 6;
    }
    if (observed.state !== "bound" || !isOpenableAuthoritySchemaVersion(observed.schemaVersion) || observed.binding.installationId !== this.profileBinding.installationId
      || observed.binding.profileId !== this.profileBinding.profileId) throw new Error("profile-stopped-upgrade-binding-changed");
    return observed.schemaVersion;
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
    if (this.#r.scope === "profile-upgrade") this.assertOfflineMaintenance(this.maintenanceOperation());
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
    this.assertOfflineMaintenance(operation);
    if (this.#r.authority.assertProfileRuntime === undefined) throw new Error("profile-runtime-authority-unavailable");
    this.#r.authority.assertProfileRuntime();
  }
  forStoppedMaintenance(operation: OfflineMaintenanceOperation): RuntimeAdmission {
    this.assertOfflineMaintenance(operation);
    if (this.#r.scope === "profile-maintenance" || this.#r.scope === "profile-upgrade"
      || this.#r.readyUpgrade !== undefined || this.#r.flatBackup !== undefined) return this;
    this.checks.assertExclusive();
    if (this.#r.scope === "profile-initialization") {
      if (this.#r.authority.assertProfileRuntime === undefined) throw new Error("profile-runtime-authority-unavailable");
      this.#r.authority.assertProfileRuntime();
    } else this.assertStoppedProfile(operation);
    return new RuntimeAdmission(issuanceToken, { ...this.#r.authority,
      assertHeld: () => {
        this.assertLive(); this.assertOfflineMaintenance(operation);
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
  #assertMachineRuntime(): void {
    this.assertWritable();
    if (this.#r.scope !== "installation") throw new Error("profile-machine-authority-required");
    this.lifetime.assertRuntimeAvailable();
  }
  deleteProfileAccount(profileId: string, epoch: number): void {
    this.#assertMachineRuntime();
    (this.#r.authority as InstallationLease).deleteProfileAccount(profileId, epoch);
  }
  abortUnpublishedProfile(operation: SignUpOperation, head?: Parameters<InstallationLease["abortUnpublishedProfile"]>[1]): boolean {
    this.#assertMachineRuntime();
    return (this.#r.authority as InstallationLease).abortUnpublishedProfile(operation, head);
  }
  readProfileRegistry(): ProfileRegistryDocument {
    if (!(#r in this) || this.#r.released) throw new Error("runtime-admission: missing or released admission");
    if (this.#r.scope !== "installation") {
      this.assertLive();
      throw new Error("profile-machine-authority-required");
    }
    return (this.#r.authority as InstallationLease).readProfileRegistry();
  }
  readProfileOperations(): readonly ProfileOperation[] {
    this.assertLive();
    if (this.#r.scope !== "installation") throw new Error("profile-machine-authority-required");
    return (this.#r.authority as InstallationLease).readProfileOperations();
  }
  async withDashboardRegistryProof<T>(check: () => T): Promise<T> {
    this.assertLive();
    if (this.#r.scope !== "installation") throw new Error("profile-machine-authority-required");
    return await (this.#r.authority as InstallationLease).withDashboardRegistryProof(() => {
      this.assertLive();
      return check();
    });
  }
  async withDashboardReadProof<T>(read: () => T): Promise<T> {
    const machine = this.#r.scope === "profile" ? this.#r.profileParent : undefined;
    return machine === undefined ? read() : await machine.withDashboardRegistryProof(read);
  }
  readStartupProfileIds(): readonly string[] {
    return this.#exclusiveInstallationLease().readStartupProfileIds();
  }
  assertBrowserRegistryCustody(): void {
    this.assertLive(); assertSourceClosuresProved(this.#r.sourceFailures);
    if (this.#r.scope === "profile-layout") throw new Error("fixed-layout-browser-mutation-refused");
    this.#r.profileParent?.assertBrowserRegistryCustody();
    this.lifetime.assertSourceCustody();
  }
  hasCurrentBrowserRegistry(): boolean {
    requireRuntimeAdmission(this); this.assertReadable(); assertSourceClosuresProved(this.#r.sourceFailures);
    switch (this.#r.scope) {
      case "profile-layout": case "stopped-control-inventory": case "flat-backup":
      case "synthetic": case "synthetic-verified-copy": case "synthetic-stopped-staged":
        this.checks.assertStorageRootsSafe(); return false;
      case "profile-ready-upgrade":
      case "installation": case "profile": case "profile-maintenance": case "profile-restore":
      case "profile-initialization": case "profile-upgrade": case "profile-settlement":
      case "profile-pending-logout-inventory": case "stopped-incomplete-profile-inventory":
        break;
      default: throw new Error("browser-registry-purpose-unavailable");
    }
    this.assertBrowserRegistryCustody(); this.captureBrowserRegistryContext(); return true;
  }
  captureBrowserRegistryContext() {
    this.assertLive();
    let machine: RuntimeAdmission = this.#r.profileParent ?? this;
    while (machine.#r.profileParent !== undefined) machine = machine.#r.profileParent;
    if (machine.#r.scope !== "installation") throw new Error("browser-registry-installation-required");
    const registry = this.#r.automaticRestore === undefined ? machine.readProfileRegistry() : undefined;
    return Object.freeze({ machineRoot: machine.#r.stateRoot, installationId: machine.locator.installationId,
      sessionGeneration: registry?.sessionGeneration ?? this.#r.automaticRestore?.profile.continuity.generation ?? (() => { throw new Error("profile-restore-epoch-unavailable"); })(), profileId: this.#r.profileBinding?.profileId ?? null });
  }
  assertBrowserRegistryLaunch(profileId: string, signup?: Readonly<{ operationId: string; accountId: string; providerGeneration: number }>): void {
    if (signup === undefined) {
      this.assertProfileRuntime();
      if (this.profileBinding.profileId !== profileId) throw new Error("browser-registry-profile-mismatch");
      return;
    }
    const operation = this.#browserRegistrySignup(profileId, signup);
    if (operation.kind === "sign-up" ? operation.phase !== "applying" || operation.onboarding?.abort !== undefined
      : operation.commit !== undefined || operation.abort !== undefined) throw new Error("browser-registry-signup-unavailable");
  }
  assertBrowserRegistryCleanup(profileId: string, signup: Readonly<{ operationId: string; accountId: string; providerGeneration: number }>): string {
    return canonicalJsonStringify(this.#browserRegistrySignup(profileId, signup));
  }
  /** The sign-up or Duo re-enrolment draft a setup browser root belongs to. */
  #browserRegistrySignup(profileId: string, signup: Readonly<{ operationId: string; accountId: string; providerGeneration: number }>): SignUpOperation | DuoReenrolOperation {
    this.#assertMachineRuntime();
    const file = readPrivateFile(join(this.#r.stateRoot, "machine", "operations", `${z.uuid().parse(signup.operationId)}.json`), { label: "lock", maxBytes: 1_048_576 });
    if (file === undefined) throw new Error("browser-registry-signup-unavailable");
    const operation = ProfileOperationSchema.parse(JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(file.bytes)));
    if (operation.kind === "logout") throw new Error("browser-registry-signup-unavailable");
    const draft = operation.kind === "sign-up" ? operation.onboarding : operation.draft;
    if (operation.profileId !== profileId || operation.operationId !== signup.operationId
      || operation.kind === "sign-up" && !(operation.phase === "applying" || operation.phase === "publishing")
      || draft?.accountId !== signup.accountId || draft.generation !== signup.providerGeneration) throw new Error("browser-registry-signup-unavailable");
    return operation;
  }
  hasCapturedAuthorityRestore(): boolean {
    this.assertLive();
    return this.#r.automaticRestore !== undefined && (this.#r.scope === "profile-restore" || this.#r.scope === "profile-maintenance");
  }
  assertAutomaticRestoreBrowserRegistry(): void {
    this.assertLive();
    if ((this.#r.scope !== "profile-restore" && this.#r.scope !== "profile-maintenance") || this.#r.automaticRestore === undefined) throw new Error("profile-restore-browser-custody-required");
    const operation = this.maintenanceOperation();
    this.assertOfflineMaintenance(operation);
    this.assertAuthorityRestoreCurrent(this.#r.automaticRestore, operation);
  }
  assertBrowserRegistryMaintenance(): OfflineMaintenanceOperation {
    const operation = this.maintenanceOperation();
    this.assertOfflineMaintenance(operation);
    return operation;
  }
  publishProfileRegistry(expected: ProfileRegistryDocument, document: ProfileRegistryDocument, reason?: ProfileSelectionChangeReason): void {
    this.#assertMachineRuntime();
    (this.#r.authority as InstallationLease).publishProfileRegistry(expected, document, reason);
  }
  publishProfileRegistration(profile: RuntimeAdmission, operation: SignUpOperation, proof?: StartupRegistrationProof): void {
    this.#assertMachineRuntime();
    if (profile.#r.profileParent !== this) throw new Error("profile-publication-owner-required");
    try { (this.#r.authority as InstallationLease).publishProfileRegistration(operation, profile, proof); }
    catch (error) {
      if (hasUnprovedSourceClosure(error)) retainUnprovedSourceOwners(error, { admission: { machine: this, profile } });
      throw error;
    }
  }
  readProfileRegistration(lease: InstallationLease, operation: SignUpOperation, publication: ProfilePublicationRead, proof?: StartupRegistrationProof) {
    requireRuntimeAdmission(this, publication);
    const machine = this.#r.profileParent;
    if (machine === undefined || machine.#r.authority !== lease || !(lease.lifetime instanceof RuntimeLifetimeLock)) throw new Error("profile-publication-owner-required");
    assertFinishedProfileOnboarding(operation);
    const captured = captureCanonicalCredentialPublication(machine, this, operation, publication), frame = captured.records.protected;
    if (frame === undefined) throw new Error("profile-registration-credentials-required");
    const staged = proof === undefined ? undefined : startupRegistrationProofs.get(proof);
    if (proof !== undefined && (staged === undefined || staged.lifetime !== machine.lifetime || staged.installationId !== machine.locator.installationId
      || staged.operation !== canonicalJsonStringify(operation) || canonicalJsonStringify(staged.source) !== canonicalJsonStringify(captured.source))) throw new Error("profile-startup-registration-proof-changed");
    const document = staged?.document ?? authenticateDocument(frame.value), latest = document.latestRequest;
    const schemaHash = staged?.document.record.protectedSchemaHash ?? PROTECTED_SETTINGS_SCHEMA_HASH;
    if (document.record.revision !== frame.revision || latest?.kind !== "apply" || operation.expectedRevision === undefined
      || latest.request.commandId !== operation.commandId || latest.request.writeId !== operation.writeId
      || latest.request.commandFingerprint !== operation.commandFingerprint || latest.request.updatedAt !== operation.createdAt
      || latest.request.expectedRevision !== operation.expectedRevision || latest.request.protectedSchemaHash !== schemaHash
      || document.record.revision !== operation.expectedRevision + 1 || document.history.length !== 1 || document.historyBaseRevision !== 1
      || document.retiredLegacy.commandIds.length !== 0 || document.retiredLegacy.writeIds.length !== 0 || document.retiredLegacy.valueIds.length !== 0) throw new Error("profile-registration-receipt-invalid");
    const email = document.record.entries.ucpathUserId?.value, password = document.record.entries.ucpathPassword?.value;
    if (email === undefined || password === undefined) throw new Error("profile-registration-input-required");
    const draft = operation.onboarding, key = draft?.attempts.findLast(attempt => attempt.generation === draft.generation && attempt.method === "key");
    const duo = DuoCredentialRecordSchema.parse(captured.records.duo?.value), credential = duo.credentials.find(credential => credential.state === "ready" && credential.credentialId === key?.ceremony?.credentialId);
    if (credential === undefined || key?.scope === undefined || canonicalJsonStringify(credential.scope) !== canonicalJsonStringify(key.scope)
      || captured.head.retired.includes(credential.credentialId) || captured.head.counters.some(counter => counter.credentialId === credential.credentialId && counter.publicKeySpki !== credential.publicKeySpki)) throw new Error("profile-registration-duo-required");
    validateDuoKeyPair(credential.privateKeyPkcs8, credential.publicKeySpki);
    machine.assertCanonicalCredentialCreation(this, operation, publication);
    const login = operation.relay === undefined
      ? { kind: "legacy" as const, email, password }
      : { kind: "relay" as const, ...operation.relay };
    return { revision: frame.revision, credentials: captured.source, login };
  }
  assertStoppedStartupRegistrationInspection(input: SignUpOperation) {
    this.checks.assertExclusive(); this.assertOfflineMaintenance(this.maintenanceOperation());
    if (this.#r.scope !== "installation") throw new Error("profile-startup-registration-machine-required");
    const operation = SignUpOperationSchema.parse(input);
    assertFinishedProfileOnboarding(operation);
    const file = readPrivateFile(join(this.#r.stateRoot, "machine", "operations", `${operation.operationId}.json`), { label: "lock", maxBytes: 1_048_576 });
    if (operation.phase !== "publishing" || file === undefined
      || canonicalJsonStringify(SignUpOperationSchema.parse(JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(file.bytes)))) !== canonicalJsonStringify(operation)) throw new Error("profile-startup-registration-operation-changed");
    const binding = { installationId: this.locator.installationId, profileId: operation.profileId }, profileRoot = join(this.#r.stateRoot, "profiles", operation.profileId);
    assertCanonicalProfileBinding(join(profileRoot, "state.db"), binding);
    return { operation, binding, machineRoot: this.#r.stateRoot, profileRoot };
  }
  readPendingLogoutProfileIds(): readonly string[] {
    this.assertReadable();
    if (this.#r.scope !== "installation") throw new Error("profile-logout-machine-required");
    const directory = join(this.#r.stateRoot, "machine", "operations");
    if (!existsSync(directory)) return [];
    return readdirSync(directory).filter(name => name.endsWith(".json")).flatMap(name => {
      const file = readPrivateFile(join(directory, name), { label: "lock", maxBytes: 1_048_576 });
      if (file === undefined) throw new Error("profile-logout-operation-missing");
      const operation = ProfileOperationSchema.parse(JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(file.bytes)));
      return operation.kind === "logout" && operation.phase !== "complete" ? [operation.profileId] : [];
    });
  }
  /** Profiles whose Duo re-enrolment recorded a commit intent that boot must reconcile before any session. */
  readDuoReenrolCommitProfileIds(): readonly string[] {
    this.assertReadable();
    if (this.#r.scope !== "installation") throw new Error("profile-duo-reenrol-machine-required");
    const directory = join(this.#r.stateRoot, "machine", "operations");
    if (!existsSync(directory)) return [];
    return readdirSync(directory).filter(name => name.endsWith(".json")).flatMap(name => {
      const file = readPrivateFile(join(directory, name), { label: "lock", maxBytes: 1_048_576 });
      if (file === undefined) throw new Error("profile-duo-reenrol-operation-missing");
      const operation = ProfileOperationSchema.parse(JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(file.bytes)));
      return operation.kind === "duo-reenrol" && operation.commit !== undefined ? [operation.profileId] : [];
    });
  }
  async captureStartupRegistrationProofs(): Promise<readonly StartupRegistrationProof[]> {
    this.checks.assertExclusive(); this.assertOfflineMaintenance(this.maintenanceOperation());
    if (this.#r.scope !== "installation") throw new Error("profile-startup-registration-machine-required");
    const directory = join(this.#r.stateRoot, "machine", "operations"), proofs: StartupRegistrationProof[] = [];
    if (!existsSync(directory)) return proofs;
    const { inspectProtectedSettingsSource } = await import("../configuration/protected-settings-upgrade.js");
    for (const name of readdirSync(directory).filter(name => name.endsWith(".json"))) {
      const file = readPrivateFile(join(directory, name), { label: "lock", maxBytes: 1_048_576 });
      if (file === undefined) throw new Error("profile-startup-registration-operation-missing");
      const operation = ProfileOperationSchema.parse(JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(file.bytes)));
      if (operation.kind !== "sign-up" || operation.onboarding?.finish === undefined) continue;
      const captured = captureStoppedStartupCredentialPublication(this, operation), frame = captured.records.protected;
      if (frame === undefined) throw new Error("profile-startup-registration-credentials-missing");
      const document = inspectProtectedSettingsSource(frame.value);
      if (document.record.revision !== frame.revision) throw new Error("profile-startup-registration-revision-invalid");
      if (document.schemaVersion === 4 && document.record.entries.timekeeperName?.value !== `${operation.firstName.charAt(0)}${operation.lastName.charAt(0)}`.toUpperCase()) throw new Error("profile-startup-registration-name-invalid");
      const proof = Object.freeze(StartupRegistrationProofSchema.parse({ operationId: operation.operationId }));
      startupRegistrationProofs.set(proof, { lifetime: this.lifetime, installationId: this.locator.installationId,
        operation: canonicalJsonStringify(operation), source: captured.source, document });
      proofs.push(proof);
    }
    return proofs;
  }
  beginProfileSignUp(fields: Omit<SignUpOperation, "operationId" | "profileId" | "commandId" | "writeId" | "schemaVersion" | "kind" | "phase" | "onboarding" | "credentials">): SignUpOperation {
    this.#assertMachineRuntime();
    return (this.#r.authority as InstallationLease).beginProfileSignUp(fields);
  }
  publishProfileOperation(operation: ProfileOperation | string): void {
    this.#assertMachineRuntime();
    (this.#r.authority as InstallationLease).publishProfileOperation(operation);
  }
  #captureProfileAccess(profileId: string): ProfileAccess {
      this.assertWritable();
      if (this.#r.scope !== "installation") throw new Error("profile-machine-authority-required");
      const root = this.stateRoot;
      const read = () => this.readProfileRegistry();
      const id = z.uuid().parse(profileId);
      const document = read();
      const row = document.profiles.find(entry => entry.profileId === id);
      const path = join(root, "machine", "operations");
      const operations = this.readProfileOperations();
      const pending = operations.filter((entry): entry is SignUpOperation => entry.kind === "sign-up" && entry.profileId === id);
      if (row === undefined && pending.length !== 1) throw new Error("profile-storage-claim-unregistered");
      if (row !== undefined && row.lifecycle !== "ready") throw new Error("profile-storage-claim-unavailable");
      const phase = pending.length === 1 ? "setup" : "runtime";
      const pendingOperation = pending[0];
      const operationIdentity = (operation: SignUpOperation) => ({ operationId: operation.operationId, profileId: operation.profileId,
        commandId: operation.commandId, writeId: operation.writeId, emailKey: operation.emailKey, firstName: operation.firstName,
        lastName: operation.lastName, createdAt: operation.createdAt, commandFingerprint: operation.commandFingerprint,
        credentials: { operationId: operation.credentials.operationId, keyId: operation.credentials.keyId, generation: operation.credentials.generation } });
      if (row === undefined && pendingOperation === undefined) throw new Error("profile-storage-claim-unregistered");
      const fingerprint = createHash("sha256").update(canonicalJsonStringify(phase === "setup" && pendingOperation !== undefined ? operationIdentity(pendingOperation) : {
        profileId: row?.profileId, createdAt: row?.createdAt, registration: row?.registration,
      })).digest("hex");
      return { profileId: id, phase, verify: (purpose, publication) => {
        if (purpose === "repair" && phase !== "runtime") throw new Error("profile-storage-claim-unavailable");
        if (publication !== undefined) {
          if (phase !== "setup" || pendingOperation === undefined) throw new Error("profile-credential-key-stage-owner-mismatch");
          publication.assertOperation(root, pendingOperation.operationId);
        }
        const current = publication === undefined ? read() : readProfilePublicationRegistry(publication);
        const registered = current.profiles.find(entry => entry.profileId === id);
        let authority: unknown;
        if (phase === "setup") {
          if (pendingOperation === undefined || row === undefined && registered !== undefined
            && (registered.registration.operationId !== pendingOperation.operationId || registered.registration.commandId !== pendingOperation.commandId
              || registered.registration.writeId !== pendingOperation.writeId || purpose !== "custody" && publication === undefined)) throw new Error("profile-storage-claim-changed");
          const file = readPrivateFile(join(path, `${pendingOperation.operationId}.json`), { label: "lock", maxBytes: 1_048_576 });
          if (file === undefined) throw new Error("profile-storage-claim-changed");
          const operation = SignUpOperationSchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(file.bytes)));
          if (purpose !== "custody" && (operation.onboarding?.abort !== undefined || publication === undefined && operation.phase !== "applying")) throw new Error("profile-setup-operation-not-current");
          authority = operationIdentity(operation);
        } else {
          if (registered === undefined) throw new Error("profile-storage-claim-changed");
          authority = { profileId: registered.profileId, createdAt: registered.createdAt, registration: registered.registration };
        }
        if (purpose !== "custody") {
          if (current.sessionGeneration !== document.sessionGeneration) throw new Error("profile-storage-claim-generation-changed");
          if (purpose === "runtime" && phase === "runtime" && current.activeProfileId !== id) throw new Error("profile-session-not-current");
          const currentOperations = this.readProfileOperations();
          // An open Duo re-enrolment keeps its profile's storage usable; only a repair of that profile waits for a recorded commit.
          if (currentOperations.some(operation => operation.kind === "logout" ? operation.phase !== "complete"
            : operation.kind === "duo-reenrol" ? purpose === "repair" && operation.profileId === id && operation.commit !== undefined
            : phase === "runtime" && (purpose !== "repair" || operation.profileId === id))
            || (phase === "setup" ? current.activeProfileId !== null && current.activeProfileId !== id
              : registered?.lifecycle !== "ready" || registered.credentialState !== "saved" || registered.registration.onboardingCompletion === undefined)) {
            throw new Error("profile-storage-claim-unavailable");
          }
        }
        if (createHash("sha256").update(canonicalJsonStringify(authority)).digest("hex") !== fingerprint) throw new Error("profile-storage-claim-changed");
      } };
    }
  #captureSettlementAccess(operationId: string): ProfileAccess {
    this.assertWritable();
    if (this.#r.scope !== "installation") throw new Error("profile-machine-authority-required");
    const id = z.uuid().parse(operationId);
    const read = () => {
      const document = this.readProfileRegistry();
      const file = readPrivateFile(join(this.#r.stateRoot, "machine", "operations", `${id}.json`), { label: "lock", maxBytes: 1_048_576 });
      if (file === undefined) throw new Error("profile-settlement-operation-unavailable");
      const operation = LogoutOperationSchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(file.bytes)));
      const row = document.profiles.find(entry => entry.profileId === operation.profileId);
      if (operation.operationId !== id || operation.phase === "complete" || row?.lifecycle !== "cancelling" && !(row?.lifecycle === "ready" && operation.settlement?.phase === "done")
        || document.activeProfileId !== null || document.sessionGeneration !== operation.sessionGeneration + 1) throw new Error("profile-settlement-operation-unavailable");
      return operation;
    };
    const original = read();
    return { profileId: original.profileId, phase: "settlement", operationId: id, verify: () => {
      const current = read();
      if (current.profileId !== original.profileId || current.at !== original.at || current.sessionGeneration !== original.sessionGeneration) throw new Error("profile-settlement-operation-changed");
    } };
  }
  assertColdPendingLogout(input: LogoutOperation): void {
    this.assertLive();
    if (this.#r.scope !== "installation") throw new Error("profile-logout-cold-machine-required");
    (this.#r.authority as InstallationLease).assertColdPendingLogout(input);
  }
  assertPendingLogoutNativeClose(machine: RuntimeAdmission, input: LogoutOperation): void {
    this.assertLive(); requireRuntimeAdmission(machine);
    if (this.#r.profileParent !== machine || this.#r.scope !== "profile" || machine.#r.scope !== "installation"
      || this.#r.profileBinding?.profileId !== input.profileId) throw new Error("profile-logout-native-owner-mismatch");
    const operation = LogoutOperationSchema.parse(input), document = machine.readProfileRegistry();
    const row = document.profiles.find(profile => profile.profileId === operation.profileId);
    if (document.sessionGeneration !== operation.sessionGeneration + 1 || document.activeProfileId !== null || row?.lifecycle !== "cancelling") throw new Error("profile-logout-native-epoch-changed");
    const file = readPrivateFile(join(machine.#r.stateRoot, "machine", "operations", `${operation.operationId}.json`), { label: "lock", maxBytes: 1_048_576 });
    if (file === undefined || canonicalJsonStringify(LogoutOperationSchema.parse(JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(file.bytes)))) !== canonicalJsonStringify(operation)) throw new Error("profile-logout-native-operation-changed");
    const lifetime = machine.lifetime;
    if (!(lifetime instanceof RuntimeLifetimeLock)) throw new Error("profile-logout-native-controller-required");
    lifetime.assertRuntimeAvailable();
  }
  forStoppedLogoutSettlement(owner: RuntimeAdmission, input: LogoutOperation, restore: OfflineMaintenanceOperation): RuntimeAdmission {
    this.assertLive(); requireRuntimeAdmission(owner);
    if (this.#r.scope !== "installation" || owner.#r.profileParent !== this || owner.#r.profileBinding?.profileId !== input.profileId
      || owner.#r.scope !== "profile" && owner.#r.scope !== "profile-settlement") throw new Error("profile-logout-settlement-owner-mismatch");
    const lifetime = this.lifetime, context = this.readInstallationContext();
    if (!(lifetime instanceof RuntimeLifetimeLock) || context === undefined) throw new Error("profile-logout-settlement-controller-required");
    lifetime.assertOfflineMaintenance(restore, context.workspace);
    assertOfflineMaintenanceForProcessRoot(restore, resolve(context.workspace, rebuildRuntimeIsolation.processLockRoot));
    const operation = deepFreeze(LogoutOperationSchema.parse(input)), lease = this.#r.authority as InstallationLease;
    const state = { operation, restore, witness: lease.capturePendingProfileLogout(operation) };
    const held = (publication?: ProfilePublicationRead) => {
      this.assertLive(); owner.assertLive();
      lifetime.assertOfflineMaintenance(restore, context.workspace); state.witness.assertHeld(publication);
    };
    held();
    const admission = new RuntimeAdmission(issuanceToken, { assertHeld: held, readInstallationContext: () => this.readInstallationContext(),
      retainSourceClosure: error => this.retainSourceClosure(error), release() {} }, owner.#r.stateRoot, owner.#r.artifactRoot,
      [join(owner.#r.stateRoot, "state.db")], "profile-pending-logout-inventory", "exclusive", this.#r.locator, owner.#r.profileBinding, this,
      { owner, operation: canonicalJsonStringify(operation) });
    admission.#r.stoppedLogout = state;
    return admission;
  }
  assertPendingLogoutPublicationOwner(lease: InstallationLease, restore: OfflineMaintenanceOperation, publication: ProfilePublicationRead): void {
    this.assertLive(publication);
    if (this.#r.stoppedLogout?.restore !== restore || (this.#r.profileParent === undefined || this.#r.profileParent.#r.authority !== lease)) throw new Error("profile-logout-publication-owner-mismatch");
  }
  commitPendingLogoutSettlement(next: LogoutOperation, source: AuthorityDatabase): void {
    const current = this.assertPendingLogoutSettlementDatabase(join(this.#r.stateRoot, "state.db"));
    const state = this.#r.stoppedLogout, parent = this.#r.profileParent;
    if (state === undefined || parent === undefined) throw new Error("profile-logout-settlement-required");
    const lease = parent.#r.authority as InstallationLease;
    try {
      lease.publishStoppedLogoutSettlement(this, current, next, state.restore, source);
      state.operation = deepFreeze(LogoutOperationSchema.parse(next));
      state.witness = lease.capturePendingProfileLogout(state.operation);
    } catch (error) {
      if (hasUnprovedSourceClosure(error)) { this.retainSourceClosure(error); retainUnprovedSourceOwners(error, { admission: this, restore: state.restore, database: source }); }
      throw error;
    }
  }
  assertPendingLogoutInspectionDatabase(path: string): void {
    this.checks.assertReadOnlyAuthorityDatabase(path);
    if (this.#r.scope !== "profile-pending-logout-inventory" || this.#r.pendingLogout?.copyPath !== path) throw new Error("profile-logout-inspection-copy-required");
  }
  completePendingLogout(source: AuthorityDatabase): void {
    const state = this.#r.stoppedLogout, parent = this.#r.profileParent;
    assertSourceClosuresProved(this.#r.sourceFailures);
    if (this.#r.released || this.#r.scope !== "profile-pending-logout-inventory" || state?.operation.settlement?.phase !== "done" || parent === undefined) throw new Error("profile-logout-completion-owner-required");
    (parent.#r.authority as InstallationLease).completeStoppedLogout(this, state.operation, state.restore, source);
  }
  assertPendingLogoutCompletionOwner(lease: InstallationLease, operation: LogoutOperation, restore: OfflineMaintenanceOperation): void {
    assertSourceClosuresProved(this.#r.sourceFailures);
    if (this.#r.released || this.#r.stoppedLogout?.restore !== restore || this.#r.stoppedLogout.operation.settlement?.phase !== "done"
      || this.#r.profileParent === undefined || this.#r.profileParent.#r.authority !== lease
      || canonicalJsonStringify(this.#r.stoppedLogout.operation) !== canonicalJsonStringify(operation)) throw new Error("profile-logout-completion-owner-required");
  }
  assertPendingLogoutSettlementDatabase(path: string): LogoutOperation {
    this.assertLive();
    if (this.#r.scope !== "profile-pending-logout-inventory" || this.#r.stoppedLogout === undefined || this.#r.pendingLogout?.copyPath !== undefined
      || resolve(path) !== path || path !== join(this.#r.stateRoot, "state.db")) throw new Error("profile-logout-settlement-required");
    return this.#r.stoppedLogout.operation;
  }
  assertStoppedProtectedSettingsUpgrade(): void {
    this.assertLive();
    if (this.#r.scope !== "profile-maintenance" || this.#r.mode !== "exclusive" || this.#r.profileParent === undefined
      || this.#r.protectedSettingsUpgrade === undefined || this.#r.protectedSettingsUpgrade.kind === "revoked") throw new Error("protected-settings-upgrade-stopped-owner-required");
    this.#r.profileParent.checks.assertExclusive();
    this.assertOfflineMaintenance(this.maintenanceOperation());
  }
  async qualifyStoppedProtectedSettingsUpgrade(input: Readonly<{ closure: StoppedBackupClosure; backupManifestPath: string;
    operation: OfflineMaintenanceOperation; clock: Clock; processLockRoot: string }>): Promise<void> {
    this.assertStoppedProtectedSettingsUpgrade();
    const { closure, backupManifestPath, operation, clock, processLockRoot } = input;
    const { assertStoppedBackupClosure } = await import("../maintenance/profile-inventory.js");
    const { verifyStoppedBackupManifestAtPath } = await import("../sqlite/backup-service.js");
    const { AuthorityDatabase } = await import("../sqlite/authority-database.js");
    const assertCurrent = () => {
      this.assertStoppedProtectedSettingsUpgrade();
      this.assertOfflineMaintenance(operation);
      assertStoppedBackupClosure(closure, this, operation);
      const backup = verifyStoppedBackupManifestAtPath(this, backupManifestPath).manifest;
      const source = AuthorityDatabase.inspectStoppedUpgrade(this, join(this.#r.stateRoot, "state.db"), processLockRoot, clock);
      if (backup.schemaVersion !== source.schemaVersion || backup.authorityGeneration !== source.authorityGeneration
        || backup.authorityContentFingerprint !== source.authorityContentFingerprint) throw new Error("protected-settings-upgrade-backup-mismatch");
      return { sourceFingerprint: source.authorityContentFingerprint, backupSha256: backup.sha256 };
    };
    assertCurrent();
    this.#r.protectedSettingsUpgrade = { kind: "backed", assertCurrent };
  }
  assertStoppedProtectedSettingsWrite(): Readonly<{ sourceFingerprint: string; backupSha256: string }> {
    this.assertStoppedProtectedSettingsUpgrade();
    const qualified = this.#r.protectedSettingsUpgrade;
    if (qualified?.kind !== "backed") throw new Error("protected-settings-upgrade-verified-backup-required");
    try { return qualified.assertCurrent(); }
    catch (error) { this.#r.protectedSettingsUpgrade = { kind: "revoked" }; throw error; }
  }
  #evidenceSchemaMac(statement: Omit<z.infer<typeof AuthorityEvidenceSchemaUpgradeRecordSchema>, "evidenceSchemaMac">): Buffer {
    this.assertReadable();
    if (statement.fromSchemaVersion !== statement.toSchemaVersion) throw new Error("evidence-schema-upgrade-version-mismatch");
    if (statement.evidenceSchemas.installationId !== this.profileBinding.installationId
      || statement.evidenceSchemas.profileId !== this.profileBinding.profileId) throw new Error("evidence-schema-conversion-foreign");
    let root = this.#r.profileParent;
    if (root === undefined) throw new Error("evidence-schema-conversion-installation-required");
    while (root.#r.profileParent !== undefined) root = root.#r.profileParent;
    if (root.#r.scope !== "installation") throw new Error("evidence-schema-conversion-machine-required");
    const pepper = readPrivateFile(join(root.#r.stateRoot, "machine", "profile-pepper"), { label: "lock", maxBytes: 32 });
    if (pepper === undefined || pepper.bytes.length !== 32) throw new Error("evidence-schema-conversion-key-required");
    return createHmac("sha256", pepper.bytes).update(`relay:evidence-schema-conversion-seal:v1\0${canonicalJsonStringify(statement)}`).digest();
  }
  sealStoppedEvidenceSchemaConversion(input: unknown): string {
    const qualified = this.assertStoppedProtectedSettingsWrite();
    const statement = AuthorityEvidenceSchemaUpgradeRecordSchema.omit({ evidenceSchemaMac: true }).parse(input);
    if (statement.upgradeId !== qualified.sourceFingerprint || statement.backup.sha256 !== qualified.backupSha256)
      throw new Error("evidence-schema-conversion-backup-changed");
    return this.#evidenceSchemaMac(statement).toString("hex");
  }
  assertEvidenceSchemaConversion(input: unknown): void {
    const record = AuthorityEvidenceSchemaUpgradeRecordSchema.parse(input), { evidenceSchemaMac, ...statement } = record;
    if (!timingSafeEqual(Buffer.from(evidenceSchemaMac, "hex"), this.#evidenceSchemaMac(statement))) throw new Error("evidence-schema-conversion-seal-invalid");
  }
  admitProfile(profileId: string): RuntimeAdmission {
    this.#assertMachineRuntime();
    return this.#admitProfile(this.#captureProfileAccess(profileId));
  }
  admitProfilePublication(operationId: string): RuntimeAdmission {
    this.#assertMachineRuntime();
    if (!(this.lifetime instanceof RuntimeLifetimeLock)) throw new Error("profile-publication-controller-required");
    const id = z.uuid().parse(operationId), file = readPrivateFile(join(this.#r.stateRoot, "machine", "operations", `${id}.json`), { label: "lock", maxBytes: 1_048_576 });
    if (file === undefined) throw new Error("profile-publication-operation-required");
    const operation = SignUpOperationSchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(file.bytes)));
    if (operation.operationId !== id || operation.phase !== "publishing" || operation.onboarding?.finish === undefined
      || operation.onboarding.abort !== undefined || operation.credentials.phase !== "ready") throw new Error("profile-publication-operation-required");
    const access = this.#captureProfileAccess(operation.profileId);
    if (access.phase !== "setup") throw new Error("profile-publication-operation-required");
    return this.#admitProfile(access, undefined, true);
  }
  admitProfileAbort(operationId: string): RuntimeAdmission {
    this.#assertMachineRuntime();
    if (!(this.lifetime instanceof RuntimeLifetimeLock)) throw new Error("profile-abort-controller-required");
    const id = z.uuid().parse(operationId), file = readPrivateFile(join(this.#r.stateRoot, "machine", "operations", `${id}.json`), { label: "lock", maxBytes: 1_048_576 });
    if (file === undefined) throw new Error("profile-abort-operation-required");
    const operation = SignUpOperationSchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(file.bytes)));
    if (operation.operationId !== id || operation.phase !== "applying" || operation.onboarding?.abort === undefined
      || operation.onboarding.finish !== undefined) throw new Error("profile-abort-operation-required");
    const access = this.#captureProfileAccess(operation.profileId);
    if (access.phase !== "setup") throw new Error("profile-abort-operation-required");
    return this.#admitProfile(access, undefined, true);
  }
  admitStoppedProfile(profileId: string, operation: OfflineMaintenanceOperation): RuntimeAdmission {
    this.checks.assertExclusive(); this.assertOfflineMaintenance(operation);
    const access = this.#captureProfileAccess(profileId);
    if (access.phase !== "runtime") throw new Error("profile-onboarding-incomplete");
    access.verify("runtime");
    return this.#admitProfile(access, operation);
  }
  admitStoppedProfileSettingsUpgrade(profileId: string, operation: OfflineMaintenanceOperation): RuntimeAdmission {
    this.checks.assertExclusive(); this.assertOfflineMaintenance(operation);
    const access = this.#captureProfileAccess(profileId);
    if (access.phase !== "runtime") throw new Error("profile-onboarding-incomplete");
    return this.#admitProfile(access, operation, false, "settings");
  }
  admitStoppedProfileBackup(profileId: string, operation: OfflineMaintenanceOperation): RuntimeAdmission {
    this.checks.assertExclusive(); this.assertOfflineMaintenance(operation);
    assertMaintenanceCustodyAvailable("backup");
    const access = this.#captureProfileAccess(profileId);
    if (access.phase !== "runtime") throw new Error("profile-onboarding-incomplete");
    return this.#admitProfile(access, operation, false, "backup");
  }
  admitProfileSettlement(operationId: string): RuntimeAdmission {
    return this.#admitProfile(this.#captureSettlementAccess(operationId));
  }
  admitStoppedProfileRepair(profileId: string, operation: OfflineMaintenanceOperation): RuntimeAdmission {
    this.checks.assertExclusive(); this.assertOfflineMaintenance(operation);
    const registry = this.readProfileRegistry();
    if (!registry.profiles.some(row => row.profileId === profileId && row.lifecycle === "ready" && row.credentialState === "saved")) throw new Error("profile-repair-registration-required");
    return this.#admitProfile(this.#captureProfileAccess(profileId), operation, false, "repair");
  }
  assertStoppedStartupRecoveryDatabase(path: string): void {
    if (this.#r.scope !== "profile-maintenance" || this.#r.repairSchemaVersion !== CURRENT_AUTHORITY_SCHEMA_VERSION
      || path !== join(this.#r.stateRoot, "state.db")) throw new Error("startup-recovery-admission-required");
    this.assertStoppedProfile(this.maintenanceOperation());
  }
  #admitProfile(claim: ProfileAccess, maintenance?: OfflineMaintenanceOperation, publication = false, stoppedPurpose?: "repair" | "backup" | "settings"): RuntimeAdmission {
    const repair = stoppedPurpose === "repair";
    this.assertWritable();
    if (this.#r.scope !== "installation") throw new Error("profile-machine-authority-required");
    const verifyStoppedClaim = () => {
      if (stoppedPurpose !== "settings") { claim.verify(repair ? "repair" : stoppedPurpose === undefined ? "runtime" : "issue"); return; }
      claim.verify("custody");
      const row = this.readProfileRegistry().profiles.find(row => row.profileId === claim.profileId);
      if (row?.lifecycle !== "ready" || row.credentialState !== "saved" || row.registration.onboardingCompletion === undefined) throw new Error("profile-settings-upgrade-registration-changed");
    };
    if (maintenance !== undefined) { this.assertOfflineMaintenance(maintenance); verifyStoppedClaim(); }
    else claim.verify(publication ? "custody" : "issue");
    const root = join(this.#r.stateRoot, "profiles", claim.profileId);
    let repairSchema: OpenableAuthoritySchemaVersion | undefined;
    this.checks.assertStateRoot(root);
    if (claim.phase === "setup" && !publication) {
      ensureChildDirectory(this.#r.stateRoot, join(this.#r.stateRoot, "profiles"), "profiles", 0o700, 0o700);
      ensureChildDirectory(join(this.#r.stateRoot, "profiles"), root, "profile", 0o700, 0o700);
      ensureChildDirectory(root, join(root, "artifacts"), "profile artifacts", 0o700, 0o700);
      if (existsSync(join(root, "state.db"))) {
        const observed = readProfileDatabaseBinding(join(root, "state.db"));
        if (observed.state === "bound") assertCanonicalProfileBinding(join(root, "state.db"), { installationId: this.locator.installationId, profileId: claim.profileId });
      }
    } else if (repair) {
      assertProfileRestoreDatabaseBinding(join(root, "state.db"), { installationId: this.locator.installationId, profileId: claim.profileId });
      repairSchema = z.literal(OPENABLE_AUTHORITY_SCHEMA_VERSIONS).parse(readProfileDatabaseBinding(join(root, "state.db")).schemaVersion);
    }
    else if (!publication && claim.phase === "runtime") assertLiveProfileDatabaseBinding(join(root, "state.db"), { installationId: this.locator.installationId, profileId: claim.profileId }, maintenance !== undefined);
    else if (!publication) assertCanonicalProfileBinding(join(root, "state.db"), { installationId: this.locator.installationId, profileId: claim.profileId });
    const ancestry = new Map<string, DirectoryIdentity>();
    noSymlinkAncestry(root, ancestry);
    let restoreCustody: { input: AuthorityRestoreInput; restore: OfflineMaintenanceOperation } | undefined;
    let restoreSettled = false;
    const assertHeld = (scope?: ProfilePublicationRead) => {
      this.assertLive();
      if (restoreSettled) throw new Error("profile-restore-context-expired");
      if (maintenance !== undefined) this.assertOfflineMaintenance(maintenance);
      if (restoreCustody !== undefined) {
        this.#exclusiveInstallationLease().assertProfileRestoreHeld(restoreCustody.input, restoreCustody.restore);
        return;
      }
      if (maintenance !== undefined) verifyStoppedClaim();
      const proof = outermostOperationProof();
      const verified = proof?.slots.get(PROFILE_CUSTODY_PROOF);
      if (verified instanceof WeakSet && verified.has(claim)) return;
      if (!noSymlinkAncestry(root, ancestry)) throw new Error("profile-storage-root-disappeared");
      claim.verify("custody", scope);
      if (proof === undefined) return;
      if (verified instanceof WeakSet) verified.add(claim);
      else proof.slots.set(PROFILE_CUSTODY_PROOF, new WeakSet([claim]));
    };
    const lease = this.#r.authority as InstallationLease;
    assertInstallationLease(lease);
    const admitted = new RuntimeAdmission(issuanceToken, { assertHeld,
      captureRestoreContext: credentials => this.#exclusiveInstallationLease().captureProfileRestore(claim.profileId, credentials),
      beginAuthorityRestore: (input, restore) => {
        if (input.profile.binding.profileId !== claim.profileId || input.profile.binding.installationId !== this.locator.installationId) throw new Error("profile-restore-binding-mismatch");
        this.#exclusiveInstallationLease().beginAuthorityRestore(input, restore);
        restoreCustody = { input, restore };
      },
      settleAuthorityRestore: (input, verify, restore) => {
        if (restoreCustody === undefined || restoreCustody.restore !== restore || canonicalJsonStringify(restoreCustody.input) !== canonicalJsonStringify(input)) throw new Error("profile-restore-custody-mismatch");
        this.#exclusiveInstallationLease().settleAuthorityRestore(input, verify, restore);
        restoreSettled = true;
      },
      assertAuthorityRestoreCurrent: (input, restore) => {
        if (restoreCustody === undefined || restoreCustody.restore !== restore || canonicalJsonStringify(restoreCustody.input) !== canonicalJsonStringify(input)) throw new Error("profile-restore-custody-mismatch");
        this.#exclusiveInstallationLease().assertProfileRestoreHeld(input, restore);
      },
      readAuthorityRestore: operationId => {
        if (restoreCustody?.input.operationId !== operationId) throw new Error("profile-restore-custody-mismatch");
        return this.#exclusiveInstallationLease().readAuthorityRestore(operationId);
      },
      assertProfileRuntime: publication => {
        if (restoreCustody !== undefined || restoreSettled) throw new Error("profile-restore-runtime-refused");
        if (stoppedPurpose === "settings" || repair) verifyStoppedClaim();
        else claim.verify(stoppedPurpose === undefined ? "runtime" : "issue", publication);
      },
      observeDashboardReadCustody: path => {
        const unchanged = lease.observeDashboardReadCustody(path);
        if (unchanged === undefined) return undefined;
        return () => {
          if (restoreCustody !== undefined || restoreSettled) throw new Error("profile-restore-runtime-refused");
          return unchanged();
        };
      },
      assertPendingLogoutCustody: operationId => {
        this.assertLive();
        if (restoreSettled) throw new Error("profile-restore-context-expired");
        if (restoreCustody !== undefined) {
          this.#exclusiveInstallationLease().assertProfileRestoreHeld(restoreCustody.input, restoreCustody.restore);
        } else if (!noSymlinkAncestry(root, ancestry)) throw new Error("profile-storage-root-disappeared");
        if (claim.phase !== "settlement" || claim.operationId !== operationId) throw new Error("profile-settlement-operation-unavailable");
      },
      readInstallationContext: () => this.readInstallationContext(), release() {} }, root, join(root, "artifacts"),
      [join(root, "state.db")], maintenance !== undefined ? "profile-maintenance" : claim.phase === "setup" ? "profile-initialization" : claim.phase === "settlement" ? "profile-settlement" : "profile", this.#r.mode, this.#r.locator,
      { installationId: this.locator.installationId, profileId: claim.profileId }, this);
    admitted.#r.repairSchemaVersion = repairSchema;
    if (stoppedPurpose === "settings") admitted.#r.protectedSettingsUpgrade = { kind: "inspection" };
    return admitted;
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
  assertFixedProcessLockRoot(workspaceRoot: string, processLockRoot: string): void {
    this.assertLive();
    if (this.#r.scope === "profile" || this.#r.scope === "profile-maintenance" || this.#r.scope === "profile-upgrade" || this.#r.scope === "profile-restore") {
      if (this.#r.profileParent === undefined) throw new Error("profile-parent-context-unavailable");
      this.#r.profileParent.assertFixedProcessLockRoot(workspaceRoot, processLockRoot);
      return;
    }
    if (this.#r.scope !== "installation") throw new Error("runtime-admission: installation lock authority required");
    const lease = this.#r.authority as InstallationLease;
    assertInstallationLease(lease);
    lease.assertFixedProcessLockRoot(workspaceRoot, processLockRoot);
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
  assertCanonicalCredentialCreation(profile: RuntimeAdmission, input: SignUpOperation, publication?: ProfilePublicationRead) {
    this.#assertMachineRuntime();
    if (profile.#r.released || profile.#r.profileParent !== this || profile.#r.scope !== "profile-initialization"
      || profile.#r.profileBinding?.profileId !== input.profileId || profile.#r.profileBinding.installationId !== this.#r.locator?.installationId
      || profile.#r.stateRoot !== join(this.#r.stateRoot, "profiles", input.profileId)) throw new Error("profile-credential-creation-owner-mismatch");
    if (publication !== undefined) publication.assertOperation(this.#r.stateRoot, input.operationId);
    assertCurrentProfileAccess(profile, publication);
    const operation = SignUpOperationSchema.parse(input);
    if (operation.onboarding?.abort !== undefined) throw new Error("profile-credential-creation-aborted");
    const file = readPrivateFile(join(this.#r.stateRoot, "machine", "operations", `${operation.operationId}.json`), { label: "lock", maxBytes: 1_048_576 });
    if (file === undefined || canonicalJsonStringify(SignUpOperationSchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(file.bytes)))) !== canonicalJsonStringify(operation)) throw new Error("profile-credential-creation-changed");
    return { operation, binding: profile.#r.profileBinding, machineRoot: this.#r.stateRoot, profileRoot: profile.#r.stateRoot };
  }

  assertCanonicalCredentialErasure(profile: RuntimeAdmission, input: SignUpOperation) {
    this.#assertMachineRuntime(); profile.assertLive();
    if (profile.#r.released || profile.#r.profileParent !== this || profile.#r.scope !== "profile-initialization"
      || profile.#r.profileBinding?.profileId !== input.profileId || profile.#r.profileBinding.installationId !== this.#r.locator?.installationId
      || profile.#r.stateRoot !== join(this.#r.stateRoot, "profiles", input.profileId)) throw new Error("profile-credential-erasure-owner-mismatch");
    const operation = SignUpOperationSchema.parse(input), document = this.readProfileRegistry();
    if (operation.phase !== "applying" || operation.onboarding?.abort === undefined || operation.onboarding.finish !== undefined
      || document.activeProfileId !== null || document.profiles.some(row => row.profileId === operation.profileId)) throw new Error("profile-credential-erasure-operation-required");
    const file = readPrivateFile(join(this.#r.stateRoot, "machine", "operations", `${operation.operationId}.json`), { label: "lock", maxBytes: 1_048_576 });
    if (file === undefined || canonicalJsonStringify(SignUpOperationSchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(file.bytes)))) !== canonicalJsonStringify(operation)) throw new Error("profile-credential-erasure-changed");
    return { operation, binding: profile.#r.profileBinding, machineRoot: this.#r.stateRoot, profileRoot: profile.#r.stateRoot };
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
  beginOfflineMaintenance(): OfflineMaintenanceOperation {
    this.assertLive();
    if (this.#r.profileParent !== undefined) return this.#r.profileParent.beginOfflineMaintenance();
    return this.#exclusiveInstallationLease().beginOfflineMaintenance();
  }

  fixedLayoutBindings(targetWorkspace: string): FixedLayoutIntent["bindings"] {
    return fixedLayoutBindings(this.#exclusiveInstallationLease(), targetWorkspace);
  }
  prepareFixedLayoutPublication(intent: FixedLayoutIntent, sources: readonly Readonly<{ admission: RuntimeAdmission; closure: StoppedBackupClosure }>[]): Promise<FixedLayoutPublication> {
    return prepareFixedLayoutPublication(this.#exclusiveInstallationLease(), this, this.maintenanceOperation(), intent, sources);
  }

  assertOfflineMaintenance(operation: OfflineMaintenanceOperation): void {
    this.assertLive();
    if (this.#r.profileParent !== undefined) { this.#r.profileParent.assertOfflineMaintenance(operation); return; }
    this.#exclusiveInstallationLease().assertOfflineMaintenance(operation);
  }

  acquireOfflineMaintenance(): OfflineMaintenanceOperation {
    this.assertLive();
    if (this.#r.profileParent !== undefined) return this.#r.profileParent.acquireOfflineMaintenance();
    const lease = this.#exclusiveInstallationLease();
    const issued = stoppedMaintenanceRestores.get(lease);
    if (issued !== undefined) { lease.assertOfflineMaintenance(issued); issued.assertAvailable(); return issued; }
    return lease.beginOfflineMaintenance();
  }

  maintenanceOperation(): OfflineMaintenanceOperation {
    this.assertLive();
    if (this.#r.profileParent !== undefined) return this.#r.profileParent.maintenanceOperation();
    return this.#exclusiveInstallationLease().offlineMaintenanceOperation();
  }

  #exclusiveInstallationLease(): ExclusiveInstallationLease {
    this.assertLive();
    if (this.#r.scope !== "installation" || this.#r.mode !== "exclusive") {
      throw new Error("runtime-admission: exclusive installation authority required");
    }
    const lease = this.#r.authority as ExclusiveInstallationLease;
    assertInstallationLease(lease);
    if (lease.mode !== "exclusive") throw new Error("runtime-admission: exclusive installation lease required");
    return lease;
  }

  captureProfileRestore(operation: OfflineMaintenanceOperation): ProfileRestoreContext {
    this.assertStoppedProfile(operation);
    assertMaintenanceCustodyAvailable("restore");
    if (this.#r.authority.captureRestoreContext === undefined) throw new Error("profile-restore-authority-required");
    const credentials = captureStoppedCanonicalCredentialHead(this, operation);
    this.assertStoppedProfile(operation);
    return this.#r.authority.captureRestoreContext(credentials);
  }
  beginAuthorityRestore(input: AuthorityRestoreInput, restore: OfflineMaintenanceOperation): void {
    this.checks.assertExclusive();
    if (this.#r.authority.beginAuthorityRestore === undefined) throw new Error("profile-restore-authority-required");
    this.#r.authority.beginAuthorityRestore(input, restore);
    this.#r.automaticRestore = deepFreeze(AuthorityRestoreInputSchema.parse(input));
  }
  settleAuthorityRestore(input: AuthorityRestoreInput, verify: AuthorityRestoreVerifier,
    restore: OfflineMaintenanceOperation): void {
    this.checks.assertExclusive();
    if (this.#r.authority.settleAuthorityRestore === undefined) throw new Error("profile-restore-authority-required");
    this.#r.authority.settleAuthorityRestore(input, verify, restore);
  }
  assertAuthorityRestoreCurrent(input: AuthorityRestoreInput, restore: OfflineMaintenanceOperation): void {
    this.checks.assertExclusive();
    if (this.#r.authority.assertAuthorityRestoreCurrent === undefined) throw new Error("profile-restore-authority-required");
    this.#r.authority.assertAuthorityRestoreCurrent(input, restore);
  }
  readAuthorityRestore(operationId: string): AuthorityRestoreInput {
    this.checks.assertExclusive();
    if (this.#r.authority.readAuthorityRestore === undefined) throw new Error("profile-restore-authority-required");
    return this.#r.authority.readAuthorityRestore(operationId);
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

  capturePendingLogoutSnapshot() {
    const path = join(this.#r.stateRoot, "state.db");
    const operation = this.assertPendingLogoutSettlementDatabase(path);
    const checkSource = () => {
      this.assertPendingLogoutSettlementDatabase(path);
      const file = fileStatus(path);
      if (!file.isFile() || (file.nlink !== 1 && file.nlink !== 1n) || privatePathRejects(path, file, "owner")
        || !sameDirectory({ device: file.dev, inode: file.ino }, operation.source.database)) throw new Error("profile-logout-native-source-changed");
    };
    checkSource();
    let snapshot: ReturnType<typeof createReadonlyAuthoritySnapshot> | undefined, admission: RuntimeAdmission | undefined;
    try {
      snapshot = createReadonlyAuthoritySnapshot(path);
      checkSource();
      admission = this.#verifiedReadOnlyCopy(snapshot.path, undefined, snapshot);
      const ownedSnapshot = snapshot, copy = admission;
      let disposalFailure: { error: unknown } | undefined;
      return Object.freeze({ snapshot: ownedSnapshot, admission: copy, dispose: () => {
        if (disposalFailure !== undefined) throw disposalFailure.error;
        try { copy.release(); ownedSnapshot.dispose(); }
        catch (error) {
          this.retainSourceClosure(error); retainUnprovedSourceOwners(error, { admission: { owner: this, copy }, snapshot: ownedSnapshot });
          disposalFailure = { error }; throw error;
        }
      } });
    } catch (error) {
      if (hasUnprovedSourceClosure(error)) {
        this.retainSourceClosure(error); retainUnprovedSourceOwners(error, { admission: { owner: this, admission }, snapshot }); throw error;
      }
      try { admission?.release(); snapshot?.dispose(); }
      catch (cleanup) {
        const failure = retainAuthoritySourceClosure([error, cleanup], { admission: { owner: this, admission }, snapshot });
        this.retainSourceClosure(failure); throw failure;
      }
      throw error;
    }
  }
  verifiedReadOnlyCopy(path: string, expectedSha256: string): RuntimeAdmission {
    if (this.#r.pendingLogout !== undefined) throw new Error("profile-pending-logout-copy-delegation-refused");
    return this.#verifiedReadOnlyCopy(path, expectedSha256);
  }
  async verifiedReadOnlyCopyAsync(path: string, expectedSha256: string): Promise<RuntimeAdmission> {
    if (this.#r.pendingLogout !== undefined) throw new Error("profile-pending-logout-copy-delegation-refused");
    const copy = await this.withDashboardReadProof(() => this.#prepareCopyAdmission(path, expectedSha256));
    const assertHeld = await this.withDashboardReadProof(copy.verifyAsync);
    return this.withDashboardReadProof(() => copy.issue(assertHeld));
  }
  #verifiedReadOnlyCopy(path: string, expectedSha256: string | undefined, snapshot?: ReturnType<typeof createReadonlyAuthoritySnapshot>): RuntimeAdmission {
    const copy = this.#prepareCopyAdmission(path, expectedSha256, snapshot);
    return copy.issue(copy.verifySync);
  }
  #prepareCopyAdmission(path: string, expectedSha256: string | undefined, snapshot?: ReturnType<typeof createReadonlyAuthoritySnapshot>) {
    this.assertReadable();
    if (snapshot !== undefined) {
      this.assertPendingLogoutSettlementDatabase(join(this.#r.stateRoot, "state.db"));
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

  resumeProfileAuthorityRestore(operationId: string, restore: OfflineMaintenanceOperation): RuntimeAdmission {
    const lease = this.#exclusiveInstallationLease();
    const input = lease.readAuthorityRestore(operationId);
    let settled = false;
    const held = () => {
      if (settled) throw new Error("profile-restore-context-expired");
      this.assertLive(); lease.assertProfileRestoreHeld(input, restore);
    };
    const root = join(this.#r.stateRoot, "profiles", input.profile.binding.profileId);
    const recovered = new RuntimeAdmission(issuanceToken, { assertHeld: held,
      readInstallationContext: () => this.readInstallationContext(),
      assertAuthorityRestoreCurrent: (binding, handle) => { held(); if (handle !== restore || canonicalJsonStringify(binding) !== canonicalJsonStringify(input)) throw new Error("profile-restore-custody-mismatch"); },
      readAuthorityRestore: id => { held(); if (id !== operationId) throw new Error("profile-restore-custody-mismatch"); return input; },
      settleAuthorityRestore: (binding, verify, handle) => {
        held();
        if (handle !== restore || canonicalJsonStringify(binding) !== canonicalJsonStringify(input)) throw new Error("profile-restore-custody-mismatch");
        lease.settleAuthorityRestore(binding, verify, handle); settled = true;
      }, release: () => this.release() }, root, join(root, "artifacts"), [join(root, "state.db")], "profile-restore", "exclusive", this.#r.locator, input.profile.binding, this);
    recovered.#r.automaticRestore = input;
    return recovered;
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
  #installationRootLifetime(): RuntimeLifetimeLock {
    this.assertLive();
    if (this.#r.scope !== "installation") throw new Error("profile-machine-authority-required");
    const lifetime = (this.#r.authority as InstallationLease).lifetime;
    if (!(lifetime instanceof RuntimeLifetimeLock)) throw new Error("exclusive-root-lifetime-required");
    lifetime.assertHeld();
    return lifetime;
  }
  beginStoppedMachineControlUpgrade(restore: OfflineMaintenanceOperation): StoppedProfileControlUpgradeAdmission {
    this.assertLive();
    this.checks.assertExclusive();
    if (this.#r.scope !== "installation") throw new Error("profile-control-upgrade-machine-membership-unknown");
    const context = this.readInstallationContext();
    if (context === undefined) throw new Error("profile-control-upgrade-machine-membership-unknown");
    return acquireStoppedProfileControlUpgrade(context.workspace, restore, this.#installationRootLifetime(), this.#r.authority as InstallationLease);
  }
  static fromInstallationLease(lease: InstallationLease): RuntimeAdmission {
    assertInstallationLease(lease);
    const { stateRoot, artifactRoot } = lease.locator;
    return new RuntimeAdmission(issuanceToken, lease, stateRoot, artifactRoot,
      [join(stateRoot, "state.db")], "installation", lease.mode, lease.locator);
  }

  #stoppedMachineMaintenance(): { lease: InstallationLease; restore: OfflineMaintenanceOperation } {
    this.assertLive();
    this.checks.assertExclusive();
    if (this.#r.scope !== "installation") throw new Error("profile-control-upgrade-machine-membership-unknown");
    const lease = this.#r.authority as InstallationLease;
    const restore = stoppedMaintenanceRestores.get(lease);
    if (restore === undefined) throw new Error("profile-control-upgrade-machine-membership-unknown");
    return { lease, restore };
  }
  forStoppedIncompleteProfileInventory(profileId: string): RuntimeAdmission {
    const { lease, restore } = this.#stoppedMachineMaintenance();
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
    const { lease, restore } = this.#stoppedMachineMaintenance();
    const { upgradeBrowserRoots } = await import("../maintenance/browser-root-upgrade.js");
    return upgradeBrowserRoots(lease, restore, createProbe, clock);
  }
  async startCleanFlatStore(browserClosure: ProfileBrowserClosure): Promise<void> {
    const { lease, restore } = this.#stoppedMachineMaintenance();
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
    const { lease } = this.#stoppedMachineMaintenance();
    assertMaintenanceCustodyAvailable("backup");
    if (lease.flatStoreMigrationPending()) throw new Error("flat-start-clean-pending");
    return this.#forStoppedFlatSource();
  }
  async #forStoppedFlatSource(): Promise<RuntimeAdmission> {
    const { lease, restore } = this.#stoppedMachineMaintenance(), context = lease.readInstallationContext();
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
    if (!this.requiresFlatStoreMigration()) throw new Error("flat-backup-source-required");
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
    const { lease, restore } = this.#stoppedMachineMaintenance();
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
  requiresFlatStoreMigration(): boolean {
    this.assertLive();
    if (this.#r.scope !== "installation") throw new Error("profile-machine-authority-required");
    return (this.#r.authority as InstallationLease).requiresFlatStoreMigration();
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
    return Object.freeze({ admission: admission.resumeProfileAuthorityRestore(operationId, restore), input: lease.readAuthorityRestore(operationId) });
  } catch (error) {
    if (hasUnprovedSourceClosure(error)) throw retainAuthoritySourceClosure([error], { admission: lease, restore });
    try { restore.release(); lease.release(); }
    catch (cleanup) { throw retainAuthoritySourceClosure([error, cleanup], { admission: lease, restore }); }
    throw error;
  }
}
