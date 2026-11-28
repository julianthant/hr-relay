import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { createTrustNotifications } from "../../../../../src/backend/app/composition/dashboard/notifications.js";
import { GATE_PARK_WATCH_MS } from "../../../../../src/backend/app/composition/dashboard/timeline.js";
import * as authorityInspection from "../../../../../src/backend/storage/sqlite/authority-inspection-off-thread.js";
import { inspectOpenDatabase } from "../../../../../src/backend/storage/sqlite/backup-inspection.js";
import * as backupInspectionWorker from "../../../../../src/backend/storage/sqlite/backup-inspection-worker.js";
import { withReadonlyAuthoritySnapshot } from "../../../../../src/backend/storage/sqlite/readonly-authority-snapshot.js";
import { createDebugEventWriter } from "../../../../../src/backend/logs/debug-events.js";
import { startLogWriter } from "../../../../../src/backend/storage/events/log-writer.js";
import { RunRecordSchema } from "../../../../../src/models/run/record.js";
import { QUEUED_RUN, sequentialIdFactory } from "../../../../support/fixtures/phase1f-run-fixtures.js";
import { createNotificationCompositionTestWorld } from "../../../../support/helpers/backend/notification-composition-world.js";
import { AuthorityBackupService, syntheticStateRoot } from "../../../../support/helpers/synthetic-storage-admission.js";

const { fixture, seedRun } = createNotificationCompositionTestWorld();
const IDLE_MS = 10 * 60_000;
/** The first pass reads the store once for integrity, each backup once, and the runs once each for notification sources and live-run leases; idle passes after it read nothing. */
const idle = (backups: number) => ({ wholeStore: 1 + backups, liveRunLists: 2 });

/** Store reads the gate watch makes over an idle period on a store holding a queued run and `backups` verified backups, optionally logging an event-loop stall each minute. */
async function idleReads(backups: number, churn?: "debug" | "mixed"): Promise<ReturnType<typeof idle>> {
  const f = await fixture();
  try {
    using peer = churn === "mixed" ? new DatabaseSync(f.path) : undefined;
    seedRun(f, RunRecordSchema.parse(QUEUED_RUN));
    const directory = join(f.root, "backups", "authority"); mkdirSync(directory, { recursive: true });
    const service = new AuthorityBackupService(f.db, { directory }, f.clock);
    for (let index = 0; index < backups; index++) {
      f.db.withAuthorityTransaction(repos => repos.notificationHealth.put({ concern: "disk-space", active: false, occurrence: index,
        observedAt: f.clock.now().toISOString(), createdAt: f.clock.now().toISOString(), samples: [] }));
      await service.request({ trigger: "schema-migration", requiredGeneration: f.db.getMeta().authorityGeneration });
      f.clock.advanceWall(1_000);
    }
    // Counted through the synchronous inspection: the worker thread start is not what this measures.
    const stores = vi.spyOn(authorityInspection, "inspectAuthorityOffThread").mockImplementation(async (_admission, path) =>
      withReadonlyAuthoritySnapshot(path, database => inspectOpenDatabase(database)));
    const backupCopies = vi.spyOn(backupInspectionWorker, "inspectAuthorityBackupOffThread");
    const liveRunLists = vi.spyOn(f.reader, "list");
    const faults: Error[] = [];
    const writer = churn === undefined ? undefined : startLogWriter({ statePath: f.path, root: f.root, onFault: error => faults.push(error) });
    try {
      await writer?.ready;
      const { observer } = createTrustNotifications({ admission: syntheticStateRoot(f.root), database: f.db, clock: f.clock,
        ids: sequentialIdFactory("idle"), reader: f.reader, stateRoot: f.root, sampleLogWriterState: writer?.sampleStateVersion });
      const debugEvents = writer === undefined ? undefined : createDebugEventWriter({ enqueue: writer.appendDebug, clock: f.clock, build: "test", development: false });
      for (let elapsed = 0; elapsed <= IDLE_MS; elapsed += GATE_PARK_WATCH_MS) {
        if (debugEvents !== undefined && elapsed % 60_000 === 0) {
          const before = f.db.changeKey();
          const receipt = debugEvents.emit({ category: "boot", phase: "settled", area: "event-loop", reason: "event-loop-stall", correlationId: `00000000-0000-4000-8000-${String(elapsed).padStart(12, "0")}`, durationMs: 250 });
          await Promise.all([receipt, writer?.flush()]);
          expect(f.db.changeKey().dataVersion).not.toBe(before.dataVersion);
          if (elapsed === IDLE_MS / 2 && peer !== undefined) {
            const captured = f.db.capturedChangeKey();
            const beforePeer = f.db.changeKey();
            peer.prepare("UPDATE database_states SET updated_at=? WHERE id=1").run(f.clock.now().toISOString());
            expect(f.db.capturedChangeKey()).toEqual(captured);
            const afterPeer = f.db.changeKey();
            expect(afterPeer.authorityGeneration).toBe(beforePeer.authorityGeneration);
            expect(afterPeer.dataVersion).not.toBe(beforePeer.dataVersion);
          }
        }
        await observer.observe();
        expect(observer.status().state).toBe("ready");
        if (elapsed === IDLE_MS / 2 && peer !== undefined) expect(stores).toHaveBeenCalledTimes(2);
        f.clock.advanceWall(GATE_PARK_WATCH_MS);
      }
      await observer.stop();
      expect(observer.status().state).toBe("stopped");
      expect(faults).toEqual([]);
      return { wholeStore: stores.mock.calls.length + backupCopies.mock.calls.length, liveRunLists: liveRunLists.mock.calls.length };
    } finally {
      stores.mockRestore(); backupCopies.mockRestore(); liveRunLists.mockRestore();
      await writer?.close();
    }
  } finally { await f.close(); }
}

describe("dashboard idle load", () => {
  it("reads the store and each backup once over an idle period, not once a minute", async () => {
    const small = await idleReads(1);
    const large = await idleReads(4);
    expect({ small, large }).toEqual({ small: idle(1), large: idle(4) });
  });

  it("does not re-read the store because of its own event-loop stall lines", async () => {
    expect(await idleReads(1, "debug")).toEqual(idle(1));
  });

  it("inspects an unrelated peer commit in the same interval as a queued debug batch", async () => {
    expect(await idleReads(1, "mixed")).toEqual({ wholeStore: 3, liveRunLists: 3 });
  });
});
