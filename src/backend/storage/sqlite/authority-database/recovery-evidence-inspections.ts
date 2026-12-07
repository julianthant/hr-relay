import { requireRuntimeAdmission } from "../../admission/admission-identity.js";
import type { RuntimeAdmission } from "../../admission/admission.js";
import { readPreservedRecoveryEvidence, readTimelineAuthoritySnapshot, type TimelineAuthorityVisit } from "../authority-doctor-reads.js";
import { withDirectReaderAdmission } from "../authority-stopped-reads.js";
import { withAuthorityDatabaseReadOnly } from "../readonly-authority-snapshot.js";

type TimelineInspection = Readonly<{
  admission: RuntimeAdmission;
  path: string;
  visit: TimelineAuthorityVisit;
  busyTimeoutMs: number;
  includeRecoveryEvidence: boolean;
}>;

export function inspectTimelineReadOnly({ admission, path, visit, busyTimeoutMs, includeRecoveryEvidence }: TimelineInspection) {
  requireRuntimeAdmission(admission).checks.assertReadOnlyAuthorityDatabase(path);
  return withDirectReaderAdmission(admission, () =>
    readTimelineAuthoritySnapshot(path, visit, { busyTimeoutMs, includeRecoveryEvidence }));
}

export function inspectPreservedRecoveryEvidenceReadOnly(admission: RuntimeAdmission, path: string, busyTimeoutMs: number) {
  return withAuthorityDatabaseReadOnly(admission, path, readPreservedRecoveryEvidence, busyTimeoutMs);
}
