import { isOpenableAuthoritySchemaVersion } from "../../../../models/config/authority-schema-versions.js";
import { readdirSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { rebuildRuntimeIsolation } from "../../../app/config/runtime-isolation.js";
import { requireFixedLayoutProfileClaim, type FixedLayoutActivation } from "../../maintenance/fixed-layout.js";
import type { AuthorityDatabase as LiveDatabase } from "../../sqlite/authority-database.js";
import { assertProfileRestoreDatabaseBinding } from "../../sqlite/profile-local-databases.js";
import type { RuntimeAdmission } from "../admission.js";
import { requireRuntimeAdmission } from "../admission-identity.js";
import type { StoppedControlProfileInventory } from "../installation.js";
import { RuntimeLifetimeLock, type OfflineMaintenanceOperation } from "../lifetime-lock.js";
import { assertOfflineMaintenanceForProcessRoot } from "../process-root.js";
import { recordOf, type IssueAdmission } from "./admission-record.js";
import { flatStoreMembers } from "./flat-store.js";
import { incompleteProfileMembers } from "./incomplete-profile.js";
import { readLaneFacet } from "./liveness-scope.js";

const RestoreCopyName = /^\.restore-[0-9a-f-]{36}\.sqlite\.tmp$/u;

function fixedLayoutSource(self: RuntimeAdmission) {
  self.assertLive();
  const r = recordOf(self);
  if (r.scope !== "profile-layout" || r.layoutClaim === undefined || r.profileParent === undefined) throw new Error("fixed-layout-admission-required");
  return requireFixedLayoutProfileClaim(r.layoutClaim, r.profileParent);
}

function fixedLayoutActivation(self: RuntimeAdmission): FixedLayoutActivation {
  return fixedLayoutSource(self).activation;
}

function assertFixedLayoutDatabase(self: RuntimeAdmission, path: string): void {
  const source = fixedLayoutSource(self);
  if (path !== join(source.stateRoot, "state.db") || recordOf(self).stateRoot !== source.stateRoot) throw new Error("fixed-layout-database-path-refused");
}

function assertProfileRestoreOwner(self: RuntimeAdmission, path: string): void {
  self.checks.assertExclusive();
  const r = recordOf(self);
  if (r.scope !== "profile" && r.scope !== "profile-maintenance") throw new Error("profile-bound-authority-required");
  if (resolve(path) !== join(r.stateRoot, "state.db")) throw new Error("profile-restore-authority-path-refused");
  self.checks.assertStateRoot(path);
}

function assertProfileRuntimeAuthority(self: RuntimeAdmission): void {
  const { authority } = recordOf(self);
  if (authority.assertProfileRuntime === undefined) throw new Error("profile-runtime-authority-unavailable");
  authority.assertProfileRuntime();
}

function assertStoppedProfile(self: RuntimeAdmission, operation: OfflineMaintenanceOperation): void {
  self.checks.assertExclusive();
  const r = recordOf(self);
  if (r.scope !== "profile" && r.scope !== "profile-maintenance") throw new Error("profile-bound-authority-required");
  self.machine.assertOfflineMaintenance(operation);
  assertProfileRuntimeAuthority(self);
}

function forStoppedMaintenance(self: RuntimeAdmission, issue: IssueAdmission, operation: OfflineMaintenanceOperation): RuntimeAdmission {
  self.machine.assertOfflineMaintenance(operation);
  const r = recordOf(self);
  if (r.scope === "profile-maintenance" || r.scope === "profile-upgrade" || r.readyUpgrade !== undefined || r.flatBackup !== undefined) return self;
  self.checks.assertExclusive();
  if (r.scope === "profile-initialization") assertProfileRuntimeAuthority(self);
  else assertStoppedProfile(self, operation);
  const initialization = r.scope === "profile-initialization";
  return issue({ authority: { ...r.authority,
    assertHeld: () => {
      self.assertLive(); self.machine.assertOfflineMaintenance(operation);
      if (initialization) r.authority.assertProfileRuntime?.();
    }, release() {} },
  stateRoot: r.stateRoot, artifactRoot: r.artifactRoot, authorityDatabasePaths: [join(r.stateRoot, "state.db")],
  scope: initialization ? "profile-upgrade" : "profile-maintenance", mode: "exclusive",
  locator: r.locator, binding: self.profileBinding, profileParent: r.profileParent });
}

function stoppedRestoreProjection(self: RuntimeAdmission, issue: IssueAdmission, path: string, restore: OfflineMaintenanceOperation): RuntimeAdmission {
  assertStoppedProfile(self, restore);
  const r = recordOf(self);
  if (!isAbsolute(path) || resolve(path) !== path || dirname(path) !== r.stateRoot
    || !RestoreCopyName.test(path.slice(r.stateRoot.length + 1))) throw new Error("profile-restore-projection-path-refused");
  const context = self.readInstallationContext();
  if (context === undefined) throw new Error("profile-restore-projection-parent-required");
  const assertHeld = () => {
    self.assertLive();
    assertOfflineMaintenanceForProcessRoot(restore, resolve(context.workspace, rebuildRuntimeIsolation.processLockRoot));
    assertProfileRestoreDatabaseBinding(path, self.profileBinding);
  };
  assertHeld();
  return issue({ authority: { assertHeld, readInstallationContext: () => self.readInstallationContext(), release() {} },
    stateRoot: r.stateRoot, artifactRoot: r.artifactRoot, authorityDatabasePaths: [path], scope: "stopped-projection", mode: "exclusive",
    locator: r.locator, binding: self.profileBinding });
}

function assertStoppedRestoreProjection(self: RuntimeAdmission, path: string): void {
  self.assertLive();
  const r = recordOf(self);
  if (r.scope !== "stopped-projection" || resolve(path) !== path || r.authorityDatabasePaths.size !== 1 || !r.authorityDatabasePaths.has(path)) throw new Error("profile-restore-projection-capability-required");
  self.checks.assertAuthorityDatabase(path);
  assertProfileRestoreDatabaseBinding(path, self.profileBinding);
}

function stoppedStagedAuthority(self: RuntimeAdmission, issue: IssueAdmission, path: string): RuntimeAdmission {
  self.checks.assertExclusive();
  const r = recordOf(self);
  if ((r.scope !== "profile-maintenance" && r.scope !== "profile" && r.scope !== "synthetic") || dirname(resolve(path)) !== r.stateRoot
    || !RestoreCopyName.test(resolve(path).slice(r.stateRoot.length + 1))) {
    throw new Error("runtime-admission: staged authority path is not an owned restore copy");
  }
  return issue({ authority: { assertHeld: () => self.assertLive(), readInstallationContext: () => self.readInstallationContext(), release() {} },
    stateRoot: r.stateRoot, artifactRoot: r.artifactRoot, authorityDatabasePaths: [resolve(path)],
    scope: r.scope === "synthetic" ? "synthetic-stopped-staged" : "stopped-staged", mode: "exclusive", locator: r.locator, binding: r.profileBinding });
}

function readStoppedControlCredentialInventorySource(self: RuntimeAdmission, claim: StoppedControlProfileInventory) {
  requireRuntimeAdmission(self);
  const r = recordOf(self);
  if (r.scope !== "stopped-control-inventory" || r.stoppedControlInventory?.claim !== claim) throw new Error("stopped-control-inventory-unissued");
  return r.stoppedControlInventory.source;
}

function repairOwner(self: RuntimeAdmission, path: string, source?: LiveDatabase | string) {
  const r = recordOf(self);
  if (r.scope === "profile") {
    self.assertProfileRuntime();
    if (source === undefined || typeof source === "string") throw new Error("diagnostic-stage-live-source-required");
    return { database: source, held: undefined, expected: undefined };
  }
  if (r.scope === "profile-pending-logout-inventory") {
    const logout = self.logout.assertPendingLogoutSettlementDatabase(path);
    if (logout.settlement?.phase !== "done") throw new Error("profile-logout-settlement-incomplete");
    const held = r.stoppedLogout?.restore;
    if (held === undefined) throw new Error("profile-logout-settlement-required");
    return { held, expected: logout, database: undefined };
  }
  if (r.readyUpgrade === undefined || r.profileParent === undefined) throw new Error("diagnostic-stage-profile-required");
  self.upgrade.assertReadyStoppedProfileUpgradeOwner(r.profileParent);
  if (typeof source !== "string") throw new Error("profile-stopped-upgrade-source-changed");
  return { held: self.machine.maintenanceOperation(), database: undefined, expected: source };
}

async function reclaimBeforeInventory(self: RuntimeAdmission, issue: IssueAdmission, source?: LiveDatabase | string): Promise<void> {
  const r = recordOf(self);
  self.checks.assertStorageRootsSafe();
  if (!readdirSync(r.artifactRoot).some(name => name.endsWith(".diagnostic.tmp"))) return;
  const { AuthorityDatabase } = await import("../../sqlite/authority-database.js");
  const context = self.readInstallationContext(), lifetime = self.lifetime;
  if (context === undefined || !(lifetime instanceof RuntimeLifetimeLock)) throw new Error("diagnostic-stage-controller-required");
  const path = join(r.stateRoot, "state.db");
  const { held, database, expected } = repairOwner(self, path, source);
  const schemaVersion = self.upgrade.profileMaintenanceSchemaVersion();
  if (!isOpenableAuthoritySchemaVersion(schemaVersion)) throw new Error("diagnostic-stage-schema-unavailable");
  const operation = held ?? lifetime.beginOfflineMaintenance(context.workspace);
  try {
    const assertHeld = () => {
      self.assertLive();
      lifetime.assertOfflineMaintenance(operation, context.workspace);
      assertOfflineMaintenanceForProcessRoot(operation, resolve(context.workspace, rebuildRuntimeIsolation.processLockRoot));
    };
    assertHeld();
    const admission = issue({
      authority: { assertHeld, readInstallationContext: () => context, release() {} },
      stateRoot: r.stateRoot, artifactRoot: r.artifactRoot, authorityDatabasePaths: [path],
      scope: "profile-maintenance", mode: "exclusive", binding: self.profileBinding, profileParent: r.profileParent, locator: r.locator,
    });
    try {
      recordOf(admission).repairSchemaVersion = schemaVersion;
      if (database !== undefined) database.custody.reclaimShutdownDiagnostics(self, admission, operation);
      else AuthorityDatabase.stopped.reclaimProfileDiagnostics(admission, operation, expected);
    } finally { admission.release(); }
  } finally {
    if (held === undefined) operation.release();
  }
}

export type AdmissionStopped = ReturnType<typeof createStopped>;

export function createStopped(self: RuntimeAdmission, issue: IssueAdmission) {
  const stopped = {
    reclaimBeforeInventory: (source?: LiveDatabase | string) => reclaimBeforeInventory(self, issue, source),
    forStoppedMaintenance: (operation: OfflineMaintenanceOperation) => forStoppedMaintenance(self, issue, operation),
    assertStoppedProfile: (operation: OfflineMaintenanceOperation) => { assertStoppedProfile(self, operation); },
    assertProfileRestoreOwner: (path: string) => { assertProfileRestoreOwner(self, path); },
    stoppedRestoreProjection: (path: string, restore: OfflineMaintenanceOperation) => stoppedRestoreProjection(self, issue, path, restore),
    assertStoppedRestoreProjection: (path: string) => { assertStoppedRestoreProjection(self, path); },
    stoppedStagedAuthority: (path: string) => stoppedStagedAuthority(self, issue, path),
    fixedLayoutActivation: () => fixedLayoutActivation(self),
    layoutWitness: () => {
      if (recordOf(self).scope !== "profile-layout") return undefined;
      const { activation, assertOriginal } = fixedLayoutSource(self);
      return { activation, assertOriginal };
    },
    assertFixedLayoutDatabase: (path: string) => { assertFixedLayoutDatabase(self, path); },
    readStoppedControlCredentialInventorySource: (claim: StoppedControlProfileInventory) => readStoppedControlCredentialInventorySource(self, claim),
    ...flatStoreMembers(self, issue),
    ...incompleteProfileMembers(self, issue),
  };
  return Object.freeze(recordOf(self).scope === "read-lane" ? readLaneFacet(stopped) : stopped);
}
