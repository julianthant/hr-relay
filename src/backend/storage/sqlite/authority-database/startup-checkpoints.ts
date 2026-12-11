import type { DatabaseSync } from "node:sqlite";
import type { RuntimeAdmission } from "../../admission/admission.js";
import { hasUnprovedSourceClosure } from "../../source-closure.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION } from "../migrations.js";
import { readAuthorityChanges, changeLogHighWater, CHANGE_LOG_RETAINED_ENTRIES, changeLogBaseline,
  validateAuthorityChanges, readSingletonImage, type ChangeLogReader } from "../authority-change-admission.js";
import { singletonChangeKeys, type ChangeEntry } from "../authority-change-log.js";
import { readIntPragma, readMetaRow, AUTHORITY_WAL_SIZE_LIMIT_BYTES } from "../authority-connection.js";
import { inspectStoredData, isSqliteDamage } from "../authority-errors.js";
import { inspectAdmittingRunDamage, localizedRunDamage, LocalizedRunDamageUnprovedError, storeIntegrityOk, type LocalizedRunDamageHold,
  type RunDamageInspection } from "../authority-run-damage.js";
import { assertNativeSchema, assertReadLaneDatabase, authorityContentFingerprint, checkSqliteIntegrity, checkInspectionPragmas, expectedNativeSchema, inspectNativeAuthority,
  inspectStoppedTransaction, normalizedNativeSchema, sameStartupFile, startupImageDigest } from "../authority-inspection.js";
import { validateNotificationMetadata } from "../notification-publications.js";
import { readAppSettings } from "../settings-storage.js";
import { AuthorityCopyInspectionSchema, type AuthorityCopyInspection } from "../recovery-contracts.js";
import { observeStartupFile, readStartupFile, type StartupFile } from "../startup-file-proof.js";
import { observeStartupImageDigest } from "../authority-startup-image-proof.js";
import { captureProvedReadinessRows, captureStartupRows, type ReadinessRows } from "../authority-readiness-rows.js";

export type StartupInspectionCheckpoint = Readonly<{ file: StartupFile; digest: string; inspection?: AuthorityCopyInspection; readinessRows?: ReadinessRows }>;

export type OpenObservations = Readonly<{
  file(path: string): ReturnType<typeof readStartupFile>;
  image(database: DatabaseSync): ReturnType<typeof startupImageDigest>;
}>;

export const liveOpenObservations: OpenObservations = Object.freeze({ file: (path: string) => readStartupFile(path), image: (database: DatabaseSync) => startupImageDigest(database) });

export async function observeOpenImages(database: DatabaseSync, path: string, needs: Readonly<{ file: boolean; laneDigest: boolean }>): Promise<OpenObservations> {
  const file = needs.file ? await observeStartupFile(path) : undefined;
  const image = file?.state === "observed" || needs.laneDigest ? await observeStartupImageDigest(database) : undefined;
  return {
    file: observed => { if (observed !== path || file === undefined) throw new Error("authority-open-observation-missing"); return file; },
    image: observed => { if (observed !== database || image === undefined) throw new Error("authority-open-observation-missing"); return image; },
  };
}

export type StartupPosition = Pick<ChangeLogReader, "cursor" | "singleton" | "schemaCookie">;

export function startupPositionOf({ cursor, schemaCookie, singleton }: StartupPosition): StartupPosition {
  return { cursor, schemaCookie, singleton: { ...singleton } };
}
type StartupCheckpoint = {
  file: StartupFile;
  digest: string;
  inspection?: AuthorityCopyInspection;
  readinessRows?: ReadinessRows;
  pending?: StartupPosition;
};

const startupCheckpoints = new WeakMap<RuntimeAdmission["lifetime"], Map<string, StartupCheckpoint>>();

export function checkpointsFor(admission: RuntimeAdmission) {
  const lifetime = admission.lifetime;
  let checkpoints = startupCheckpoints.get(lifetime);
  if (checkpoints === undefined) {
    checkpoints = new Map<string, StartupCheckpoint>();
    startupCheckpoints.set(lifetime, checkpoints);
  }
  return checkpoints;
}

function checkStartupChanges(database: DatabaseSync, from: StartupPosition, fewestChanges = 1): "proved" | "unproved" {
  if (from.schemaCookie !== readIntPragma(database, "schema_version")) return "unproved";
  let entries: readonly ChangeEntry[];
  try {
    const count = changeLogHighWater(database) - from.cursor;
    if (count < fewestChanges || count > CHANGE_LOG_RETAINED_ENTRIES) return "unproved";
    entries = readAuthorityChanges(database, from.cursor);
    if (entries.length !== count || !entries.every((entry, i) => entry.seq === from.cursor + i + 1)) return "unproved";
  } catch { return "unproved"; }
  assertNativeSchema(database);
  checkSqliteIntegrity(database);
  inspectStoredData(() => validateAuthorityChanges(database, entries, singletonChangeKeys(from.singleton, readSingletonImage(database))));
  inspectStoredData(() => validateNotificationMetadata(database));
  return "proved";
}

export function proveReadLaneChanges(database: DatabaseSync, from: StartupPosition): "proved" | "unproved" {
  return checkStartupChanges(database, from, 0);
}

export function matchesStartupCheckpoint<T extends StartupInspectionCheckpoint>(prior: T | undefined, file: StartupFile | undefined,
  digest: string | undefined): prior is T {
  return prior !== undefined && file !== undefined && prior.digest === digest && sameStartupFile(prior.file, file);
}

export type StartupOwner = {
  checkpoints: Map<string, StartupCheckpoint>;
  file: StartupFile;
  digest: string;
  position: StartupPosition;
  dataVersion: number;
  inspection?: AuthorityCopyInspection;
  readinessRows?: ReadinessRows;
};

export function captureStartupReadiness<T>(db: DatabaseSync, inspect: () => T) {
  const operations = { baseline: changeLogBaseline, changes: readAuthorityChanges, validate: validateAuthorityChanges };
  return captureStartupRows(operations, inspect, () => captureProvedReadinessRows(db, observer => authorityContentFingerprint(db, undefined, observer)));
}

export function validateStartupCheckpoint(db: DatabaseSync, admission: RuntimeAdmission, { path, dataVersion }: Readonly<{ path: string; dataVersion: number }>,
  observe: OpenObservations):
  { reader: ChangeLogReader; owner: StartupOwner } | undefined {
  const checkpoints = checkpointsFor(admission);
  const prior = checkpoints.get(path);
  checkpoints.delete(path);
  const observation = observe.file(path);
  const file = observation.state === "observed" ? observation.file : undefined;
  const image = file === undefined ? undefined : observe.image(db);
  const digest = image?.state === "observed" ? image.digest : undefined;
  let inspection: AuthorityCopyInspection | undefined, readinessRows: ReadinessRows | undefined;
  if (matchesStartupCheckpoint(prior, file, digest)
    && (prior.pending === undefined || checkStartupChanges(db, prior.pending) === "proved")) {
    checkInspectionPragmas(db, true);
    inspection = prior.inspection;
    readinessRows = prior.readinessRows ?? (inspection === undefined ? undefined : captureStartupReadiness(db, () => inspection).rows);
  } else {
    const read = () => AuthorityCopyInspectionSchema.parse(inspectStoppedTransaction(db, path, CURRENT_AUTHORITY_SCHEMA_VERSION, true));
    const captured = digest === undefined ? { result: read(), rows: undefined }
      : captureStartupReadiness(db, read);
    inspection = captured.result;
    readinessRows = captured.rows;
  }
  if (file !== undefined && digest !== undefined) {
    const reader = changeLogBaseline(db);
    return { reader, owner: { checkpoints, file, digest, inspection, readinessRows, position: startupPositionOf(reader), dataVersion } };
  }
  return undefined;
}

function closingCheckpointCandidate(
  db: DatabaseSync, owner: StartupOwner, file: StartupFile, reader: ChangeLogReader | undefined,
): StartupCheckpoint | undefined {
  const image = startupImageDigest(db);
  const digest = image.state === "observed" ? image.digest : undefined;
  if (digest === owner.digest && file.wal === owner.file.wal) return { file, digest, inspection: owner.inspection, readinessRows: owner.readinessRows };
  if (digest !== undefined && owner.file.wal === null && file.wal !== null
    && reader !== undefined && reader.failed === undefined && reader.cursor === changeLogHighWater(db)
    && reader.cursor > owner.position.cursor) return { file, digest, pending: owner.position };
  return undefined;
}

export function captureClosingCheckpoint(db: DatabaseSync, owner: StartupOwner, path: string, reader: ChangeLogReader | undefined): StartupCheckpoint | undefined {
  try {
    if (db.isTransaction) return undefined;
    db.exec("PRAGMA busy_timeout=0; BEGIN");
    const cookie = readIntPragma(db, "schema_version");
    const observation = readStartupFile(path, owner.file.wal === null ? AUTHORITY_WAL_SIZE_LIMIT_BYTES : undefined);
    const file = observation.state === "observed" ? observation.file : undefined;
    const candidate = file !== undefined && file.identity === owner.file.identity && file.main === owner.file.main
      && cookie === owner.position.schemaCookie && readIntPragma(db, "data_version") === owner.dataVersion
      ? closingCheckpointCandidate(db, owner, file, reader) : undefined;
    db.exec("ROLLBACK");
    return candidate;
  } catch { return; }
}

export function publishClosingCheckpoint(owner: StartupOwner, checkpoint: StartupCheckpoint, path: string): void {
  const observation = readStartupFile(path);
  const file = observation.state === "observed" ? observation.file : undefined;
  if (file !== undefined && file.identity === checkpoint.file.identity &&
    ((file.main === checkpoint.file.main && file.wal === checkpoint.file.wal) || (file.wal === null && file.main === checkpoint.digest))) {
    owner.checkpoints.set(path, { ...checkpoint, file });
  }
}

export function inspectAdmittingCheckpointDamage<T>(database: DatabaseSync, inspect: () => T, requireOperationalPragmas = false): RunDamageInspection<T> {
  return inspectAdmittingRunDamage(database, inspect, () => { assertReadLaneDatabase(database, requireOperationalPragmas); });
}

export type StartupFailureEvidence = Readonly<{ kind: "missing" | "shared-damage" | "localized" }> | Readonly<{ kind: "intact"; missingRunSearch: boolean }>
  | Readonly<{ kind: "unproved"; reason: LocalizedRunDamageHold; cause: unknown }> | Readonly<{ kind: "version-skew"; cause: unknown }>;

type OpenedStartupFailure = Readonly<{ database: DatabaseSync; version: number; installationId: string; profileId: string; requiresContinuation: () => boolean }>;

export function readOpenedStartupFailure(opened: OpenedStartupFailure): StartupFailureEvidence {
  const missingRunSearch = readSharedAuthority(opened);
  try { return inspectOpenedStartupFailure(opened, missingRunSearch); }
  catch (error) {
    if (hasUnprovedSourceClosure(error)) throw error;
    if (error instanceof LocalizedRunDamageUnprovedError) return { kind: "unproved", reason: error.reason, cause: error.cause };
    return { kind: "unproved", reason: "not-localized", cause: error };
  }
}

function readSharedAuthority({ database, version, installationId, profileId }: OpenedStartupFailure): boolean {
  const meta = readMetaRow(database);
  if (meta.installation_id !== installationId || meta.profile_id !== profileId) throw new Error("profile-startup-foreign-binding");
  const missingRunSearch = normalizedNativeSchema(database) === expectedNativeSchema(version, true);
  if (!missingRunSearch) assertSettingsPagesReadable(database);
  return missingRunSearch;
}

function assertSettingsPagesReadable(database: DatabaseSync): void {
  try { readAppSettings(database); }
  catch (error) { if (isSqliteDamage(error)) throw error; }
}

function inspectOpenedStartupFailure(opened: OpenedStartupFailure, missingRunSearch: boolean): StartupFailureEvidence {
  try { inspectNativeAuthority(opened.database, opened.version, false, missingRunSearch); }
  catch (error) { return inspectionFailureEvidence(opened, missingRunSearch, error); }
  return { kind: "intact", missingRunSearch };
}

function inspectionFailureEvidence(opened: OpenedStartupFailure, missingRunSearch: boolean, failure: unknown): StartupFailureEvidence {
  const { database, version, requiresContinuation } = opened;
  if (hasUnprovedSourceClosure(failure)) throw failure;
  if (version === CURRENT_AUTHORITY_SCHEMA_VERSION && !missingRunSearch && localizedRunDamage(database, () => assertReadLaneDatabase(database))) {
    return requiresContinuation() ? { kind: "unproved", reason: "continuation-pending", cause: failure } : { kind: "localized" };
  }
  return storeIntegrityOk(database) ? { kind: "version-skew", cause: failure } : { kind: "unproved", reason: "not-localized", cause: failure };
}
