import type { DatabaseSync } from "node:sqlite";
import type { RuntimeAdmission } from "../../admission/admission.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION } from "../migrations.js";
import { readAuthorityChanges, changeLogHighWater, CHANGE_LOG_RETAINED_ENTRIES, changeLogBaseline,
  validateAuthorityChanges, readSingletonImage, type ChangeLogReader } from "../authority-change-admission.js";
import { singletonChangeKeys, type ChangeEntry } from "../authority-change-log.js";
import { readIntPragma, AUTHORITY_WAL_SIZE_LIMIT_BYTES } from "../authority-connection.js";
import { inspectRunDamage } from "../authority-run-damage.js";
import { inspectStoredData } from "../authority-errors.js";
import { assertNativeSchema, authorityContentFingerprint, checkSqliteIntegrity, checkInspectionPragmas, inspectStoppedTransaction, sameStartupFile,
  startupImageDigest } from "../authority-inspection.js";
import { validateNotificationMetadata } from "../notification-publications.js";
import { AuthorityCopyInspectionSchema, type AuthorityCopyInspection } from "../recovery-contracts.js";
import { observeStartupFile, readStartupFile, type StartupFile } from "../startup-file-proof.js";
import { observeStartupImageDigest } from "../authority-startup-image-proof.js";
import { captureProvedReadinessRows, captureStartupRows, type ReadinessRows } from "../authority-readiness-rows.js";

export type StartupReadiness = Readonly<{ readinessRows?: ReadinessRows; readinessCapped?: true }>;
export type StartupInspectionCheckpoint = Readonly<{ file: StartupFile; digest: string; inspection?: AuthorityCopyInspection }> & StartupReadiness;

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
  readinessCapped?: true;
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
  readinessCapped?: true;
};

export function inspectServingOpen<T>(db: DatabaseSync, inspect: () => T, writable = false) {
  const checked = inspectRunDamage(db, inspect, writable);
  if (checked.kind === "corrupt") throw checked.error;
  return checked.kind === "confined" ? { result: checked.result, confined: true as const } : { result: checked.result, confined: false as const };
}

export function startupReadinessOf({ readinessRows, readinessCapped }: StartupReadiness): StartupReadiness {
  if (readinessRows !== undefined) return { readinessRows };
  return readinessCapped === true ? { readinessCapped } : {};
}

export function startupReadinessCaptured(checkpoint: StartupReadiness | undefined): boolean {
  return checkpoint?.readinessRows !== undefined || checkpoint?.readinessCapped === true;
}

export function captureStartupReadiness<T>(db: DatabaseSync, inspect: () => T): StartupReadiness & { result: T } {
  const operations = { baseline: changeLogBaseline, changes: readAuthorityChanges, validate: validateAuthorityChanges };
  const { result, rows } = captureStartupRows(operations, inspect,
    () => captureProvedReadinessRows(db, observer => authorityContentFingerprint(db, undefined, observer)));
  return rows === undefined ? { result, readinessCapped: true } : { result, readinessRows: rows };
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
  let inspection: AuthorityCopyInspection | undefined, readiness: StartupReadiness = {};
  if (matchesStartupCheckpoint(prior, file, digest)
    && (prior.pending === undefined || checkStartupChanges(db, prior.pending) === "proved")) {
    checkInspectionPragmas(db, true);
    const proved = prior.inspection;
    inspection = proved;
    if (startupReadinessCaptured(prior)) readiness = startupReadinessOf(prior);
    else if (proved !== undefined) readiness = startupReadinessOf(captureStartupReadiness(db, () => proved));
  } else {
    const read = () => AuthorityCopyInspectionSchema.parse(inspectStoppedTransaction(db, path, CURRENT_AUTHORITY_SCHEMA_VERSION, true));
    const captured = digest === undefined ? { result: read() } : captureStartupReadiness(db, read);
    inspection = captured.result;
    readiness = startupReadinessOf(captured);
  }
  if (file !== undefined && digest !== undefined) {
    const reader = changeLogBaseline(db);
    return { reader, owner: { checkpoints, file, digest, inspection, ...readiness, position: startupPositionOf(reader), dataVersion } };
  }
  return undefined;
}

function closingCheckpointCandidate(
  db: DatabaseSync, owner: StartupOwner, file: StartupFile, reader: ChangeLogReader | undefined,
): StartupCheckpoint | undefined {
  const image = startupImageDigest(db);
  const digest = image.state === "observed" ? image.digest : undefined;
  if (digest === owner.digest && file.wal === owner.file.wal) return { file, digest, inspection: owner.inspection, ...startupReadinessOf(owner) };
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
