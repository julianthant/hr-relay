import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, openSync, readSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { backup as sqliteBackup, DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { applicationDataWorkspace } from "../../app/config/runtime-isolation.js";
import { readIntPragma } from "./authority-connection.js";
import { captureRestoreWriteFenceProof } from "./restore-write-fences.js";
import type { ProfileDatabaseBinding } from "../../../models/profiles/profile.js";
import { requireRuntimeAdmission } from "../admission/admission-identity.js";
import { assertMaintenanceCustodyAvailable } from "../maintenance/custody-availability.js";
import { createPrivateDirectory, privatePathRejects } from "../private-path.js";
import { fileStatus } from "../file-identity.js";
import type { Clock } from "../../../rules/time/clock.js";
import { LOG_DATABASE_NAMES, PROFILE_LOG_FILES } from "../events/log-mutations.js";
import { retainAuthoritySourceClosure } from "../source-closure.js";
import { authoritySourceDatabaseIdentity } from "./database-identity.js";
import { createReadonlyAuthoritySnapshot, openReadOnlyDatabase, readonlyAuthorityCopyPrefix, readonlyAuthorityImage,
  withAuthorityDatabaseReadOnly, withReadonlyAuthoritySnapshot } from "./readonly-authority-snapshot.js";
import { applyAuthorityMigrationsAfter } from "./authority-upgrades.js";
import { inspectNativeAuthority, inspectNativeBackupCopy, inspectNormalAuthority } from "./authority-inspection.js";
import type { RuntimeAdmission } from "../admission/admission.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION, LOG_DATABASE_CUTOVER_VERSION, isOpenableAuthoritySchemaVersion, isUpgradeableAuthoritySchemaVersion } from "./migrations.js";
import type { AuthorityBackupManifest } from "./recovery-contracts.js";

export type BackupCopyInspection = ReturnType<typeof inspectOpenDatabase>;
export type AuthorityBackupSourceReadOnly = Readonly<{
 getMeta(): Readonly<{schemaVersion:number;authorityGeneration:number;updatedAt:string;installationId?:string;profileId?:string}>;
 getSourceDatabaseIdentity(): string;
 onlineBackupTo(destinationPath:string):Promise<number>;
 close():void;
}>;

export function inspectOpenDatabase(database:DatabaseSync,expectedSchemaVersion?:number) {
 const inspection=expectedSchemaVersion===undefined?inspectNormalAuthority(database):inspectNativeAuthority(database,expectedSchemaVersion);
 return backupInspection(inspection);
}

function backupInspection(inspection: ReturnType<typeof inspectNativeAuthority>) {
 return Object.freeze({...inspection,invariantViolations:inspection.invariants.violations,exactTableRegistry:true as const});
}

export async function inspectWhileSealing(inspect: () => Promise<BackupCopyInspection>, seal: (() => Promise<void>) | undefined,
  verify: (inspection: BackupCopyInspection) => void): Promise<BackupCopyInspection> {
  const sealing = seal?.().then(() => undefined, (error: unknown) => ({ error }));
  if (sealing !== undefined) await new Promise(setImmediate);
  const inspected = await inspect().then(value => ({ value }), (error: unknown) => ({ error }));
  const sealed = await sealing;
  if ("error" in inspected) throw inspected.error;
  verify(inspected.value);
  if (sealed !== undefined) throw sealed.error;
  return inspected.value;
}

export function inspectVerifiedBackupCopyReadOnly(admission: RuntimeAdmission, path: string, expectedSchemaVersion: number): BackupCopyInspection {
  return withAuthorityDatabaseReadOnly(admission, path, database => backupInspection(inspectNativeBackupCopy(database, expectedSchemaVersion)));
}

export function assertSnapshotBytes(path: string, manifest: Readonly<{ byteSize: number; sha256: string }>): void {
  const wal = statSync(`${path}-wal`, { throwIfNoEntry: false });
  if (wal !== undefined && wal.size !== 0) throw new Error("authority-backup-snapshot-wal-not-empty");
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW), hash = createHash("sha256"), chunk = Buffer.alloc(64 * 1024);
  let count = 0;
  try {
    for (let size = readSync(descriptor, chunk, 0, chunk.length, null); size > 0; size = readSync(descriptor, chunk, 0, chunk.length, null)) {
      count += size;
      hash.update(chunk.subarray(0, size));
    }
  } finally { closeSync(descriptor); }
  if (count !== manifest.byteSize || hash.digest("hex") !== manifest.sha256) throw new Error("authority-backup-snapshot-digest-mismatch");
}

type LogDigests = AuthorityBackupManifest["logFiles"];

function assertClosedBackupLog(path: string): void {
  const metadata = fileStatus(path);
  if (!metadata.isFile() || BigInt(metadata.nlink) !== 1n || privatePathRejects(path, metadata, "owner")
    || ["-wal", "-shm", "-journal"].some(suffix => fileStatus(path + suffix, true) !== undefined)) throw new Error("backup-log-file-unsafe");
}

export function assertBackupLogFiles(backupPath: string, logs: LogDigests): void {
  if (logs === undefined) return;
  for (const name of LOG_DATABASE_NAMES) {
    const path = `${backupPath}.${name}.db`;
    assertClosedBackupLog(path);
    assertSnapshotBytes(path, logs[name]);
  }
}

export function withVerifiedBackupTimeline<T>(backupPath: string, logs: LogDigests, read: (timelinePath?: string) => T): T {
  if (logs === undefined) return read();
  const dashboardPath = `${backupPath}.dashboard.db`, timelinePath = `${backupPath}.timeline.db`;
  assertClosedBackupLog(dashboardPath);
  assertSnapshotBytes(dashboardPath, logs.dashboard);
  assertClosedBackupLog(timelinePath);
  const copy = createReadonlyAuthoritySnapshot(timelinePath);
  let outcome: { value: T } | { error: unknown };
  try {
    assertClosedBackupLog(copy.path);
    assertSnapshotBytes(copy.path, logs.timeline);
    outcome = { value: read(copy.path) };
  } catch (error) { outcome = { error }; }
  try { copy.dispose(); }
  catch (error) { throw retainAuthoritySourceClosure("error" in outcome ? [outcome.error, error] : [error], { snapshot: copy }); }
  if ("error" in outcome) throw outcome.error;
  return outcome.value;
}

export function isolatedBackupScratchRoot(admission: RuntimeAdmission, sourcePath: string): string {
  const context = requireRuntimeAdmission(admission).readInstallationContext();
  if (context === undefined) throw new Error("authority-backup-upgrade-destination-unbound");
  return scratchRoot([context.workspace, admission.stateRoot, admission.artifactRoot, dirname(sourcePath)]);
}

function scratchRoot(protectedRoots: readonly string[]) {
  const root = realpathSync(tmpdir());
  if ([applicationDataWorkspace(undefined, "production"), ...protectedRoots].some(path => {
    const offset = relative(existsSync(path) ? realpathSync(path) : path, root);
    return !isAbsolute(offset) && offset.split(sep)[0] !== "..";
  })) throw new Error("authority-backup-upgrade-temp-root-refused");
  return root;
}

export { withAdmittedBackupCopy as withUpgradedBackupCopy };

function withAdmittedBackupCopy<T>(admission: RuntimeAdmission, source: DatabaseSync, version: number,
  binding: ProfileDatabaseBinding, now: string, read: (database: DatabaseSync, adoptedTimelineLog?: string) => T): T {
  return withUpgradedBackupCopy(source, { version, binding, now }, path => isolatedBackupScratchRoot(admission, path), read);
}

type ReleaseWitness = Readonly<{ schemaVersion: number; generation: number; fences: string }>;
type InitialRelease = Readonly<{
  protectedRoots: readonly string[];
  clock: Clock;
  verifyBackup: (source: Readonly<{ authorityGeneration: number; authorityContentFingerprint: string }>) => void;
}>;

export function inspectReleaseShutdownBackup(path: string, manifest: AuthorityBackupManifest) {
  return withReadonlyAuthoritySnapshot(path, database => {
    assertSnapshotBytes(path, manifest);
    return inspectNativeBackupCopy(database, 30);
  });
}

export function assertReleaseAuthority(path: string, binding: ProfileDatabaseBinding, witness: ReleaseWitness | null, initial?: InitialRelease): void {
  const rehearsal = initial && { ...initial, scratch: scratchRoot(initial.protectedRoots) };
  withReadonlyAuthoritySnapshot(path, database => {
    const version = readIntPragma(database, "user_version");
    if (!isOpenableAuthoritySchemaVersion(version)) throw new Error("runtime-control: release-authority-schema-unsupported");
    const inspection = inspectNativeAuthority(database, version);
    if (inspection.installationId !== binding.installationId || inspection.profileId !== binding.profileId) {
      throw new Error("runtime-control: release-authority-membership-mismatch");
    }
    if (rehearsal) {
      if (version !== 30) throw new Error("authority-backup-upgrade-source-schema-mismatch");
      rehearsal.verifyBackup(inspection);
    }
    using fences = captureRestoreWriteFenceProof(readSource => readSource(database));
    if (rehearsal) {
      return withUpgradedBackupCopy(database, { version, binding, now: rehearsal.clock.now().toISOString() }, sourcePath => {
        if (PROFILE_LOG_FILES.some(name => fileStatus(join(dirname(sourcePath), name), true) !== undefined)) throw new Error("release-unexpected-profile-logs");
        return rehearsal.scratch;
      }, () => undefined);
    }
    if (witness === null) throw new Error("runtime-control: release-stopped-store-witness-missing");
    if (inspection.schemaVersion !== witness.schemaVersion || inspection.authorityGeneration !== witness.generation
      || fences.digest !== witness.fences) throw new Error("runtime-control: release-authority-witness-mismatch");
  });
}

function withUpgradedBackupCopy<T>(source: DatabaseSync, { version, binding, now }: { version: number; binding: ProfileDatabaseBinding; now: string },
  selectRoot: (path: string) => string, read: (database: DatabaseSync, adoptedTimelineLog?: string) => T): T {
  const image = readonlyAuthorityImage(source);
  const sourcePath = source.location();
  if (image === undefined || sourcePath === null || resolve(sourcePath) === image.path) throw new Error("authority-backup-snapshot-required");
  if (!isUpgradeableAuthoritySchemaVersion(version) || source.prepare("PRAGMA user_version").get()?.user_version !== version) {
    throw new Error("authority-backup-upgrade-source-schema-mismatch");
  }
  const root = selectRoot(image.path);
  const directory = { path: join(root, `${readonlyAuthorityCopyPrefix}${String(process.pid)}-import-${randomUUID()}`) };
  createPrivateDirectory(directory.path, { mode: 0o700 });
  let database: DatabaseSync | undefined;
  let result: { value: T } | { error: unknown };
  try {
    const path = join(directory.path, "authority.sqlite");
    writeFileSync(path, source.serialize(), { flag: "wx", mode: 0o600 });
    database = new DatabaseSync(path, { enableForeignKeyConstraints: true, enableDoubleQuotedStringLiterals: false,
      allowExtension: false, allowBareNamedParameters: false, allowUnknownNamedParameters: false, defensive: true });
    database.exec("BEGIN EXCLUSIVE");
    const adopted = version < LOG_DATABASE_CUTOVER_VERSION;
    applyAuthorityMigrationsAfter(database, version, { now, binding, ...(adopted ? { logRoot: directory.path } : {}),
      captureFile: () => { throw new Error("authority-backup-upgrade-artifact-unavailable"); } });
    database.prepare("UPDATE database_states SET schema_version=? WHERE id=1").run(CURRENT_AUTHORITY_SCHEMA_VERSION);
    database.exec(`PRAGMA user_version=${String(CURRENT_AUTHORITY_SCHEMA_VERSION)}`);
    inspectNormalAuthority(database);
    database.exec("COMMIT; PRAGMA query_only=ON");
    result = { value: read(database, adopted ? join(directory.path, "timeline.db") : undefined) };
  } catch (error) { result = { error }; }
  const failures = "error" in result ? [result.error] : [];
  if (database !== undefined) {
    try { database.close(); }
    catch (error) { throw retainAuthoritySourceClosure([...failures, error], { database, directory }); }
  }
  try { rmSync(directory.path, { recursive: true, force: true, maxRetries: 3 }); }
  catch (error) { throw retainAuthoritySourceClosure([...failures, error], { directory }); }
  if ("error" in result) throw result.error;
  return result.value;
}

export function inspectAuthorityBackupReadOnly(admission:RuntimeAdmission,path:string,expectedSchemaVersion?:number,busyTimeoutMs=250):BackupCopyInspection {
 return withAuthorityDatabaseReadOnly(admission,path,database=>inspectOpenDatabase(database,expectedSchemaVersion),busyTimeoutMs);
}
export function openAuthorityBackupSourceReadOnly(admission:RuntimeAdmission,pathInput:string,busyTimeoutMs=250,
  expectedSchemaVersion:number=CURRENT_AUTHORITY_SCHEMA_VERSION):AuthorityBackupSourceReadOnly {
 const path=resolve(pathInput);
 requireRuntimeAdmission(admission).checks.assertReadOnlyAuthorityDatabase(path);
 assertMaintenanceCustodyAvailable("backup");
 const inspection=inspectAuthorityBackupReadOnly(admission,path,expectedSchemaVersion,busyTimeoutMs);
 admission.upgrade.assertAuthorityBackupSource(path,inspection.authorityContentFingerprint);
 const snapshot=createReadonlyAuthoritySnapshot(path);
 let database:DatabaseSync;
 try {database=openReadOnlyDatabase(snapshot.path,busyTimeoutMs);}
 catch(error){
  const failures:unknown[]=[];
  try{snapshot.dispose();}catch(cleanupError){failures.push(cleanupError);}
  if(failures.length!==0)throw retainAuthoritySourceClosure([error,...failures], { snapshot });
  throw error;
 }
 try {database.exec("PRAGMA query_only=ON");}
 catch(error){
  const failures:unknown[]=[];
  try{database.close();}catch(cleanupError){throw retainAuthoritySourceClosure([error,cleanupError], { snapshot, database });}
  try{snapshot.dispose();}catch(cleanupError){failures.push(cleanupError);}
  if(failures.length!==0)throw retainAuthoritySourceClosure([error,...failures], { snapshot });
  throw error;
 }
 return backupReader(admission, database, snapshot, expectedSchemaVersion);
}

function backupReader(admission: RuntimeAdmission, database: DatabaseSync, snapshot: ReturnType<typeof createReadonlyAuthoritySnapshot>, expectedSchemaVersion: number) {
  let closed = false;
  let closeFailure: { error: unknown } | undefined;
  function assertOwnerOpen() {
    if (closeFailure !== undefined) throw closeFailure.error;
    admission.assertLive();
    if (closed) throw new Error("authority-backup-source-closed");
  }
  function assertOpen() {
    assertOwnerOpen();
    snapshot.assertUnchanged();
    return database;
  }
  return Object.freeze({
    getMeta: () => backupMetadata(assertOpen(), expectedSchemaVersion),
    getSourceDatabaseIdentity() {
      assertOpen();
      return authoritySourceDatabaseIdentity(admission.upgrade.authorityBackupExpectedSource());
    },
    async onlineBackupTo(destinationPath: string) {
      assertOwnerOpen();
      admission.upgrade.assertAuthorityBackupWrite(destinationPath);
      admission.checks.assertStateRoot(destinationPath);
      assertMaintenanceCustodyAvailable("backup");
      assertOpen();
      const pages = await sqliteBackup(database, resolve(destinationPath), { rate: 100 });
      snapshot.assertUnchanged();
      return pages;
    },
    close() {
      if (closeFailure !== undefined) throw closeFailure.error;
      if (closed) return;
      try { database.close(); }
      catch (error) {
        closeFailure = { error: retainAuthoritySourceClosure([error], { snapshot, database }) };
        throw closeFailure.error;
      }
      let validation: { error: unknown } | undefined;
      try { snapshot.assertUnchanged(); }
      catch (error) { validation = { error }; }
      try { snapshot.dispose(); }
      catch (error) {
        closeFailure = { error: retainAuthoritySourceClosure(validation === undefined ? [error] : [validation.error, error], { snapshot }) };
        throw closeFailure.error;
      }
      closed = true;
      if (validation !== undefined) throw validation.error;
    },
  });
}

function backupMetadata(database: DatabaseSync, expectedSchemaVersion: number) {
  const row = z.strictObject({ schema_version: z.number().int().positive(), authority_generation: z.number().int().nonnegative(),
    updated_at: z.string().datetime(), installation_id: z.uuid().optional(), profile_id: z.uuid().optional() }).parse(database.prepare(expectedSchemaVersion >= 7
    ? "SELECT schema_version,authority_generation,updated_at,installation_id,profile_id FROM database_states WHERE id=1"
    : "SELECT schema_version,authority_generation,updated_at FROM database_states WHERE id=1").get());
  if (row.schema_version !== expectedSchemaVersion) throw new Error("authority-backup-source-schema-mismatch");
  return Object.freeze({ schemaVersion: row.schema_version, authorityGeneration: row.authority_generation, updatedAt: row.updated_at,
    installationId: row.installation_id, profileId: row.profile_id });
}
