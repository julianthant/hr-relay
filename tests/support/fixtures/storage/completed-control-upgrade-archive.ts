import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createPrivateDirectory, writePrivateStage } from "../../../../src/backend/storage/private-path.js";
import { AUTHORITY_APPLICATION_ID, LOG_DATABASE_CUTOVER_AUTHORITY_SCHEMA_VERSION } from "../../../../src/models/config/authority-schema-versions.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";

const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const date = "2026-01-01T00:00:00.000Z";

export function archiveFileProof(path: string) {
  const { dev, ino } = lstatSync(path, { bigint: true });
  const encode = (value: bigint) => Number.isSafeInteger(Number(value)) ? Number(value) : value.toString();
  return { device: encode(dev), inode: encode(ino), digest: sha256(readFileSync(path)) };
}

function authorityBackup(directory: string, binding: { installationId: string; profileId: string }) {
  createPrivateDirectory(directory, { mode: 0o700 });
  const database = join(directory, `authority-g1-20260101000000000-${randomUUID()}.sqlite`);
  const write = (path: string, value: string) => {
    const bytes = Buffer.from(value);
    writePrivateStage(path, bytes);
    return { byteSize: bytes.length, sha256: sha256(bytes) };
  };
  const image = write(database, "synthetic authority image");
  const logFiles = {
    timeline: write(`${database}.timeline.db`, "synthetic timeline image"),
    dashboard: write(`${database}.dashboard.db`, "synthetic dashboard image"),
  };
  const identity = { ...binding, applicationId: AUTHORITY_APPLICATION_ID, schemaVersion: LOG_DATABASE_CUTOVER_AUTHORITY_SCHEMA_VERSION, authorityGeneration: 1, pageCount: 1,
    authorityContentFingerprint: sha256("synthetic authority fingerprint") };
  const manifest = { ...identity, kind: "hrauto-authority-backup", manifestVersion: 4, backupFileName: database.slice(directory.length + 1),
    sourceDatabaseIdentity: sha256(JSON.stringify([AUTHORITY_APPLICATION_ID, binding.installationId, binding.profileId])),
    createdAt: date, ...image, logFiles,
    verification: { ...identity, state: "verified", observedFrom: "backup-copy", observedAt: date,
      quickCheck: "ok", foreignKeyViolations: 0, invariantViolations: [], exactTableRegistry: true } };
  const manifestPath = `${database}.manifest.json`;
  writeArchiveJson(manifestPath, manifest);
  return { database, manifestPath, verifiedBackup: { manifest, manifestSha256: sha256(readFileSync(manifestPath)) } };
}

export function writeArchiveJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 1)}\n`, { mode: 0o600 });
}

export function archiveBytes(directory: string): Record<string, Buffer> {
  const bytes: Record<string, Buffer> = {};
  for (const member of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, member.name);
    if (member.isDirectory()) {
      for (const [name, file] of Object.entries(archiveBytes(path))) bytes[`${member.name}/${name}`] = file;
    } else bytes[member.name] = readFileSync(path);
  }
  return bytes;
}

type ArchiveFormat = 5 | 6 | 7 | 8 | 9 | 10;

function beforeFile(prefix: string, role: string, value: unknown) {
  const path = `${prefix}.${role}.before.json`;
  writeArchiveJson(path, value);
  return archiveFileProof(path);
}

const stage = (value: unknown) => ({ device: 0, inode: 0, digest: sha256(JSON.stringify(value)) });

function priorContinuity(installationId: string, format: ArchiveFormat, digest: string) {
  if (format === 5) return { installationId, generation: 0, operations: [], device: 0, inode: 0, erasures: [], duo: [],
    schemaVersion: 3, completedRestores: [], digest };
  const continuity = { installationId, revision: 1, generation: 0, operations: [] };
  if (format === 6) return { ...continuity, schemaVersion: 4, completedRestores: [], erasures: [], duo: [], digest };
  return { ...continuity, schemaVersion: 5, completedRestores: [], digest };
}

export function completedFirstControlUpgradeGroup(directory: string, installationId: string) {
  const operationId = randomUUID(), prefix = join(directory, operationId);
  const prior = { schemaVersion: 1, installationId, generation: 0, operations: [], device: 0, inode: 0, erasures: [],
    digest: sha256("synthetic first registry") };
  const current = { ...prior, schemaVersion: 3, duo: [], completedRestores: [] };
  const controlBackup = beforeFile(prefix, "control", prior), markerBackup = beforeFile(prefix, "marker", { schemaVersion: 2 });
  const sourceEvidence = canonicalJsonStringify({ prior, profiles: [], verifiers: controlBackup, pepper: markerBackup });
  writeArchiveJson(`${prefix}.receipt.json`, { schemaVersion: 1, installationId, operationId, prior, current, controlBackup, markerBackup,
    priorControl: controlBackup, priorMarker: markerBackup, controlStage: stage(current), markerStage: stage({ schemaVersion: 4 }), sourceEvidence });
}

function registryPublication(installationId: string, profileId: string, format: ArchiveFormat, includeProfile: boolean) {
  const profile = { profileId, registration: { operationId: randomUUID(), commandId: randomUUID(), writeId: randomUUID(), credentialRevision: 1 },
    firstName: "Sample", lastName: "Person", initials: "SP", timekeeperName: "Sample Person", createdAt: date, lastSignedInAt: date,
    credentialState: "saved", duoState: "not-set-up", lifecycle: "ready" };
  const registryFields = { profiles: includeProfile ? [profile] : [], sessionGeneration: 0, activeProfileId: null };
  const registry = { schemaVersion: 3, installationId, revision: 1, ...registryFields };
  const priorDocument = format === 5 ? { schemaVersion: 2, ...registryFields } : registry;
  const { createdAt, lastSignedInAt, credentialState, duoState, lifecycle, ...profileIdentity } = profile;
  const publishedProfile = { ...profileIdentity, timekeeperInitials: "SP", createdAt, lastSignedInAt, credentialState, duoState, lifecycle };
  const document = format <= 8 ? registry : { ...registry, schemaVersion: format === 9 ? 4 : 5,
    profiles: registry.profiles.map(row => ({ ...row, timekeeperInitials: "SP" })) };
  const registryStage = stage(format === 10 ? { ...document, profiles: [publishedProfile] } : document);
  return { priorDocument, document, registryStage };
}

export function completedControlUpgradeGroup(directory: string, installationId: string, format: ArchiveFormat,
  { retained = [], registryProfileId }: { retained?: readonly unknown[]; registryProfileId?: string } = {}) {
  const operationId = randomUUID(), profileId = registryProfileId ?? randomUUID(), prefix = join(directory, operationId);
  const { priorDocument, document, registryStage } = registryPublication(installationId, profileId, format, format === 10 || registryProfileId !== undefined);
  const continuity = { installationId, revision: 1, generation: 0, operations: [] };
  const prior = priorContinuity(installationId, format, sha256(canonicalJsonStringify(priorDocument)));
  const currentVersion = { 5: 4, 6: 5, 7: 6, 8: 7, 9: 7, 10: 7 }[format];
  const current = { ...continuity, schemaVersion: currentVersion, ...(format === 5 ? { erasures: [], duo: [] } : {}),
    ...(format <= 7 ? { completedRestores: [] } : {}), digest: sha256(canonicalJsonStringify(document)) };
  const controlStage = stage(format === 10 ? { schemaVersion: 7, installationId, digest: current.digest,
    revision: current.revision, generation: current.generation, operations: current.operations } : current);
  const registryBackup = beforeFile(prefix, "registry", priorDocument), controlBackup = beforeFile(prefix, "control", prior);
  const markerBackup = beforeFile(prefix, "marker", { schemaVersion: prior.schemaVersion + 1 });
  const backupDirectory = `${operationId}.${profileId}.authority`;
  const archive = format === 10 ? authorityBackup(join(directory, backupDirectory), { installationId, profileId }) : undefined;
  const browsers = { installationId, revision: 0, nextGeneration: 1, roots: [],
    ...(format === 7 ? { schemaVersion: 1 } : { schemaVersion: 3, nextHandle: 1 }) };
  const backups = archive === undefined ? [] : [{ profileId, directory: backupDirectory, verifiedBackup: archive.verifiedBackup }];
  const receipt = { schemaVersion: format <= 6 ? 2 : 3, installationId, operationId, priorDocument, prior, document, current,
    registryBackup, controlBackup, markerBackup, priorRegistry: registryBackup, priorControl: controlBackup, priorMarker: markerBackup,
    registryStage, controlStage, markerStage: stage({ schemaVersion: format }), retained,
    ...(format === 5 ? {} : { phase: "publishing", credentials: [], backups }),
    ...(format <= 6 ? {} : { browsers, browserStage: { ...stage(browsers), digest: sha256(canonicalJsonStringify(browsers)) } }),
    sourceEvidence: canonicalJsonStringify({ prior, profiles: document.profiles.map(row => ({ profileId: row.profileId })),
      verifiers: registryBackup, pepper: controlBackup }) };
  const receiptPath = `${prefix}.receipt.json`;
  writeArchiveJson(receiptPath, receipt);
  return { prefix, operationId, receiptPath, receipt, archive, backupDirectory };
}
