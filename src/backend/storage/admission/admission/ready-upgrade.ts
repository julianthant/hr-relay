import type { BigIntStats, Stats } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { CURRENT_AUTHORITY_SCHEMA_VERSION, isOpenableAuthoritySchemaVersion, isUpgradeableAuthoritySchemaVersion, type MaintenanceAuthoritySchemaVersion } from "../../../../models/config/authority-schema-versions.js";
import type { HostConfigFacts } from "../../../../models/config/host-display.js";
import type { LogoutOperation, ProfileDatabaseBinding } from "../../../../models/profiles/profile.js";
import type { Clock } from "../../../../rules/time/clock.js";
import { rebuildRuntimeIsolation } from "../../../app/config/runtime-isolation.js";
import { noSymlinkAncestry, type DirectoryIdentity } from "../../configuration/credential-safe-file.js";
import { fileChanged, fileModified, fileStatus } from "../../file-identity.js";
import { assertMaintenanceCustodyAvailable } from "../../maintenance/custody-availability.js";
import type { ProfileBrowserClosure } from "../../maintenance/profile-inventory.js";
import { hasUnprovedSourceClosure, retainAuthoritySourceClosure } from "../../source-closure.js";
import { assertCanonicalProfileBinding, readProfileDatabaseBinding } from "../../sqlite/profile-local-databases.js";
import type { RuntimeAdmission } from "../admission.js";
import type { ExclusiveInstallationLease, InstallationLease } from "../installation.js";
import type { OfflineMaintenanceOperation } from "../lifetime-lock.js";
import { assertOfflineMaintenanceForProcessRoot } from "../process-root.js";
import { recordOf, type IssueAdmission, type ReadyProfileUpgrade } from "./admission-record.js";
import { backupMembers } from "./authority-backup.js";
import { readLaneFacet } from "./liveness-scope.js";
import { exclusiveInstallationLease } from "./machine-lease.js";
import { captureProfileAccess, type ProfileAccess } from "./profile-access.js";
import { settingsUpgradeMembers } from "./settings-upgrade.js";

type Purpose = ReadyProfileUpgrade["purpose"];
type ReadyArgs = { plan?: boolean; browserClosure: ProfileBrowserClosure; profileId: string; restore: OfflineMaintenanceOperation; clock: Clock; hostFacts: HostConfigFacts };
type ReadyInput = Readonly<{ plan: boolean; browserClosure: ProfileBrowserClosure; profileId: string | undefined; restore: OfflineMaintenanceOperation | undefined;
  clock: Clock | undefined; hostFacts: HostConfigFacts | undefined; purpose: Purpose }>;
type ReadySource = Readonly<{ lease: ExclusiveInstallationLease; claim: ProfileAccess | undefined; workspace: string; processLockRoot: string;
  restore: OfflineMaintenanceOperation; root: string; artifacts: string; path: string; id: string; binding: ProfileDatabaseBinding; schemaVersion: MaintenanceAuthoritySchemaVersion;
  ancestry: Map<string, DirectoryIdentity>; physical: Stats | BigIntStats; capture: ReadyProfileUpgrade["capture"]; clock: Clock; hostFacts: HostConfigFacts }>;
type Qualification = ReadyProfileUpgrade["qualification"];
type Inspection = Readonly<{ admission: RuntimeAdmission; source: ReadySource; purpose: Purpose; browserClosure: ProfileBrowserClosure; assertHeld: () => void;
  plan: boolean; qualification: Qualification }>;

type StoppedProfileUpgrade = {
  (): RuntimeAdmission;
  (args: ReadyArgs): Promise<RuntimeAdmission>;
};

function conversionUpgrade(self: RuntimeAdmission): RuntimeAdmission {
  const r = recordOf(self);
  self.checks.assertExclusive();
  if (r.scope !== "profile-initialization" && r.scope !== "profile-upgrade") throw new Error("profile-initialization-authority-required");
  const operation = self.machine.maintenanceOperation();
  const stopped = self.stopped.forStoppedMaintenance(operation);
  try {
    stopped.assertReadable();
    if (readProfileDatabaseBinding(join(r.stateRoot, "state.db")).state !== "unbound") throw new Error("profile-stopped-conversion-not-required");
    return stopped;
  } catch (error) { if (stopped !== self) stopped.release(); throw error; }
}

function readyInput(args: ReadyArgs, purpose: Purpose): ReadyInput {
  const { browserClosure, profileId, restore, clock, hostFacts } = args;
  return { browserClosure, profileId, restore, clock, hostFacts, purpose, plan: args.plan ?? false };
}

function stoppedProfileUpgrade(self: RuntimeAdmission, issue: IssueAdmission): StoppedProfileUpgrade {
  function upgrade(): RuntimeAdmission;
  function upgrade(args: ReadyArgs): Promise<RuntimeAdmission>;
  function upgrade(...args: [] | [ReadyArgs]): RuntimeAdmission | Promise<RuntimeAdmission> {
    return args.length === 0 ? conversionUpgrade(self) : readyStoppedProfileUpgrade(self, issue, readyInput(args[0], "manual"));
  }
  return upgrade;
}

function readySource(self: RuntimeAdmission, input: ReadyInput): ReadySource {
  const lease = exclusiveInstallationLease(self);
  const { profileId, restore, clock, hostFacts, purpose } = input;
  if (profileId === undefined || restore === undefined || clock === undefined || hostFacts === undefined) throw new Error("profile-stopped-upgrade-runtime-claim-required");
  const id = z.uuid().parse(profileId);
  const claim = purpose === "manual" ? captureProfileAccess(self, id) : undefined;
  if (claim !== undefined && claim.phase !== "runtime") throw new Error("profile-stopped-upgrade-runtime-claim-required");
  claim?.verify("issue");
  const context = lease.readInstallationContext();
  const processLockRoot = resolve(context.workspace, rebuildRuntimeIsolation.processLockRoot);
  lease.assertFixedProcessLockRoot(context.workspace, processLockRoot);
  lease.assertOfflineMaintenance(restore);
  assertOfflineMaintenanceForProcessRoot(restore, processLockRoot);
  if (purpose === "layout") assertMaintenanceCustodyAvailable("layout-migration");
  const root = join(recordOf(self).stateRoot, "profiles", id), artifacts = join(root, "artifacts");
  const path = join(root, "state.db");
  const binding = { installationId: self.locator.installationId, profileId: id };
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
  return { lease, claim, workspace: context.workspace, processLockRoot, restore, root, artifacts, path, id, binding, schemaVersion: observed.schemaVersion, ancestry, physical, capture, clock, hostFacts };
}

function heldCheck(self: RuntimeAdmission, source: ReadySource, qualification: Qualification): () => void {
  const { lease, workspace, processLockRoot, restore, claim, capture, root, artifacts, ancestry, path, physical } = source;
  return () => {
    if (qualification.current.kind === "revoked") throw new Error("profile-stopped-upgrade-source-changed");
    try {
      self.assertLive();
      lease.assertFixedProcessLockRoot(workspace, processLockRoot);
      assertOfflineMaintenanceForProcessRoot(restore, processLockRoot);
      claim?.verify("issue");
      capture.assertHeld();
      if (!noSymlinkAncestry(root, ancestry) || !noSymlinkAncestry(artifacts, ancestry)) throw new Error("profile-stopped-upgrade-root-changed");
      const current = fileStatus(path, true);
      if (current === undefined || !current.isFile() || current.isSymbolicLink() || (current.nlink !== 1 && current.nlink !== 1n)
        || current.dev !== physical.dev || current.ino !== physical.ino || current.uid !== physical.uid || current.mode !== physical.mode) throw new Error("profile-stopped-upgrade-source-changed");
    } catch (error) { qualification.current = { kind: "revoked" }; throw error; }
  };
}

async function qualifyReadySource(self: RuntimeAdmission, inspection: Inspection): Promise<void> {
  const { admission, source, purpose, browserClosure, assertHeld, qualification } = inspection;
  const { clock, hostFacts } = source;
  const assertUnpublishedSource = () => {
    assertHeld();
    const current = fileStatus(source.path);
    if (current.size !== source.physical.size || fileModified(current) !== fileModified(source.physical) || fileChanged(current) !== fileChanged(source.physical)) throw new Error("profile-stopped-upgrade-source-changed");
  };
  const { stoppedUpgradeInspection } = await import("../../sqlite/authority-database/stopped-upgrade-inspection.js");
  assertUnpublishedSource();
  const before = stoppedUpgradeInspection.inspectStoppedUpgrade({ admission, path: source.path, processLockRoot: source.processLockRoot, clock, snapshotLifetime: "reader" });
  const { readStoppedProfileUpgradeInventory, readStoppedProfileLayoutInventory, probeStoppedProfileBrowsersClosed } = await import("../../maintenance/profile-inventory.js");
  assertUnpublishedSource();
  await probeStoppedProfileBrowsersClosed(admission, clock, browserClosure);
  if (!inspection.plan && purpose !== "layout") await admission.stopped.reclaimBeforeInventory(before.authorityContentFingerprint);
  (purpose === "layout" ? readStoppedProfileLayoutInventory : readStoppedProfileUpgradeInventory)({ machine: self, admission, clock, hostFacts, browserClosure });
  const after = stoppedUpgradeInspection.inspectStoppedUpgrade({ admission, path: source.path, processLockRoot: source.processLockRoot, clock });
  if (before.schemaVersion !== source.schemaVersion || before.authorityGeneration !== after.authorityGeneration
    || before.authorityContentFingerprint !== after.authorityContentFingerprint) throw new Error("profile-stopped-upgrade-source-changed");
  qualification.current = { kind: "qualified", sourceFingerprint: before.authorityContentFingerprint };
  assertHeld();
}

async function readyStoppedProfileUpgrade(self: RuntimeAdmission, issue: IssueAdmission, input: ReadyInput): Promise<RuntimeAdmission> {
  const source = readySource(self, input);
  const qualification: Qualification = { current: { kind: "inspection" } };
  const assertHeld = heldCheck(self, source, qualification);
  assertHeld();
  const admission = issue({ authority: { assertHeld, readInstallationContext: () => self.readInstallationContext(), release() {} },
    stateRoot: source.root, artifactRoot: source.artifacts, authorityDatabasePaths: [source.path], scope: "profile-ready-upgrade", mode: "exclusive",
    locator: recordOf(self).locator, binding: source.binding, profileParent: self,
    readyUpgrade: { purpose: input.purpose, sourcePath: source.path, processLockRoot: source.processLockRoot, sourceSchemaVersion: source.schemaVersion, qualification, capture: source.capture } });
  try {
    await qualifyReadySource(self, { admission, source, purpose: input.purpose, plan: input.plan, browserClosure: input.browserClosure, assertHeld, qualification });
    return admission;
  } catch (error) {
    if (hasUnprovedSourceClosure(error)) {
      admission.retainSourceClosure(error);
      throw retainAuthoritySourceClosure([error], { admission, restore: source.restore });
    }
    try { admission.release(); }
    catch (cleanup) { throw retainAuthoritySourceClosure([error, cleanup], { admission, restore: source.restore }); }
    throw error;
  }
}

function assertStoppedProfileUpgrade(self: RuntimeAdmission, path: string, processLockRoot: string): void {
  const r = recordOf(self);
  if (r.scope === "profile-maintenance") {
    self.checks.assertReadOnlyAuthorityDatabase(path);
    const context = self.readInstallationContext();
    if (context === undefined) throw new Error("profile-parent-context-unavailable");
    self.machine.assertFixedProcessLockRoot(context.workspace, processLockRoot);
    return;
  }
  if (r.flatBackup !== undefined) throw new Error("flat-backup-upgrade-refused");
  if (r.readyUpgrade !== undefined) {
    self.assertLive();
    if (r.readyUpgrade.copyPath !== undefined || path !== r.readyUpgrade.sourcePath
      || processLockRoot !== r.readyUpgrade.processLockRoot) throw new Error("profile-stopped-upgrade-source-refused");
    return;
  }
  self.checks.assertExclusive();
  self.checks.assertAuthorityDatabase(path);
}

function assertReadyStoppedProfileOwner(self: RuntimeAdmission, machine: RuntimeAdmission, purpose: Purpose): void {
  self.assertLive();
  const r = recordOf(self);
  if (r.readyUpgrade === undefined || r.readyUpgrade.copyPath !== undefined || r.profileParent !== machine
    || r.readyUpgrade.purpose !== purpose) throw new Error("profile-stopped-upgrade-owner-required");
  assertStoppedProfileUpgrade(self, r.readyUpgrade.sourcePath, r.readyUpgrade.processLockRoot);
}

function assertReadyStoppedProfileUpgradeOwner(self: RuntimeAdmission, machine: RuntimeAdmission): "manual" | "startup" {
  const purpose = recordOf(self).readyUpgrade?.purpose;
  if (purpose !== "manual" && purpose !== "startup") throw new Error("profile-stopped-upgrade-owner-required");
  assertReadyStoppedProfileOwner(self, machine, purpose);
  return purpose;
}

function stoppedUpgradeLogout(self: RuntimeAdmission): LogoutOperation | undefined {
  self.assertLive();
  const upgrade = recordOf(self).readyUpgrade;
  return upgrade !== undefined && upgrade.purpose !== "manual" && upgrade.copyPath === undefined ? upgrade.capture.logout : undefined;
}

function assertStartupUpgradeLease(self: RuntimeAdmission, lease: InstallationLease): void {
  self.assertLive();
  const r = recordOf(self);
  if (r.readyUpgrade?.purpose !== "startup" || r.readyUpgrade.copyPath !== undefined
    || r.profileParent === undefined || recordOf(r.profileParent).authority !== lease) throw new Error("profile-startup-upgrade-lease-required");
}

async function completeStartupUpgradeLogout(self: RuntimeAdmission): Promise<void> {
  const operation = stoppedUpgradeLogout(self), upgrade = recordOf(self).readyUpgrade;
  if (operation?.settlement === undefined || upgrade?.purpose !== "startup") return;
  assertMaintenanceCustodyAvailable("schema-upgrade");
  const { AuthorityDatabase } = await import("../../sqlite/authority-database.js");
  const conversion = await AuthorityDatabase.stopped.prepareStartupLogoutConversion(self, operation);
  if (conversion !== undefined) upgrade.capture.settleLogout(conversion);
}

function assertProfileMigration(self: RuntimeAdmission, path: string, sourceVersion: number, sourceFingerprint?: string): "ready" | "setup" {
  const upgrade = recordOf(self).readyUpgrade;
  if (upgrade === undefined) {
    self.checks.assertProfileInitialization();
    return "setup";
  }
  if (upgrade.purpose === "layout") throw new Error("fixed-layout-schema-mutation-refused");
  assertStoppedProfileUpgrade(self, path, upgrade.processLockRoot);
  if (!isUpgradeableAuthoritySchemaVersion(upgrade.sourceSchemaVersion) || sourceVersion !== upgrade.sourceSchemaVersion) throw new Error("profile-stopped-upgrade-version-refused");
  const proof = upgrade.qualification.current;
  if (proof.kind !== "qualified" || sourceFingerprint !== undefined && sourceFingerprint !== proof.sourceFingerprint) {
    upgrade.qualification.current = { kind: "revoked" };
    throw new Error("profile-stopped-upgrade-source-changed");
  }
  return "ready";
}

export type AdmissionUpgrade = ReturnType<typeof createUpgrade>;

export function createUpgrade(self: RuntimeAdmission, issue: IssueAdmission) {
  const ready = (purpose: Purpose) => (args: ReadyArgs) => readyStoppedProfileUpgrade(self, issue, readyInput(args, purpose));
  const upgrade = {
    forStoppedProfileUpgrade: stoppedProfileUpgrade(self, issue),
    forStoppedProfileLayout: ready("layout"),
    forStartupProfileUpgrade: ready("startup"),
    assertStoppedProfileUpgrade: (path: string, processLockRoot: string) => { assertStoppedProfileUpgrade(self, path, processLockRoot); },
    assertReadyStoppedProfileUpgradeOwner: (machine: RuntimeAdmission) => assertReadyStoppedProfileUpgradeOwner(self, machine),
    assertReadyStoppedProfileLayoutOwner: (machine: RuntimeAdmission) => { assertReadyStoppedProfileOwner(self, machine, "layout"); },
    preservesUnfinishedProfileState: () => {
      self.assertLive();
      const purpose = recordOf(self).readyUpgrade?.purpose;
      return purpose === "startup" || purpose === "layout";
    },
    stoppedUpgradeLogout: () => stoppedUpgradeLogout(self),
    assertStartupUpgradeLease: (lease: InstallationLease) => { assertStartupUpgradeLease(self, lease); },
    completeStartupUpgradeLogout: () => completeStartupUpgradeLogout(self),
    assertProfileMigration: (path: string, sourceVersion: number, sourceFingerprint?: string) => assertProfileMigration(self, path, sourceVersion, sourceFingerprint),
    ...backupMembers(self),
    ...settingsUpgradeMembers(self),
  };
  return Object.freeze(recordOf(self).scope === "read-lane" ? readLaneFacet(upgrade) : upgrade);
}
