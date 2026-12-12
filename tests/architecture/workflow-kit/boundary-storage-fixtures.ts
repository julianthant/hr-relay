import { CredentialStoreApplyOutcomeSchema } from "../../../src/models/config/credential-store.js";
import { initialProtectedStoreRecord } from "../../../src/models/config/protected-settings.js";
import { AUTHORITY_TABLE_REGISTRY, AuthorityTableRegistrySchema, TableSpecSchema } from "../../../src/models/config/authority.js";
import { ArtifactOutboxStorageRecordSchema, AuthorityBackupRunReportSchema, AuthorityCopyInspectionSchema, StorageDoctorReportSchema } from "../../../src/backend/storage/sqlite/index.js";
import { AuthoritySchemaInspectionSchema } from "../../../src/backend/storage/sqlite/authority-connection.js";
import { BackupHealthSchema, RestoreCandidateSchema } from "../../../src/models/storage/storage-status.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION } from "../../../src/backend/storage/sqlite/migrations.js";
import { UUID_1, UUID_2, HASH_A, HASH_B, NOW } from "./boundary-run-fixtures.js";
import type { BoundarySchemaFixture } from "./boundary-schema-fixtures.js";

const SQLITE_SCHEMA_INSPECTION = {
  applicationId: 1_217_249_861,
  schemaVersion: CURRENT_AUTHORITY_SCHEMA_VERSION,
  authorityGeneration: 0,
  pragmas: { journalMode: "wal", foreignKeys: 1, synchronous: 2, busyTimeoutMs: 250 },
  tables: AUTHORITY_TABLE_REGISTRY.map(({ name, classification }) => ({ name, classification })),
};

const SQLITE_ARTIFACT_OUTBOX = {
  outboxId: UUID_1,
  artifactId: UUID_2,
  projectionId: "retention-record",
  stableKeyFingerprint: HASH_B,
  keyValues: [{ field: "subject", value: "10456712" }],
  sinkId: "xlsx-retention",
  sourceRunId: UUID_1,
  sourceNodeId: "extract",
  state: "pending",
  payload: { schemaHash: HASH_A, value: { artifact: UUID_2 } },
  createdAt: NOW,
};

const AUTHORITY_PENDING_COUNTS = {
  pendingCommands: 1,
  unresolvedWriteIntents: 1,
  providerReservations: 1,
  artifactOutbox: 1,
};
const AUTHORITY_COPY_INSPECTION = {
  applicationId: 1_217_249_861,
  schemaVersion: CURRENT_AUTHORITY_SCHEMA_VERSION,
  installationId: UUID_1,
  profileId: UUID_2,
  pageCount: 24,
  authorityGeneration: 4,
  authorityContentFingerprint: HASH_A,
  quickCheck: "ok",
  foreignKeyViolations: 0,
  invariants: { state: "valid", violations: [] },
  tables: AUTHORITY_TABLE_REGISTRY.map(({ name, classification }) => ({ name, classification })),
  counts: AUTHORITY_PENDING_COUNTS,
};
const BACKUP_VERIFICATION = {
  state: "verified",
  observedFrom: "backup-copy",
  observedAt: NOW,
  applicationId: 1_217_249_861,
  schemaVersion: CURRENT_AUTHORITY_SCHEMA_VERSION,
  installationId: UUID_1,
  profileId: UUID_2,
  pageCount: 24,
  authorityGeneration: 4,
  authorityContentFingerprint: HASH_A,
  quickCheck: "ok",
  foreignKeyViolations: 0,
  invariantViolations: [],
  exactTableRegistry: true,
};
const BACKUP_MANIFEST = {
  kind: "hrauto-authority-backup",
  manifestVersion: 4,
  backupFileName: "authority-g4.sqlite",
  sourceDatabaseIdentity: HASH_B,
  applicationId: 1_217_249_861,
  schemaVersion: CURRENT_AUTHORITY_SCHEMA_VERSION,
  installationId: UUID_1,
  profileId: UUID_2,
  pageCount: 24,
  authorityGeneration: 4,
  authorityContentFingerprint: HASH_A,
  createdAt: NOW,
  byteSize: 4096,
  sha256: HASH_B,
  verification: BACKUP_VERIFICATION,
};
const HEALTH_CAUSE = { code: "backup-stale", summary: "verified backup is behind authority" };
const RESTORE_CANDIDATE = {
  state: "verified-compatible",
  selection: "single-database",
  schemaVersion: CURRENT_AUTHORITY_SCHEMA_VERSION,
  restoreEligibility: { state: "eligible" },
  manifestFileName: "authority-g4.sqlite.manifest.json",
  backupFileName: "authority-g4.sqlite",
  createdAt: NOW,
  authorityGeneration: 4,
  ageMs: 1_000,
  generationGap: { state: "known", value: 0 },
};

const STORAGE_DOCTOR_REPORT = {
  recovery: { state: "clear" },
  authorityUpgrades: { state: "absent", reason: "journal-empty" },
  tombstoneOrdinals: { state: "available", findings: [{ code: "tombstone-ordinal-unknown", runId: UUID_1, missingFields: ["runNumber"] }] },
  protectedSettings: { state: "unavailable", cause: { code: "authority-unavailable", summary: "protected settings fixture is unavailable" } },
  kind: "authority-storage-doctor",
  mode: "read-only",
  checkedAt: NOW,
  sourceDatabaseIdentity: HASH_B,
  authority: { state: "healthy", inspection: AUTHORITY_COPY_INSPECTION },
  counts: { state: "available", values: AUTHORITY_PENDING_COUNTS },
  spanAuthority: { state: "reconciled", streamRunCount: 0, liveRunCount: 0, deleted: [] },
  backup: { state: "current", latest: RESTORE_CANDIDATE },
  restoreCandidates: [RESTORE_CANDIDATE],
};

export const STORAGE_SCHEMAS: readonly BoundarySchemaFixture[] = [
  { name: "AuthorityTableSpec", schema: TableSpecSchema, fixtures: AUTHORITY_TABLE_REGISTRY },
  { name: "AuthorityTableRegistry", schema: AuthorityTableRegistrySchema, fixtures: [AUTHORITY_TABLE_REGISTRY] },
  { name: "AuthoritySchemaInspection", schema: AuthoritySchemaInspectionSchema, fixtures: [SQLITE_SCHEMA_INSPECTION] },
  { name: "ArtifactOutboxStorageRecord", schema: ArtifactOutboxStorageRecordSchema, fixtures: [SQLITE_ARTIFACT_OUTBOX], openFixturePaths: ["payload.value"] },
  { name: "AuthorityCopyInspection", schema: AuthorityCopyInspectionSchema, fixtures: [AUTHORITY_COPY_INSPECTION] },
  { name: "CredentialStoreApplyOutcome", schema: CredentialStoreApplyOutcomeSchema, fixtures: [{ state: "applied", record: initialProtectedStoreRecord() }] },
  { name: "AuthorityBackupRunReport", schema: AuthorityBackupRunReportSchema, fixtures: [{ state: "verified", requestedGeneration: 4, finalGeneration: 4, coalescedRequests: 1, followUpPerformed: false, manifests: [BACKUP_MANIFEST] }] },
  { name: "RestoreCandidate", schema: RestoreCandidateSchema, fixtures: [
    RESTORE_CANDIDATE,
    { ...RESTORE_CANDIDATE, generationGap: { state: "unavailable", reason: "live authority is degraded" } },
    { state: "invalid", manifestFileName: "bad.manifest.json", cause: { code: "backup-invalid", summary: "checksum mismatch" } },
  ] },
  { name: "BackupHealth", schema: BackupHealthSchema, fixtures: [
    { state: "current", latest: RESTORE_CANDIDATE },
    { state: "stale", latest: RESTORE_CANDIDATE, cause: HEALTH_CAUSE },
    { state: "missing", cause: { code: "backup-missing", summary: "no backup exists" } },
    { state: "invalid", cause: { code: "backup-invalid", summary: "checksum mismatch" } },
  ] },
  { name: "StorageDoctorReport", schema: StorageDoctorReportSchema, fixtures: [
    STORAGE_DOCTOR_REPORT,
    { ...STORAGE_DOCTOR_REPORT, tombstoneOrdinals: { state: "unavailable", cause: HEALTH_CAUSE }, authority: { state: "degraded", cause: HEALTH_CAUSE }, counts: { state: "unavailable", cause: HEALTH_CAUSE }, backup: { state: "missing", cause: { code: "backup-missing", summary: "no backup exists" } }, restoreCandidates: [] },
  ] },
];
