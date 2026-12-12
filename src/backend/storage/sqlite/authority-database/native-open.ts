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
import { assertReadLaneDatabase, checkInspectionPragmas, inspectOpenDatabase } from "../authority-inspection.js";
import { auditMigrationTableCoverage } from "../migrations.js";
import { requireDatabaseSourcePath } from "../recovery-admission.js";
import { createRunSearchIndex } from "../run-search-index.js";
import { readAppSettings } from "../settings-storage.js";
import { admitExistingSchema, runMigrations } from "./native-schema.js";
import { inspectServingOpen, liveOpenObservations, observeOpenImages, proveReadLaneChanges, startupPositionOf, validateStartupCheckpoint, type OpenObservations,
  type StartupPosition } from "./startup-checkpoints.js";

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
export type ReadLaneImage = Readonly<{ digest?: string; position?: StartupPosition; capture?: boolean }>;
type OpenOptions = z.infer<typeof AuthorityDatabaseOptionsSchema>;

function mutationAdmission(admission: RuntimeAdmission, purpose: NativeOpenPurpose, path: string): () => void {
  return purpose === "stopped-startup-recovery" ? () => admission.profiles.assertStoppedStartupRecoveryDatabase(path)
    : purpose === "stopped-layout-target" ? () => admission.stopped.assertFixedLayoutDatabase(path)
    : purpose === "stopped-layout-source" ? () => { throw new Error("fixed-layout-source-read-only-required"); }
    : purpose === "ordinary" ? () => admission.assertWritable()
    : purpose === "profile-initialization" || purpose === "profile-onboarding-debug" ? () => admission.checks.assertProfileInitialization()
    : purpose === "stopped-restore-projection" ? () => admission.stopped.assertStoppedRestoreProjection(path)
    : purpose === "stopped-span-root-repair" ? () => admission.stopped.assertStoppedProfile(admission.machine.maintenanceOperation())
    : purpose === "stopped-logout-settlement" ? () => { admission.logout.assertPendingLogoutSettlementDatabase(path); }
    : () => { throw new Error("profile-logout-inspection-read-only-required"); };
}

function admitPath(admission: RuntimeAdmission, purpose: NativeOpenPurpose, options: OpenOptions): void {
  if (purpose === "stopped-startup-recovery") admission.profiles.assertStoppedStartupRecoveryDatabase(options.path);
  else if (purpose === "stopped-layout-source") {
    if (options.openMode === "read-write") throw new Error("fixed-layout-source-read-only-required");
    admission.checks.assertReadOnlyAuthorityDatabase(options.path);
  } else if (purpose === "stopped-layout-target") admission.stopped.assertFixedLayoutDatabase(options.path);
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

function readLaneImageProved(database: DatabaseSync, laneImage: ReadLaneImage | undefined, observe: OpenObservations): boolean {
  if (laneImage?.position !== undefined) return proveReadLaneChanges(database, laneImage.position) === "proved";
  if (laneImage?.digest === undefined) return false;
  const observed = observe.image(database);
  return observed.state === "observed" && observed.digest === laneImage.digest;
}

function validateReadOnlyDatabase(handle: NativeHandle, existingVersion: number | undefined, laneImage: ReadLaneImage | undefined,
  observe: OpenObservations): void {
  const { database, options } = handle;
  if (existingVersion === undefined) throw new Error("read-only admission requires an existing native authority");
  if (readLaneImageProved(database, laneImage, observe)) checkInspectionPragmas(database, false);
  else if (options.openMode === "dashboard-read-worker-read-only-no-migrate") assertReadLaneDatabase(database);
  else inspectOpenDatabase(database, false);
}

function checksStartupCheckpoint({ existed, purpose }: NativeHandle): boolean {
  return existed && (purpose === "ordinary" || purpose === "stopped-startup-recovery");
}

function inspectWritableOpen(handle: NativeHandle, dataVersion: number, observe: OpenObservations) {
  const { database, admission, options } = handle;
  const violations = auditMigrationTableCoverage();
  if (violations.length > 0) throw new Error(violations.join("; "));
  if (checksStartupCheckpoint(handle)) return validateStartupCheckpoint(database, admission, { path: options.path, dataVersion }, observe);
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

function configureConnection(handle: NativeHandle,
  { clock, holdCheckpointCustody }: Pick<FinishOpenOptions, "clock" | "holdCheckpointCustody">): void {
  const { database, admission, options, existed, purpose } = handle;
  if (options.openMode !== "read-write") { configureReadOnlyConnection(database, options); return; }
  if (!existed && purpose !== "stopped-restore-projection") runMigrations(database, admission, clock);
  configureWritableConnection(database, options.busyTimeoutMs);
  if (options.checkpointOwner === "dashboard-navigation") holdCheckpointCustody();
}

type FinishOpenOptions = { clock: Clock; laneImage?: ReadLaneImage; holdCheckpointCustody: () => void; observed?: ObservedOpen };
type PreparedOpen = Readonly<{ dataVersion: number; fileIdentity: DirectoryIdentity | undefined }>;
export type ObservedOpen = Readonly<{ handle: NativeHandle; prepared: PreparedOpen; observe: OpenObservations }>;

function prepareOpenedDatabase(handle: NativeHandle, options: Pick<FinishOpenOptions, "clock" | "holdCheckpointCustody">, dataVersion: number): PreparedOpen {
  const fileIdentity = verifyOpenedFile(handle);
  if (handle.options.openMode === "read-write") admitOpenedSchema(handle);
  configureConnection(handle, options);
  handle.database.exec("BEGIN");
  return { dataVersion, fileIdentity };
}

function servesRuns(handle: NativeHandle) {
  const { openMode, migrationOwner } = handle.options;
  return checksStartupCheckpoint(handle) && (openMode === "read-write" || openMode === "dashboard-read-worker-read-only-no-migrate"
    || (openMode === "storage-doctor-read-only-no-migrate" && migrationOwner === "isolated-dashboard-history"));
}

function finishOpenedDatabase(handle: NativeHandle, { laneImage }: FinishOpenOptions, prepared: PreparedOpen, observe: OpenObservations) {
  const { database, options } = handle;
  let checkpoint: ReturnType<typeof validateStartupCheckpoint> = undefined;
  const writable = options.openMode === "read-write";
  const inspect = () => writable ? inspectWritableOpen(handle, prepared.dataVersion, observe)
    : validateReadOnlyDatabase(handle, admitOpenedSchema(handle), laneImage, observe);
  const checked = servesRuns(handle) ? inspectServingOpen(database, inspect, writable) : { result: inspect(), confined: false as const };
  if (!checked.confined && checked.result) checkpoint = checked.result;
  readAppSettings(database);
  const canTrackChanges = readIntPragma(database, "user_version") >= CHANGE_LOG_SCHEMA_VERSION;
  const reader = checkpoint?.reader ?? (canTrackChanges ? changeLogBaseline(database) : undefined);
  database.exec("COMMIT");
  const readLanePosition = !checked.confined && laneImage?.capture === true && reader !== undefined ? startupPositionOf(reader) : undefined;
  return { fileIdentity: prepared.fileIdentity, readLanePosition, reader, startupOwner: checkpoint?.owner };
}

function closeAfter({ database, admission }: NativeHandle, error: unknown): void {
  try { database.close(); }
  catch (closeError) { throw retainAuthoritySourceClosure([error, closeError], { database, admission }); }
}

function closeRefusedOpen(handle: NativeHandle, error: unknown): never {
  closeAfter(handle, error);
  if (error instanceof AuthoritySchemaVersionError || error instanceof AuthorityFormatUnsupportedError) throw error;
  throw new Error(`failed to open authority database ${handle.options.path}: ${errorMessage(error)}`, { cause: error });
}

function inspectOrClose<Result>(handle: NativeHandle, inspect: () => Result): Result {
  try { return inspect(); }
  catch (error) { return closeRefusedOpen(handle, error); }
}

function observeOpenedImage(handle: NativeHandle, laneImage: ReadLaneImage | undefined): Promise<OpenObservations> {
  const writable = handle.options.openMode === "read-write";
  return observeOpenImages(handle.database, handle.options.path, { file: writable && checksStartupCheckpoint(handle),
    laneDigest: !writable && laneImage?.position === undefined && laneImage?.digest !== undefined });
}

export async function observeNativeOpen(handle: NativeHandle, clock: Clock, laneImage?: ReadLaneImage): Promise<ObservedOpen> {
  const dataVersion = readIntPragma(handle.database, "data_version");
  try {
    const refuseCheckpointCustody = () => { throw new Error("authority-observed-open-checkpoint-owner-unsupported"); };
    const prepared = prepareOpenedDatabase(handle, { clock, holdCheckpointCustody: refuseCheckpointCustody }, dataVersion);
    return { handle, prepared, observe: await observeOpenedImage(handle, laneImage) };
  } catch (error) { return closeRefusedOpen(handle, error); }
}

export function abandonObservedOpen(observed: ObservedOpen, error: unknown): never {
  closeAfter(observed.handle, error);
  throw error;
}

export function completeNativeOpen(handle: NativeHandle, options: FinishOpenOptions) {
  const { database } = handle;
  const { observed } = options;
  const admittedDataVersion = observed?.prepared.dataVersion ?? readIntPragma(database, "data_version");
  const inspected = inspectOrClose(handle, () => observed === undefined
    ? finishOpenedDatabase(handle, options, prepareOpenedDatabase(handle, options, admittedDataVersion), liveOpenObservations)
    : finishOpenedDatabase(handle, options, observed.prepared, observed.observe));
  if (handle.options.openMode === "read-write") createRunSearchIndex(database).installTracking();
  return { ...inspected,
    validatedExternalDataVersion: readIntPragma(database, "data_version") === admittedDataVersion ? admittedDataVersion : undefined };
}

export function assertOpenDatabaseBinding(database: DatabaseSync, admission: RuntimeAdmission): void {
  const expected = admission.profileBinding;
  const actual = ProfileDatabaseBindingSchema.parse(database.prepare("SELECT installation_id AS installationId,profile_id AS profileId FROM database_states WHERE id=1").get());
  if (actual.installationId !== expected.installationId || actual.profileId !== expected.profileId) throw new Error("profile-database-binding-mismatch");
}
