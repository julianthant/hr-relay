import { existsSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { z } from "zod";
import type { CredentialStore } from "../../../../models/config/credential-store.js";
import { ProfileDatabaseBindingSchema } from "../../../../models/profiles/profile.js";
import type { Clock } from "../../../../rules/time/clock.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import type { RuntimeAdmission } from "../../admission/admission.js";
import { requireRuntimeAdmission } from "../../admission/admission-identity.js";
import { assertCredentialStoreOwner } from "../../configuration/credential-store.js";
import { fileStatus, type DirectoryIdentity } from "../../file-identity.js";
import { privatePathRejects } from "../../private-path.js";
import { retainAuthoritySourceClosure } from "../../source-closure.js";
import { changeLogBaseline } from "../authority-change-admission.js";
import { CHANGE_LOG_SCHEMA_VERSION } from "../authority-change-log.js";
import { AuthorityDatabaseOptionsSchema, configureWritableConnection, errorMessage, existingDatabaseLocation, readIntPragma } from "../authority-connection.js";
import { AuthorityFormatUnsupportedError, AuthoritySchemaVersionError } from "../authority-errors.js";
import { assertReadLaneDatabase, checkInspectionPragmas, inspectOpenDatabase, startupImageDigest } from "../authority-inspection.js";
import { auditMigrationTableCoverage } from "../migrations.js";
import { requireDatabaseSourcePath } from "../recovery-admission.js";
import { createRunSearchIndex } from "../run-search-index.js";
import { readAppSettings } from "../settings-storage.js";
import { admitExistingSchema, runMigrations } from "./native-schema.js";
import { validateStartupCheckpoint } from "./startup-checkpoints.js";

export type NativeOpenPurpose =
  | "stopped-startup-recovery"
  | "stopped-layout-source"
  | "stopped-layout-target"
  | "ordinary"
  | "profile-initialization"
  | "profile-onboarding-debug"
  | "stopped-restore-projection"
  | "stopped-span-root-repair"
  | "stopped-logout-settlement"
  | "stopped-logout-inspection";
export type ReadLaneImage = "capture" | Readonly<{ digest: string }>;
type OpenOptions = z.infer<typeof AuthorityDatabaseOptionsSchema>;

function mutationAdmission(admission: RuntimeAdmission, purpose: NativeOpenPurpose, path: string): () => void {
  return purpose === "stopped-startup-recovery" ? () => admission.profiles.assertStoppedStartupRecoveryDatabase(path)
    : purpose === "stopped-layout-target" ? () => admission.assertFixedLayoutDatabase(path)
    : purpose === "stopped-layout-source" ? () => { throw new Error("fixed-layout-source-read-only-required"); }
    : purpose === "ordinary" ? () => admission.assertWritable()
    : purpose === "profile-initialization" || purpose === "profile-onboarding-debug" ? () => admission.checks.assertProfileInitialization()
    : purpose === "stopped-restore-projection" ? () => admission.assertStoppedRestoreProjection(path)
    : purpose === "stopped-span-root-repair" ? () => admission.assertStoppedProfile(admission.machine.maintenanceOperation())
    : purpose === "stopped-logout-settlement" ? () => { admission.logout.assertPendingLogoutSettlementDatabase(path); }
    : () => { throw new Error("profile-logout-inspection-read-only-required"); };
}

function admitPath(admission: RuntimeAdmission, purpose: NativeOpenPurpose, options: OpenOptions): void {
  if (purpose === "stopped-startup-recovery") admission.profiles.assertStoppedStartupRecoveryDatabase(options.path);
  else if (purpose === "stopped-layout-source") {
    if (options.openMode === "read-write") throw new Error("fixed-layout-source-read-only-required");
    admission.checks.assertReadOnlyAuthorityDatabase(options.path);
  } else if (purpose === "stopped-layout-target") admission.assertFixedLayoutDatabase(options.path);
  else if (purpose === "stopped-logout-inspection") {
    if (options.openMode === "read-write") throw new Error("profile-logout-inspection-read-only-required");
    admission.logout.assertPendingLogoutInspectionDatabase(options.path);
  } else if (purpose === "stopped-logout-settlement") {
    const operation = admission.logout.assertPendingLogoutSettlementDatabase(options.path);
    if (operation.settlement?.phase === "done" && options.openMode === "read-write") throw new Error("profile-logout-settlement-already-done");
  } else if (purpose === "stopped-span-root-repair") admission.checks.assertReadOnlyAuthorityDatabase(options.path);
  else admission.checks.assertAuthorityDatabase(options.path);
}

function proveSource(options: OpenOptions, purpose: NativeOpenPurpose, existed: boolean, mayCreate: boolean): DirectoryIdentity | undefined {
  const readOnlyNoMigrate = options.openMode !== "read-write";
  if (existed && purpose === "profile-initialization") throw new Error("profile-database-initialization-already-exists");
  if (!existed && !mayCreate && !readOnlyNoMigrate) throw new Error("profile-database-binding-required");
  if (readOnlyNoMigrate && !existed) {
    throw new Error(`${options.openMode} requires an existing authority database`);
  }
  let openedFileIdentity: DirectoryIdentity | undefined;
  if (existed) {
    requireDatabaseSourcePath(options.path);
    const identity = fileStatus(options.path);
    if (!identity.isFile() || (identity.nlink !== 1 && identity.nlink !== 1n) || privatePathRejects(options.path, identity, "owner")) throw new Error("profile-database-identity-invalid");
    openedFileIdentity = Object.freeze({ device: identity.dev, inode: identity.ino });
  }
  if (existed && statSync(options.path).size === 0) {
    throw new Error(`authority database ${options.path} exists but is empty; refusing to replace it`);
  }
  return openedFileIdentity;
}

function openHandle(options: OpenOptions, mayCreate: boolean): DatabaseSync {
  const readOnlyNoMigrate = options.openMode !== "read-write";
  return new DatabaseSync(readOnlyNoMigrate || mayCreate ? options.path : existingDatabaseLocation(options.path), {
    readOnly: readOnlyNoMigrate,
    enableForeignKeyConstraints: true,
    enableDoubleQuotedStringLiterals: false,
    allowExtension: false,
    timeout: options.busyTimeoutMs,
    readBigInts: false,
    returnArrays: false,
    allowBareNamedParameters: false,
    allowUnknownNamedParameters: false,
    defensive: true,
  });
}

export function openNativeHandle(runtime: RuntimeAdmission, input: unknown, purpose: NativeOpenPurpose, credentials: CredentialStore | undefined) {
  const options = AuthorityDatabaseOptionsSchema.parse(input);
  const admission = requireRuntimeAdmission(runtime);
  admission.checks.assertAuthorityOpenMode(options.openMode);
  const admitMutation = mutationAdmission(admission, purpose, options.path);
  admitPath(admission, purpose, options);
  if (credentials !== undefined) assertCredentialStoreOwner(credentials, admission);
  const binding = admission.profileBinding;
  const existed = options.path !== ":memory:" && existsSync(options.path);
  const mayCreate = purpose === "profile-initialization" || options.path === ":memory:";
  const initialFileIdentity = proveSource(options, purpose, existed, mayCreate);
  return { admission, options, database: openHandle(options, mayCreate), binding, admitMutation, existed, initialFileIdentity, purpose };
}

type NativeHandle = ReturnType<typeof openNativeHandle>;

function verifyOpenedFile(handle: NativeHandle): DirectoryIdentity | undefined {
  if (handle.options.path === ":memory:") return undefined;
  const identity = fileStatus(handle.options.path);
  const initial = handle.initialFileIdentity;
  if (initial !== undefined && (identity.dev !== initial.device || identity.ino !== initial.inode)) throw new Error("profile-database-open-source-changed");
  return initial ?? Object.freeze({ device: identity.dev, inode: identity.ino });
}

function configureReadOnlyConnection(database: DatabaseSync, options: OpenOptions): void {
  database.exec("PRAGMA foreign_keys = ON");
  database.exec("PRAGMA query_only = ON");
  database.exec(`PRAGMA busy_timeout = ${String(options.busyTimeoutMs)}`);
  if (options.openMode === "dashboard-read-worker-read-only-no-migrate") {
    database.exec("PRAGMA query_only=OFF; PRAGMA trusted_schema=OFF; PRAGMA main.cache_size=-2000; PRAGMA main.mmap_size=0");
  }
}

function validateReadOnlyDatabase(database: DatabaseSync, openMode: OpenOptions["openMode"], existingVersion: number | undefined): void {
  if (existingVersion === undefined) throw new Error("read-only admission requires an existing native authority");
  if (openMode === "dashboard-read-worker-read-only-no-migrate") assertReadLaneDatabase(database);
  else inspectOpenDatabase(database, false);
}

function captureReadLaneImage(handle: NativeHandle, existingVersion: number | undefined, laneImage?: ReadLaneImage): string | undefined {
  const { database, options } = handle;
  const expected = laneImage === "capture" ? undefined : laneImage?.digest;
  const observed = expected === undefined ? undefined : startupImageDigest(database);
  if (observed?.state !== "observed" || observed.digest !== expected) validateReadOnlyDatabase(database, options.openMode, existingVersion);
  else checkInspectionPragmas(database, false);
  if (laneImage === "capture") {
    const inspected = startupImageDigest(database);
    if (inspected.state === "observed") return inspected.digest;
  }
  return undefined;
}

function inspectWritableOpen(handle: NativeHandle, dataVersion: number) {
  const { database, admission, options, purpose, existed } = handle;
  const violations = auditMigrationTableCoverage();
  if (violations.length > 0) throw new Error(violations.join("; "));
  if (existed && (purpose === "ordinary" || purpose === "stopped-startup-recovery")) {
    return validateStartupCheckpoint(database, admission, options.path, dataVersion);
  }
  inspectOpenDatabase(database, true);
  return undefined;
}

function admitOpenedSchema(handle: NativeHandle): number | undefined {
  if (!handle.existed) return undefined;
  const existingVersion = admitExistingSchema(handle.database);
  const actual = ProfileDatabaseBindingSchema.parse(handle.database.prepare("SELECT installation_id AS installationId,profile_id AS profileId FROM database_states WHERE id=1").get());
  if (canonicalJsonStringify(actual) !== canonicalJsonStringify(handle.binding)) throw new Error("profile-database-binding-mismatch");
  return existingVersion;
}

function configureConnection(handle: NativeHandle, existingVersion: number | undefined,
  { clock, holdCheckpointCustody }: Pick<FinishOpenOptions, "clock" | "holdCheckpointCustody">): void {
  const { database, admission, options, existed, purpose } = handle;
  if (options.openMode !== "read-write") { configureReadOnlyConnection(database, options); return; }
  if (!existed && purpose !== "stopped-restore-projection" && existingVersion === undefined) runMigrations(database, admission, clock);
  configureWritableConnection(database, options.busyTimeoutMs);
  if (options.checkpointOwner === "dashboard-navigation") holdCheckpointCustody();
  if (existed && purpose === "ordinary" && existingVersion === undefined) runMigrations(database, admission, clock);
}

type FinishOpenOptions = { clock: Clock; laneImage?: ReadLaneImage; holdCheckpointCustody: () => void };

function inspectOpenedDatabase(handle: NativeHandle, { clock, laneImage, holdCheckpointCustody }: FinishOpenOptions, dataVersion: number) {
  const { database, options } = handle;
  const fileIdentity = verifyOpenedFile(handle);
  const existingVersion = admitOpenedSchema(handle);
  configureConnection(handle, existingVersion, { clock, holdCheckpointCustody });
  database.exec("BEGIN");
  let readLaneDigest: string | undefined;
  let checkpoint: ReturnType<typeof validateStartupCheckpoint> = undefined;
  if (options.openMode !== "read-write") readLaneDigest = captureReadLaneImage(handle, existingVersion, laneImage);
  else checkpoint = inspectWritableOpen(handle, dataVersion);
  readAppSettings(database);
  const canTrackChanges = readIntPragma(database, "user_version") >= CHANGE_LOG_SCHEMA_VERSION;
  const reader = checkpoint?.reader ?? (canTrackChanges ? changeLogBaseline(database) : undefined);
  database.exec("COMMIT");
  return { fileIdentity, readLaneDigest, reader, startupOwner: checkpoint?.owner };
}

function inspectOrClose(handle: NativeHandle, options: FinishOpenOptions, dataVersion: number) {
  const { database, admission } = handle;
  try { return inspectOpenedDatabase(handle, options, dataVersion); }
  catch (error) {
    try { database.close(); }
    catch (closeError) { throw retainAuthoritySourceClosure([error, closeError], { database, admission }); }
    if (error instanceof AuthoritySchemaVersionError || error instanceof AuthorityFormatUnsupportedError) throw error;
    throw new Error(`failed to open authority database ${handle.options.path}: ${errorMessage(error)}`, { cause: error });
  }
}

export function completeNativeOpen(handle: NativeHandle, options: FinishOpenOptions) {
  const { database } = handle;
  const admittedDataVersion = readIntPragma(database, "data_version");
  const inspected = inspectOrClose(handle, options, admittedDataVersion);
  if (handle.options.openMode === "read-write") createRunSearchIndex(database).installTracking();
  return { ...inspected,
    validatedExternalDataVersion: readIntPragma(database, "data_version") === admittedDataVersion ? admittedDataVersion : undefined };
}

export function assertOpenDatabaseBinding(database: DatabaseSync, admission: RuntimeAdmission): void {
  const expected = admission.profileBinding;
  const actual = ProfileDatabaseBindingSchema.parse(database.prepare("SELECT installation_id AS installationId,profile_id AS profileId FROM database_states WHERE id=1").get());
  if (actual.installationId !== expected.installationId || actual.profileId !== expected.profileId) throw new Error("profile-database-binding-mismatch");
}
