import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { AuthorityEvidenceSchemaUpgradeRecordSchema } from "../../../../models/config/authority.js";
import { evidenceSchemaSourceDigest, type EvidenceSchemaOwner } from "../../../../models/storage/evidence-schema-admission.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../rules/identity/ids.js";
import type { Clock } from "../../../../rules/time/clock.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import type { AnyWorkflowDescriptor } from "../../../../workflow-kit/workflow.js";
import type { RuntimeAdmission } from "../../admission/admission.js";
import { retainAuthoritySourceClosure } from "../../source-closure.js";
import { existingDatabaseLocation } from "../authority-connection.js";
import { commitVerifiedUpgrade, inspectNativeAuthority, inspectStoppedTransaction } from "../authority-inspection.js";
import { requireStoppedUpgradeSource } from "../authority-stopped-reads.js";
import { assertAuthorityUpgradeAppend, evidenceSchemaPlanDigest, verifiedEvidenceSchemaRecords } from "../authority-upgrades.js";
import type { VerifiedBackup } from "../backup-service.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION } from "../migrations.js";
import type { inspectEvidenceSchemaUpgrade } from "./evidence-schema-inspection.js";

type ConversionInput = Readonly<{
  admission: RuntimeAdmission;
  descriptors: readonly AnyWorkflowDescriptor[];
  processLockRoot: string;
  clock: Clock;
  expectedFingerprint: string;
  backup: VerifiedBackup;
  inspect: typeof inspectEvidenceSchemaUpgrade;
  verifyBackup: (admission: RuntimeAdmission, path: string) => VerifiedBackup;
}>;

function assertConversionBackup({ admission, backup, verifyBackup, expectedFingerprint }: ConversionInput, inspection: ReturnType<typeof inspectEvidenceSchemaUpgrade>["inspection"]): void {
  const verified = verifyBackup(admission, backup.manifestPath), binding = admission.profileBinding;
  if (canonicalJsonStringify(verified) !== canonicalJsonStringify(backup) || verified.manifest.installationId !== binding.installationId
    || verified.manifest.profileId !== binding.profileId || verified.manifest.schemaVersion !== CURRENT_AUTHORITY_SCHEMA_VERSION
    || verified.manifest.authorityContentFingerprint !== expectedFingerprint || verified.manifest.authorityGeneration !== inspection.authorityGeneration)
    throw new Error("evidence-schema-conversion-backup-changed");
}

export function convertEvidenceSchemas(input: ConversionInput): void {
  const { admission, descriptors, processLockRoot, clock, expectedFingerprint, backup } = input;
  admission.upgrade.assertStoppedProtectedSettingsUpgrade();
  const path = join(admission.stateRoot, "state.db");
  requireStoppedUpgradeSource(admission, path, processLockRoot, clock);
  const plan = input.inspect(admission, descriptors);
  // One record per backed source: the journal keys a settled upgrade by its source fingerprint.
  const conversion = plan.pending[0];
  if (conversion === undefined || plan.inspection.authorityContentFingerprint !== expectedFingerprint)
    throw new Error("evidence-schema-conversion-source-changed");
  assertConversionBackup(input, plan.inspection);
  const statement = AuthorityEvidenceSchemaUpgradeRecordSchema.omit({ evidenceSchemaMac: true }).parse({ recordKey: randomUUID(), upgradeId: expectedFingerprint, phase: "settled",
    fromSchemaVersion: CURRENT_AUTHORITY_SCHEMA_VERSION, toSchemaVersion: CURRENT_AUTHORITY_SCHEMA_VERSION,
    planDigest: evidenceSchemaPlanDigest(expectedFingerprint, conversion),
    evidenceSchemas: conversion, backup: { manifestPath: `backups/authority/${backup.manifest.backupFileName}.manifest.json`, sha256: backup.manifest.sha256, authorityGeneration: plan.inspection.authorityGeneration },
    by: LOCAL_OPERATOR_ACTOR_ID, recordedAt: clock.now().toISOString() });
  const record = AuthorityEvidenceSchemaUpgradeRecordSchema.parse({ ...statement, evidenceSchemaMac: admission.upgrade.sealStoppedEvidenceSchemaConversion(statement) });
  const database = new DatabaseSync(existingDatabaseLocation(path), { enableForeignKeyConstraints: true, timeout: 250 });
  let primary: { error: unknown } | undefined;
  try {
    commitEvidenceSchemaConversion(database, { admission, path, expectedFingerprint, backup, record });
  } catch (error) { primary = { error }; }
  try { database.close(); }
  catch (error) { throw retainAuthoritySourceClosure(primary === undefined ? [error] : [primary.error, error], { database, admission }); }
  if (primary !== undefined) throw primary.error;
}

type ConversionCommit = Pick<ConversionInput, "admission" | "expectedFingerprint" | "backup"> & Readonly<{
  path: string;
  record: ReturnType<typeof AuthorityEvidenceSchemaUpgradeRecordSchema.parse>;
}>;

function commitEvidenceSchemaConversion(database: DatabaseSync, { admission, path, expectedFingerprint, backup, record }: ConversionCommit): void {
  database.exec("BEGIN EXCLUSIVE");
  try {
    admission.upgrade.assertStoppedProtectedSettingsUpgrade();
    if (inspectStoppedTransaction(database, path, CURRENT_AUTHORITY_SCHEMA_VERSION).authorityContentFingerprint !== expectedFingerprint)
      throw new Error("evidence-schema-conversion-source-changed");
    assertAuthorityUpgradeAppend(database, { type: "convert-evidence", id: record.evidenceSchemas.id }, record.phase);
    database.prepare("INSERT INTO database_upgrades(id,upgrade_id,phase,backup_digest,payload_json,created_at) VALUES(?,?,?,?,?,?)")
      .run(record.recordKey, record.upgradeId, record.phase, backup.manifest.sha256, canonicalJsonStringify(record), record.recordedAt);
    const inspection = inspectNativeAuthority(database);
    admission.upgrade.assertStoppedProtectedSettingsUpgrade();
    commitVerifiedUpgrade(database, path, inspection);
  } catch (error) {
    try { database.exec("ROLLBACK"); }
    catch (rollback) { throw retainAuthoritySourceClosure([error, rollback], { database, admission }); }
    throw error;
  }
}

type HashInput = Readonly<{ owner: EvidenceSchemaOwner; source: unknown; sourceSchemaHash: string; currentSchemaHash: string }>;

export function readEvidenceSchemaHash(database: DatabaseSync, admission: RuntimeAdmission, input: HashInput): string {
  const { owner, source, sourceSchemaHash, currentSchemaHash } = input;
  const records = verifiedEvidenceSchemaRecords(database, admission, admission.profileBinding);
  const retired = records.get("retired-input-generation")?.evidenceSchemas;
  const retirement = retired?.id === "retired-input-generation"
    ? retired.retirements.find(entry => canonicalJsonStringify(entry.owner) === canonicalJsonStringify(owner)) : undefined;
  if (retirement !== undefined) {
    if (retirement.sourceSchemaHash !== sourceSchemaHash || retirement.sourceDigest !== evidenceSchemaSourceDigest(owner, source))
      throw new Error("evidence-schema-admission-source-changed");
    return sourceSchemaHash;
  }
  const conversion = records.get("profile-name-domain")?.evidenceSchemas;
  const certificate = conversion?.id === "profile-name-domain"
    ? conversion.admissions.find(entry => canonicalJsonStringify(entry.owner) === canonicalJsonStringify(owner)) : undefined;
  if (certificate === undefined) return sourceSchemaHash;
  if (certificate.sourceSchemaHash !== sourceSchemaHash || certificate.currentSchemaHash !== currentSchemaHash
    || certificate.sourceDigest !== evidenceSchemaSourceDigest(owner, source)) throw new Error("evidence-schema-admission-source-changed");
  return certificate.currentSchemaHash;
}
