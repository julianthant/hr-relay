import { createHmac, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import type { z } from "zod";
import { AuthorityEvidenceSchemaUpgradeRecordSchema } from "../../../../models/config/authority.js";
import type { Clock } from "../../../../rules/time/clock.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { readPrivateFile } from "../../configuration/credential-safe-file.js";
import type { StoppedBackupClosure } from "../../maintenance/profile-inventory.js";
import type { RuntimeAdmission } from "../admission.js";
import type { OfflineMaintenanceOperation } from "../lifetime-lock.js";
import { recordOf } from "./admission-record.js";

type Qualified = Readonly<{ sourceFingerprint: string; backupSha256: string }>;
type QualifyInput = Readonly<{ closure: StoppedBackupClosure; backupManifestPath: string; operation: OfflineMaintenanceOperation; clock: Clock; processLockRoot: string }>;

function assertStoppedProtectedSettingsUpgrade(self: RuntimeAdmission): void {
  self.assertLive();
  const r = recordOf(self);
  if (r.scope !== "profile-maintenance" || r.mode !== "exclusive" || r.profileParent === undefined
    || r.protectedSettingsUpgrade === undefined || r.protectedSettingsUpgrade.kind === "revoked") throw new Error("protected-settings-upgrade-stopped-owner-required");
  r.profileParent.checks.assertExclusive();
  self.machine.assertOfflineMaintenance(self.machine.maintenanceOperation());
}

async function qualifyStoppedProtectedSettingsUpgrade(self: RuntimeAdmission, input: QualifyInput): Promise<void> {
  assertStoppedProtectedSettingsUpgrade(self);
  const { closure, backupManifestPath, operation, clock, processLockRoot } = input;
  const { assertStoppedBackupClosure } = await import("../../maintenance/profile-inventory.js");
  const { verifyStoppedBackupManifestAtPath } = await import("../../sqlite/stopped-backup-verification.js");
  const { stoppedUpgradeInspection } = await import("../../sqlite/authority-database/stopped-upgrade-inspection.js");
  const assertCurrent = (): Qualified => {
    assertStoppedProtectedSettingsUpgrade(self);
    self.machine.assertOfflineMaintenance(operation);
    assertStoppedBackupClosure(closure, self, operation);
    const backup = verifyStoppedBackupManifestAtPath(self, backupManifestPath).manifest;
    const source = stoppedUpgradeInspection.inspectStoppedUpgrade({ admission: self, path: join(recordOf(self).stateRoot, "state.db"), processLockRoot, clock });
    if (backup.schemaVersion !== source.schemaVersion || backup.authorityGeneration !== source.authorityGeneration
      || backup.authorityContentFingerprint !== source.authorityContentFingerprint) throw new Error("protected-settings-upgrade-backup-mismatch");
    return { sourceFingerprint: source.authorityContentFingerprint, backupSha256: backup.sha256 };
  };
  assertCurrent();
  recordOf(self).protectedSettingsUpgrade = { kind: "backed", assertCurrent };
}

function assertStoppedProtectedSettingsWrite(self: RuntimeAdmission): Qualified {
  assertStoppedProtectedSettingsUpgrade(self);
  const r = recordOf(self), qualified = r.protectedSettingsUpgrade;
  if (qualified?.kind !== "backed") throw new Error("protected-settings-upgrade-verified-backup-required");
  try { return qualified.assertCurrent(); }
  catch (error) { r.protectedSettingsUpgrade = { kind: "revoked" }; throw error; }
}

function evidenceSchemaMac(self: RuntimeAdmission, statement: Omit<z.infer<typeof AuthorityEvidenceSchemaUpgradeRecordSchema>, "evidenceSchemaMac">): Buffer {
  self.assertReadable();
  if (statement.fromSchemaVersion !== statement.toSchemaVersion) throw new Error("evidence-schema-upgrade-version-mismatch");
  if (statement.evidenceSchemas.installationId !== self.profileBinding.installationId
    || statement.evidenceSchemas.profileId !== self.profileBinding.profileId) throw new Error("evidence-schema-conversion-foreign");
  let root = recordOf(self).profileParent;
  if (root === undefined) throw new Error("evidence-schema-conversion-installation-required");
  for (let parent = recordOf(root).profileParent; parent !== undefined; parent = recordOf(root).profileParent) root = parent;
  if (recordOf(root).scope !== "installation") throw new Error("evidence-schema-conversion-machine-required");
  const pepper = readPrivateFile(join(recordOf(root).stateRoot, "machine", "authority-seal-key"), { label: "lock", maxBytes: 32 });
  if (pepper === undefined || pepper.bytes.length !== 32) throw new Error("evidence-schema-conversion-key-required");
  return createHmac("sha256", pepper.bytes).update(`relay:evidence-schema-conversion-seal:v1\0${canonicalJsonStringify(statement)}`).digest();
}

function sealStoppedEvidenceSchemaConversion(self: RuntimeAdmission, input: unknown): string {
  const qualified = assertStoppedProtectedSettingsWrite(self);
  const statement = AuthorityEvidenceSchemaUpgradeRecordSchema.omit({ evidenceSchemaMac: true }).parse(input);
  if (statement.upgradeId !== qualified.sourceFingerprint || statement.backup.sha256 !== qualified.backupSha256)
    throw new Error("evidence-schema-conversion-backup-changed");
  return evidenceSchemaMac(self, statement).toString("hex");
}

function assertEvidenceSchemaConversion(self: RuntimeAdmission, input: unknown): void {
  const record = AuthorityEvidenceSchemaUpgradeRecordSchema.parse(input), { evidenceSchemaMac: mac, ...statement } = record;
  if (!timingSafeEqual(Buffer.from(mac, "hex"), evidenceSchemaMac(self, statement))) throw new Error("evidence-schema-conversion-seal-invalid");
}

export function settingsUpgradeMembers(self: RuntimeAdmission) {
  return {
    assertStoppedProtectedSettingsUpgrade: () => { assertStoppedProtectedSettingsUpgrade(self); },
    qualifyStoppedProtectedSettingsUpgrade: (input: QualifyInput) => qualifyStoppedProtectedSettingsUpgrade(self, input),
    assertStoppedProtectedSettingsWrite: () => assertStoppedProtectedSettingsWrite(self),
    sealStoppedEvidenceSchemaConversion: (input: unknown) => sealStoppedEvidenceSchemaConversion(self, input),
    assertEvidenceSchemaConversion: (input: unknown) => { assertEvidenceSchemaConversion(self, input); },
  };
}
