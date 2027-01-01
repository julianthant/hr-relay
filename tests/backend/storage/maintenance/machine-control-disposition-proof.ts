import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { RuntimeAdmission } from "../../../../src/backend/storage/admission/admission.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { inspectAuthorityBackupReadOnly } from "../../../../src/backend/storage/sqlite/backup-inspection.js";
import { backupLogPaths } from "../../../../src/backend/storage/sqlite/backup-service.js";
import { AuthorityBackupManifestSchema } from "../../../../src/backend/storage/sqlite/recovery-contracts.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import type { priorFormatFixture } from "./machine-control-predecessor.js";

type Fixture = Awaited<ReturnType<typeof priorFormatFixture>>;

const ArchivedAuthoritySchema = z.strictObject({ profileId: z.uuid(), directory: z.string(),
  verifiedBackup: z.strictObject({ manifest: AuthorityBackupManifestSchema, manifestSha256: z.string() }) });

export function assertNoStoppedStoreWitness({ workspace, machineRoot, profileId }: Pick<Fixture, "workspace" | "machineRoot" | "profileId">): void {
  for (const root of [machineRoot, join(workspace, ".tracker", "control")]) {
    assert.deepEqual(readdirSync(root).filter(name => name.startsWith(`stopped-store-${profileId}.`)), []);
  }
}

export function assertControlUpgradeArchive({ f, receiptId, maintenance, retainedNames, installationId }: {
  f: Fixture; receiptId: unknown; maintenance: RuntimeAdmission; retainedNames: readonly string[]; installationId: string;
}): string {
  const directory = join(f.workspace, ".tracker", "control", "profile-control-upgrades"), id = z.uuid().parse(receiptId);
  for (const row of f.beforeTuple) {
    const backup = join(directory, `${id}.${row.role}.before.json`);
    assert.deepEqual(readFileSync(backup), row.bytes);
    assert.equal(statSync(backup).mode & 0o7777, 0o600);
  }
  const receipt = z.looseObject({ schemaVersion: z.literal(3), phase: z.literal("publishing"), operationId: z.literal(id), installationId: z.literal(installationId),
    retained: z.array(z.looseObject({ name: z.string() })), backups: z.array(ArchivedAuthoritySchema), credentials: z.array(z.strictObject({ profileId: z.uuid(),
    plan: z.looseObject({ digest: z.string(), operation: z.looseObject({ priorHead: z.unknown(),
      files: z.array(z.looseObject({ kind: z.enum(["protected", "duo", "chatgpt"]), prior: z.unknown(), bytes: z.string() })) }) }) })) })
    .parse(JSON.parse(readFileSync(join(directory, `${id}.receipt.json`), "utf8")));
  const source = receipt.credentials.find(row => row.profileId === f.profileId); assert.ok(source);
  assert.equal(createHash("sha256").update(canonicalJsonStringify(source.plan.operation)).digest("hex"), source.plan.digest);
  assert.deepEqual(source.plan.operation.priorHead, f.priorHead);
  for (const kind of ["protected", "duo", "chatgpt"] as const) {
    const file: (typeof source.plan.operation.files)[number] | undefined = source.plan.operation.files.find(row => row.kind === kind); assert.ok(file);
    assert.deepEqual(file.prior, f.priorFiles[kind]);
    const path = kind === "duo" ? join(f.machineRoot, "duo-credentials", `${f.profileId}.json`)
      : join(f.profileRoot, "credentials", kind === "protected" ? "protected.json" : "chatgpt-account.json");
    assert.deepEqual(readFileSync(path), Buffer.from(file.bytes, "base64"));
  }

  assert.deepEqual(receipt.retained.map(row => row.name).sort(), [...retainedNames].sort());
  assert.equal(receipt.backups.length, 1);
  const archived = receipt.backups[0]; assert.ok(archived);
  assert.equal(archived.profileId, f.profileId);
  assert.equal(archived.directory, `${id}.${f.profileId}.authority`);
  assert.deepEqual(readdirSync(directory).sort(), [...retainedNames, `${id}.registry.before.json`, `${id}.control.before.json`,
    `${id}.marker.before.json`, `${id}.receipt.json`, archived.directory].sort());
  assert.equal(existsSync(join(f.workspace, ".tracker", "control", "profile-control-upgrade.json")), false);
  assertArchivedAuthority(f, maintenance, { directory, archived, installationId, receiptPath: join(directory, `${id}.receipt.json`) });
  return directory;
}

function assertArchivedAuthority(f: Fixture, maintenance: RuntimeAdmission,
  { directory, archived, installationId, receiptPath }: {
    directory: string; archived: z.infer<typeof ArchivedAuthoritySchema>; installationId: string; receiptPath: string;
  }): void {
  const sqlDirectory = join(directory, archived.directory), manifest = archived.verifiedBackup.manifest;
  assert.deepEqual(readdirSync(sqlDirectory).sort(),
    [manifest.backupFileName, `${manifest.backupFileName}.manifest.json`, ...backupLogPaths(manifest.backupFileName)].sort());
  assert.equal(statSync(sqlDirectory).mode & 0o7777, 0o700);
  const manifestPath = join(sqlDirectory, `${manifest.backupFileName}.manifest.json`), sqlPath = join(sqlDirectory, manifest.backupFileName);
  const manifestBytes = readFileSync(manifestPath), sqlBytes = readFileSync(sqlPath);
  assert.deepEqual(AuthorityBackupManifestSchema.parse(JSON.parse(manifestBytes.toString("utf8"))), manifest);
  assert.equal(createHash("sha256").update(manifestBytes).digest("hex"), archived.verifiedBackup.manifestSha256);
  assert.equal(createHash("sha256").update(sqlBytes).digest("hex"), manifest.sha256);
  assert.equal(sqlBytes.length, manifest.byteSize);
  assert.equal(manifest.installationId, installationId);
  assert.equal(manifest.profileId, f.profileId);
  assert.equal(manifest.sourceDatabaseIdentity, AuthorityDatabase.stopped.sourceDatabaseIdentity({ kind: "profile", binding: { installationId, profileId: f.profileId } }));
  assert.equal(manifest.authorityContentFingerprint, f.sourceInspection.authorityContentFingerprint);
  assert.equal(manifest.authorityGeneration, f.sourceInspection.authorityGeneration);
  assert.equal(manifest.schemaVersion, f.sourceInspection.schemaVersion);
  let copy: RuntimeAdmission | undefined;
  let archivedInspection: ReturnType<typeof inspectAuthorityBackupReadOnly>;
  try {
    copy = maintenance.copies.verifiedReadOnlyCopy(sqlPath, manifest.sha256);
    archivedInspection = inspectAuthorityBackupReadOnly(copy, sqlPath, manifest.schemaVersion);
  } catch (error) {
    maintenance.retainSourceClosure(error); copy?.retainSourceClosure(error); throw error;
  } finally { copy?.release(); }
  assert.equal(archivedInspection.installationId, f.sourceInspection.installationId);
  assert.equal(archivedInspection.profileId, f.sourceInspection.profileId);
  assert.equal(archivedInspection.installationId, manifest.installationId);
  assert.equal(archivedInspection.profileId, manifest.profileId);
  assert.equal(archivedInspection.schemaVersion, f.sourceInspection.schemaVersion);
  assert.equal(archivedInspection.authorityGeneration, f.sourceInspection.authorityGeneration);
  assert.equal(archivedInspection.authorityContentFingerprint, f.sourceInspection.authorityContentFingerprint);
  assert.equal(AuthorityDatabase.stopped.sourceDatabaseIdentity({ kind: "profile", binding: {
    installationId: z.uuid().parse(archivedInspection.installationId), profileId: z.uuid().parse(archivedInspection.profileId) } }), manifest.sourceDatabaseIdentity);
  for (const path of [manifestPath, sqlPath, receiptPath]) assert.equal(statSync(path).mode & 0o7777, 0o600);
}

export function assertBackedCurrentRegistry(f: Fixture, maintenance: RuntimeAdmission, profileIds: readonly string[]) {
  assert.deepEqual(JSON.parse(readFileSync(f.markerPath, "utf8")), { schemaVersion: 11 });
  const registry = maintenance.readProfileRegistry();
  assert.equal(registry.schemaVersion, 6);
  assert.deepEqual(registry.profiles.map(row => row.profileId).sort(), [...profileIds].sort());
  assert.equal(existsSync(f.verifierPath), false);
  assert.ok(readdirSync(join(f.profileRoot, "backups", "authority")).some(name => name.endsWith(".manifest.json")));
}
