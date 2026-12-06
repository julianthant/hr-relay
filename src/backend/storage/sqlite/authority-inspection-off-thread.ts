import { resolve } from "node:path";
import { requireRuntimeAdmission } from "../admission/admission-identity.js";
import type { RuntimeAdmission } from "../admission/admission.js";
import { inspectBackupFileOffThread } from "./backup-inspection-worker.js";
import type { BackupCopyInspection } from "./backup-inspection.js";
import { AuthoritySourceChangedError } from "./readonly-authority-snapshot.js";

export async function inspectAuthorityOffThread(admission: RuntimeAdmission, pathInput: string,
  options: Readonly<{ signal?: AbortSignal }> = {}): Promise<BackupCopyInspection> {
  const path = resolve(pathInput);
  requireRuntimeAdmission(admission).checks.assertReadOnlyAuthorityDatabase(path);
  try { return await inspectBackupFileOffThread(path, undefined, options); }
  catch (error) {
    if (error instanceof Error && error.message === new AuthoritySourceChangedError().message) throw new AuthoritySourceChangedError();
    throw error;
  }
}
