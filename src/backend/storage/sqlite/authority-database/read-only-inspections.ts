import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { AUTHORITY_TABLE_REGISTRY } from "../../../../models/config/authority.js";
import { TimelinePageRequestSchema } from "../../../../models/events/timeline.js";
import { FailureRecordSchema, failureCauseNames } from "../../../../models/trust/failure.js";
import { requireRuntimeAdmission } from "../../admission/admission-identity.js";
import type { RuntimeAdmission } from "../../admission/admission.js";
import { withOperationProof } from "../../configuration/credential-safe-file.js";
import { readDashboardLogPage } from "../../events/timeline-reader.js";
import { inspectionTableNames, parseDiagnosticPageCount, readIntPragma } from "../authority-connection.js";
import { assertTimelineOwner, readTimelineRun } from "../authority-run-evidence.js";
import { inspectAuthorityReadIdentityReadOnly, inspectExistingDatabaseReadOnly, inspectSpanRunAuthorityReadOnly, withDirectReaderAdmission,
  type AuthorityReadIdentitySnapshot } from "../authority-stopped-reads.js";
import { AUTHORITY_APPLICATION_ID, isCurrentAuthoritySchemaVersion } from "../migrations.js";
import { nativeOrdinaryRecordFromRow } from "../native-record-row.js";
import { openDashboardLogReader } from "../profile-local-databases.js";
import { withAuthorityDatabaseReadOnly } from "../readonly-authority-snapshot.js";
import type { AuthorityCopyInspection, SpanAuthorityReadSnapshot, SpanAuthorityRunRoot } from "../recovery-contracts.js";

export function inspectExistingReadOnly(admission: RuntimeAdmission, path: string, busyTimeoutMs: number, workbookPayloads: boolean): AuthorityCopyInspection {
  return withOperationProof(() => {
    requireRuntimeAdmission(admission).checks.assertReadOnlyAuthorityDatabase(path);
    return withDirectReaderAdmission(admission, () => inspectExistingDatabaseReadOnly(path, busyTimeoutMs, workbookPayloads));
  });
}

export function inspectAuthorityIdentityReadOnly(admission: RuntimeAdmission, path: string, busyTimeoutMs: number): AuthorityReadIdentitySnapshot {
  requireRuntimeAdmission(admission).checks.assertReadOnlyAuthorityDatabase(path);
  return withDirectReaderAdmission(admission, () => inspectAuthorityReadIdentityReadOnly(path, busyTimeoutMs));
}

export function inspectSpanRunsReadOnly(admission: RuntimeAdmission, path: string, roots: readonly SpanAuthorityRunRoot[],
  busyTimeoutMs: number): SpanAuthorityReadSnapshot {
  requireRuntimeAdmission(admission).checks.assertReadOnlyAuthorityDatabase(path);
  return withDirectReaderAdmission(admission, () => inspectSpanRunAuthorityReadOnly(path, roots, busyTimeoutMs));
}

function assertTimelineRunAuthority(database: DatabaseSync, runId: string): void {
  const check = database.prepare("PRAGMA quick_check").all();
  if (check.length !== 1 || z.object({ quick_check: z.string() }).parse(check[0]).quick_check !== "ok") throw new Error("timeline-diagnostic-authority-corrupt");
  const names = inspectionTableNames(database);
  const expected = AUTHORITY_TABLE_REGISTRY.map(({ name }) => name).sort();
  if (names.length !== expected.length || names.some((name, index) => name !== expected[index])) throw new Error("timeline-diagnostic-authority-registry-mismatch");
  if (readTimelineRun(database, runId) === undefined) throw new Error("timeline-event-owner-missing");
}

export function inspectTimelinePageReadOnly(admission: RuntimeAdmission, path: string, input: unknown, pageCount: number) {
  const request = TimelinePageRequestSchema.parse(input);
  const pages = parseDiagnosticPageCount(pageCount, request.limit);
  const owner = requireRuntimeAdmission(admission);
  owner.assertProfileRuntime();
  owner.checks.assertReadOnlyAuthorityDatabase(path);
  const runId = request.runId;
  const readPage = () => {
    const reader = openDashboardLogReader(owner.stateRoot, owner.profileBinding, 250);
    try { return readDashboardLogPage(reader, request, pages); }
    finally { reader.close(); }
  };
  const unfilteredPage = runId === undefined ? readPage() : undefined;
  if (unfilteredPage !== undefined && !unfilteredPage.records.some(record => record.scope.kind === "run")) {
    return { ...unfilteredPage, failureCauses: [] };
  }

  return withAuthorityDatabaseReadOnly(owner, path, database => {
    if (readIntPragma(database, "application_id") !== AUTHORITY_APPLICATION_ID
      || !isCurrentAuthoritySchemaVersion(readIntPragma(database, "user_version"))) throw new Error("timeline-diagnostic-authority-unsupported");
    if (runId !== undefined) assertTimelineRunAuthority(database, runId);
    const page = unfilteredPage ?? readPage();
    for (const record of page.records) assertTimelineOwner(database, record);
    const failureCauses = runId === undefined ? [] : database.prepare("SELECT * FROM run_failures WHERE run_id = ? ORDER BY created_at, id").all(runId)
      .map(raw => { const failure = FailureRecordSchema.parse(nativeOrdinaryRecordFromRow("run_failures", raw)); return { failureId: failure.failureId, ...failureCauseNames(failure) }; });
    return { ...page, failureCauses };
  });
}
