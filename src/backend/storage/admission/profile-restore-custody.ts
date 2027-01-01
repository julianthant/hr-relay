import type { RuntimeAdmission } from "./admission.js";
import { recordOf } from "./admission/admission-record.js";

export function hasAutomaticRestoreCustody(admission: RuntimeAdmission): boolean {
  const record = recordOf(admission);
  return admission.restore.hasCapturedAuthorityRestore() || record.predecessorRestore !== undefined;
}

export function recordPredecessorBrowserClosure(admission: RuntimeAdmission, digest: () => string): void {
  recordOf(admission).predecessorRestore?.recordBrowserClosure(digest());
}

export function assertPredecessorBackupSource(admission: RuntimeAdmission,
  binding: Readonly<{ installationId: string; profileId: string }>, path: string): void {
  const record = recordOf(admission);
  if (record.predecessorBackup !== true || record.scope !== "stopped-control-inventory" || record.mode !== "exclusive"
    || admission.profileBinding.installationId !== binding.installationId || admission.profileBinding.profileId !== binding.profileId) {
    throw new Error("runtime-control: profile-login-upgrade-backup-source-mismatch");
  }
  admission.checks.assertReadOnlyAuthorityDatabase(path);
}
