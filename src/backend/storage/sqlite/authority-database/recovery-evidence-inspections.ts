import type { DatabaseSync } from "node:sqlite";
import type { TimelineEventRecord } from "../../../../models/events/timeline.js";
import { requireRuntimeAdmission } from "../../admission/admission-identity.js";
import type { RuntimeAdmission } from "../../admission/admission.js";
import { readPreservedRecoveryEvidence, readTimelineAuthoritySnapshot } from "../authority-doctor-reads.js";
import type { EarlierRunEvents } from "../authority-repositories.js";
import { withDirectReaderAdmission } from "../authority-stopped-reads.js";
import { withAuthorityDatabaseReadOnly } from "../readonly-authority-snapshot.js";

type TimelineInspection = Readonly<{
  admission: RuntimeAdmission;
  path: string;
  visit: (record: TimelineEventRecord, earlier: EarlierRunEvents) => void;
  busyTimeoutMs: number;
  includeRecoveryEvidence: boolean;
  prepare?: (database: DatabaseSync) => void;
}>;

export function inspectTimelineReadOnly({ admission, path, visit, busyTimeoutMs, includeRecoveryEvidence, prepare }: TimelineInspection) {
  requireRuntimeAdmission(admission).checks.assertReadOnlyAuthorityDatabase(path);
  return withDirectReaderAdmission(admission, () =>
    readTimelineAuthoritySnapshot(path, visit, { busyTimeoutMs, includeRecoveryEvidence, prepare }));
}

export function inspectPreservedRecoveryEvidenceReadOnly(admission: RuntimeAdmission, path: string, busyTimeoutMs: number) {
  return withAuthorityDatabaseReadOnly(admission, path, readPreservedRecoveryEvidence, busyTimeoutMs);
}
