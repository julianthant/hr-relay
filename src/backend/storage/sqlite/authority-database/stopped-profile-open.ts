import { resumePendingLogout } from "./pending-logout.js";
import { type LogoutContext, type LogoutCustody } from "./pending-logout-custody.js";
import { type NativeOpenPurpose, type ReadLaneImage } from "./native-open.js";
import { inspectCommittedLayout, publishFixedLayoutActivation } from "./fixed-layout-activation.js";
import { convertStartupUpgradeLogout } from "./stopped-upgrades.js";
import type { LogMutation } from "../../events/log-mutations.js";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { TimelineRepository } from "../../../../models/events/timeline.js";
import { type LogoutOperation } from "../../../../models/profiles/profile.js";
import { type RuntimeAdmission } from "../../admission/admission.js";
import { type OfflineMaintenanceOperation } from "../../admission/lifetime-lock.js";
import type { FixedLayoutActivation } from "../../maintenance/fixed-layout.js";
import { applyStoppedLogAppends, initializeLogDatabases } from "../log-database-maintenance.js";
import { systemClock, type Clock } from "../../../../rules/time/clock.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION } from "../migrations.js";
import { AuthorityDatabaseOptionsSchema } from "../authority-connection.js";
import { inspectNativeAuthority } from "../authority-inspection.js";
import type { SlowOperationHook, PendingLogoutServices } from "../authority-repositories.js";
import { withDirectReaderAdmission, inspectExistingDatabaseReadOnly } from "../authority-stopped-reads.js";
import { fixedLayoutAppSettings } from "../authority-upgrades.js";
import type { AuthorityDatabase } from "../authority-database.js";

type OpenStoppedDatabase = (
  admission: RuntimeAdmission, input: unknown, settings: { clock: Clock; purpose?: NativeOpenPurpose; slowOperation?: SlowOperationHook; laneImage?: ReadLaneImage },
) => AuthorityDatabase;

type StoppedOpenAccess = {
  open: OpenStoppedDatabase;
  native(database: AuthorityDatabase): DatabaseSync;
  logout(database: AuthorityDatabase): LogoutCustody;
  classify(database: AuthorityDatabase, intent: FixedLayoutActivation, backupPath: string, startup?: boolean): "prestate" | "committed";
};

function openLane(access: StoppedOpenAccess, options: { admission: RuntimeAdmission, path: string, busyTimeoutMs: number, laneImage: ReadLaneImage | undefined }): AuthorityDatabase {
  const { admission, path, busyTimeoutMs, laneImage } = options;
  admission.assertProfileRuntime();
  return access.open(admission, { path, busyTimeoutMs, migrationOwner: "dashboard-read-lane",
    openMode: "dashboard-read-worker-read-only-no-migrate" }, { clock: systemClock, laneImage });
}

function openStoppedStartupRecovery(access: StoppedOpenAccess, admission: RuntimeAdmission, clock: Clock, slowOperation?: SlowOperationHook): AuthorityDatabase {
  admission.profiles.assertStoppedStartupRecoveryDatabase(join(admission.stateRoot, "state.db"));
  return access.open(admission, { path: join(admission.stateRoot, "state.db"), busyTimeoutMs: 250,
    migrationOwner: "startup-crash-recovery" }, { clock, purpose: "stopped-startup-recovery", slowOperation });
}

function openFixedLayoutSource(access: StoppedOpenAccess, options: { machine: RuntimeAdmission, admission: RuntimeAdmission, clock: Clock, slowOperation?: SlowOperationHook }): AuthorityDatabase {
  const { machine, admission, clock, slowOperation } = options;
  admission.upgrade.assertReadyStoppedProfileLayoutOwner(machine);
  return access.open(admission, { path: join(admission.stateRoot, "state.db"), busyTimeoutMs: 250,
    migrationOwner: "fixed-layout-source", openMode: "storage-doctor-read-only-no-migrate" }, { clock, purpose: "stopped-layout-source", slowOperation });
}

function stoppedPublishFixedLayoutActivation(access: StoppedOpenAccess, inspect: boolean, admission: RuntimeAdmission) {
  return publishFixedLayoutActivation(admission, (path, clock) => {
    const resource = access.open(admission, { path, busyTimeoutMs: 250, migrationOwner: "fixed-layout-target",
      openMode: inspect ? "storage-doctor-read-only-no-migrate" : "read-write" }, { clock, purpose: "stopped-layout-target" });
    return {
      resource, close: () => resource.close(), classify: (intent, backupPath) => access.classify(resource, intent, backupPath),
      readApp: () => fixedLayoutAppSettings(access.native(resource)), withPublication: work => resource.withAuthorityTransaction(work),
    };
  }, inspect);
}

function openStoppedRestoreProjection(access: StoppedOpenAccess, request: { admission: RuntimeAdmission, input: unknown, clock?: Clock, slowOperation?: SlowOperationHook }): AuthorityDatabase {
  const { admission, input, clock = systemClock, slowOperation } = request;
  const options = AuthorityDatabaseOptionsSchema.parse(input);
  admission.stopped.assertStoppedRestoreProjection(options.path);
  if (options.openMode !== "read-write") throw new Error("profile-restore-projection-mode-refused");
  const inspection = withDirectReaderAdmission(admission, () => inspectExistingDatabaseReadOnly(options.path, options.busyTimeoutMs));
  if (inspection.schemaVersion !== CURRENT_AUTHORITY_SCHEMA_VERSION) throw new Error("profile-restore-projection-schema-refused");
  admission.stopped.assertStoppedRestoreProjection(options.path);
  return access.open(admission, options, { clock, purpose: "stopped-restore-projection", slowOperation });
}

function openStoppedSpanRootRepair(access: StoppedOpenAccess, request: { admission: RuntimeAdmission, input: unknown, operation: OfflineMaintenanceOperation, clock?: Clock }): AuthorityDatabase {
  const { admission, input, operation, clock = systemClock } = request;
  admission.stopped.assertStoppedProfile(operation);
  const options = AuthorityDatabaseOptionsSchema.parse(input);
  if (options.path !== join(admission.stateRoot, "state.db") || options.openMode !== "read-write") throw new Error("profile-span-root-repair-path-refused");
  return access.open(admission, options, { clock, purpose: "stopped-span-root-repair" });
}

function initializeProfileStore(access: StoppedOpenAccess, admission: RuntimeAdmission, clock: Clock = systemClock): void {
  admission.checks.assertProfileInitialization();
  const path = join(admission.stateRoot, "state.db");
  if (existsSync(path)) throw new Error("profile-database-initialization-already-exists");
  const database = access.open(admission, { path, busyTimeoutMs: 250, migrationOwner: "profile-initialization" }, { clock, purpose: "profile-initialization" });
  database.close();
  initializeLogDatabases(path, admission.stateRoot);
}

function stoppedWithProfileOnboardingTimeline(access: StoppedOpenAccess, admission: RuntimeAdmission, clock: Clock, write: (repository: TimelineRepository) => void): void {
  admission.checks.assertProfileInitialization();
  const path = join(admission.stateRoot, "state.db");
  const database = access.open(admission, { path, busyTimeoutMs: 250, migrationOwner: "profile-onboarding-debug" }, { clock, purpose: "profile-onboarding-debug" });
  const mutations: LogMutation[] = [];
  try { database.bindLogPublisher(mutation => { mutations.push(mutation); }); write(database.authority.timelineEvents); } finally { database.close(); }
  applyStoppedLogAppends(path, admission.stateRoot, mutations);
}

function stoppedConvertStartupUpgradeLogout(access: StoppedOpenAccess, admission: RuntimeAdmission, operation: LogoutOperation): LogoutOperation | undefined {
  return convertStartupUpgradeLogout(admission, operation, (path, clock) => {
    const resource = access.open(admission, { path, busyTimeoutMs: 250,
      migrationOwner: "startup-layout-continuation", openMode: "storage-doctor-read-only-no-migrate" }, { clock, purpose: "stopped-layout-source" });
    return {
      resource, close: () => resource.close(), classify: (plan, backupPath) => access.classify(resource, plan, backupPath, true),
      fingerprint: () => inspectNativeAuthority(access.native(resource)).authorityContentFingerprint,
    };
  });
}

async function resumeBoundPendingLogout(access: StoppedOpenAccess, options: { machine: RuntimeAdmission,
  input: LogoutOperation, services: PendingLogoutServices, clock?: Clock }): Promise<LogoutContext> {
  const { machine, input, services, clock = systemClock } = options;
  return resumePendingLogout({ machine, input, services }, clock, openLogoutInspection.bind(undefined, access));
}

function openLogoutInspection(access: StoppedOpenAccess, admission: RuntimeAdmission, path: string, clock: Clock) {
  const database = access.open(admission, { path, busyTimeoutMs: 250, migrationOwner: "profile-logout-inspection", openMode: "storage-doctor-read-only-no-migrate" }, { clock, purpose: "stopped-logout-inspection" });
  return { database, custody: access.logout(database),
    inspect: () => inspectNativeAuthority(access.native(database), CURRENT_AUTHORITY_SCHEMA_VERSION) };
}

function openLogoutSettlement(access: StoppedOpenAccess, admission: RuntimeAdmission, path: string, clock: Clock) {
  const database = access.open(admission, { path, busyTimeoutMs: 250, migrationOwner: "profile-logout-settlement", openMode: "read-write" }, { clock, purpose: "stopped-logout-settlement" });
  return { database, custody: access.logout(database) };
}

export function bindStoppedOpens(access: StoppedOpenAccess) {
  return {
    stopped: {
      openReadLaneNative: openLane.bind(undefined, access),
      openStoppedStartupRecovery: openStoppedStartupRecovery.bind(undefined, access),
      openFixedLayoutSource: openFixedLayoutSource.bind(undefined, access),
      inspectCommittedLayout,
      inspectFixedLayoutActivation: stoppedPublishFixedLayoutActivation.bind(undefined, access, true),
      publishFixedLayoutActivation: stoppedPublishFixedLayoutActivation.bind(undefined, access, false),
      openStoppedRestoreProjection: openStoppedRestoreProjection.bind(undefined, access),
      openStoppedSpanRootRepair: openStoppedSpanRootRepair.bind(undefined, access),
      initializeProfile: initializeProfileStore.bind(undefined, access),
      withProfileOnboardingTimeline: stoppedWithProfileOnboardingTimeline.bind(undefined, access),
      convertStartupUpgradeLogout: stoppedConvertStartupUpgradeLogout.bind(undefined, access),
      resumePendingLogout: resumeBoundPendingLogout.bind(undefined, access),
    },
    openLogoutInspection: openLogoutInspection.bind(undefined, access),
    openLogoutSettlement: openLogoutSettlement.bind(undefined, access),
  };
}
