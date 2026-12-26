import { randomUUID } from "node:crypto";
import { runQueuedSpanEvent } from "../../../../src/backend/runs/commands/run-queued-span.js";
import { createTimelineEmitter } from "../../../../src/backend/storage/events/timeline-emitter.js";
import { importIsolatedProfileData } from "../../../../src/backend/storage/maintenance/isolated-library-import.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { ConfigSnapshotIdSchema, LOCAL_OPERATOR_ACTOR_ID } from "../../../../src/rules/identity/ids.js";
import type { Clock } from "../../../../src/rules/time/clock.js";
import { CONFIG_SNAPSHOT } from "../../fixtures/phase1c-contract-fixtures.js";
import { runRecordOf } from "../backend/dashboard-harness.js";
import { createBackupFixtures } from "./backup-fixtures.js";

export function createImportedHistoryFixture(cleanups: (() => void | Promise<void>)[], clock: Clock) {
  const { openCurrentWorld, takeBackup } = createBackupFixtures(cleanups, clock);
  return async function importedCopy(archivedAt = clock.now().toISOString()) {
    const source = await openCurrentWorld(), copy = await openCurrentWorld();
    const configSnapshotId = ConfigSnapshotIdSchema.parse(randomUUID());
    source.database.authority.runtimeConfig.initialize({ ...CONFIG_SNAPSHOT, configSnapshotId });
    copy.database.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
    const archived = runRecordOf({ seed: 884, enqueuedAt: archivedAt });
    archived.envelope.configSnapshotId = configSnapshotId;
    source.database.authority.runs.enqueue(archived);
    createTimelineEmitter({ repository: source.database.authority.timelineEvents, clock })
      .emit(runQueuedSpanEvent({ run: archived, actorId: LOCAL_OPERATOR_ACTOR_ID, title: "Archived fixture" }));
    const backup = await takeBackup(source);
    await importIsolatedProfileData(copy.admission, copy.database, { source: { manifestPath: backup.manifestPath,
      binding: source.admission.profileBinding }, destination: copy.admission.profileBinding }, clock);
    const peer = AuthorityDatabase.open(copy.admission, { path: copy.authorityPath, busyTimeoutMs: 250, migrationOwner: "history-peer" },
      { clock, credentials: copy.credentials });
    cleanups.push(() => { peer.close(); });
    let seed = 885;
    const commit = () => { peer.authority.runs.enqueue(runRecordOf({ seed: seed++, enqueuedAt: clock.now().toISOString() })); };
    return { copy, history: copy.database.history.dashboardHistory(), archivedId: archived.envelope.runId, archivedItemId: archived.envelope.itemId, commit,
      insertSnapshot: (id: string) => peer.authority.configSnapshots.insert({ ...CONFIG_SNAPSHOT, configSnapshotId: id }), archivedSnapshotId: configSnapshotId };
  }
}
