import type { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import type { NotificationSourceRead } from "../../../../src/backend/runs/notifications/observation.js";
import { NOTIFICATION_SOURCE_TABLES } from "../../../../src/backend/app/composition/dashboard/notifications.js";
import { projectCandidates } from "../../../../src/backend/runs/projections/read-model/notification-view.js";

export function collectNotificationSources(database: AuthorityDatabase): NotificationSourceRead {
  const { runs, failures, evidenceReceipts, notificationPublications } = database.authority;
  const candidates = [];
  const limit = 1000;
  for (let offset = 0;; offset += limit) {
    const rows = runs.listNotificationSourcePage({ offset, limit });
    const ids = rows.map(run => run.envelope.runId);
    const byRun = failures.listByRuns(ids);
    const receipts = evidenceReceipts.findByRuns(ids);
    for (const run of rows) {
      const id = run.envelope.runId;
      candidates.push({ run, failures: byRun.get(id) ?? [], receipt: receipts.get(id) });
    }
    if (rows.length < limit) return projectCandidates(candidates, notificationPublications.list(), false);
  }
}

const lastRead = new WeakMap<AuthorityDatabase, ReturnType<AuthorityDatabase["changes"]["capturedChangeKey"]> & {
  diagnostics: NotificationSourceRead["diagnostics"];
}>();

export function readNotificationSources(database: AuthorityDatabase): NotificationSourceRead {
  const prior = lastRead.get(database);
  const { position, read } = database.withAuthorityReadSnapshot(() => {
    const position = database.changes.capturedChangeKey();
    if (prior?.schemaCookie === position.schemaCookie && database.changes.readChangeInterval(prior.changeLogSeq, NOTIFICATION_SOURCE_TABLES).clear) {
      return { position, read: { observations: [], diagnostics: prior.diagnostics } };
    }
    return { position, read: collectNotificationSources(database) };
  });
  lastRead.set(database, { ...position, diagnostics: read.diagnostics });
  return read;
}
