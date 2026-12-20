import { mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { GATE_PARK_WATCH_MS } from "../../../../../src/backend/app/composition/dashboard/timeline.js";
import * as backupInspectionWorker from "../../../../../src/backend/storage/sqlite/backup-inspection-worker.js";
import { createDebugEventWriter } from "../../../../../src/backend/logs/debug-events.js";
import { startLogWriter } from "../../../../../src/backend/storage/events/log-writer.js";
import { RunRecordSchema } from "../../../../../src/models/run/record.js";
import { QUEUED_RUN, sequentialIdFactory } from "../../../../support/fixtures/phase1f-run-fixtures.js";
import { createBoundProfileFixture } from "../../../../support/helpers/admission-fixture.js";
import { createNotificationCompositionTestWorld, createTestTrustNotifications as createTrustNotifications } from "../../../../support/helpers/backend/notification-composition-world.js";
import { AuthorityBackupService, syntheticStateRoot } from "../../../../support/helpers/synthetic-storage-admission.js";

const { fixture, seedRun } = createNotificationCompositionTestWorld(() => createBoundProfileFixture({ sharedMachine: true }));
const IDLE_MS = 10 * 60_000;
const idle = { backupInspections: 0, liveRunLists: 1 };

async function idleReads(backups: number, churn?: "debug" | "mixed"): Promise<typeof idle> {
  const f = await fixture();
  try {
    using peer = churn === "mixed" ? new DatabaseSync(f.path) : undefined;
    seedRun(f, RunRecordSchema.parse(QUEUED_RUN));
    const directory = join(f.root, "backups", "authority"); mkdirSync(directory, { recursive: true });
    const service = new AuthorityBackupService(f.db.backup, { directory }, f.clock);
    for (let index = 0; index < backups; index++) {
      f.db.withAuthorityTransaction(repos => repos.notificationHealth.put({ concern: "disk-space", active: false, occurrence: index,
        observedAt: f.clock.now().toISOString(), createdAt: f.clock.now().toISOString(), samples: [] }));
      await service.request({ trigger: "schema-migration", requiredGeneration: f.db.getMeta().authorityGeneration });
      f.clock.advanceWall(1_000);
    }
    expect(readdirSync(directory).filter(file => file.endsWith(".manifest.json"))).toHaveLength(backups);
    const backupInspections = vi.spyOn(backupInspectionWorker, "inspectAuthorityBackupOffThread");
    const liveRunLists = vi.spyOn(f.reader, "list");
    const faults: Error[] = [];
    const writer = churn === undefined ? undefined : startLogWriter({ statePath: f.path, root: f.root, onFault: error => faults.push(error) });
    try {
      await writer?.ready;
      const { observer } = createTrustNotifications({ admission: syntheticStateRoot(f.root), database: f.db, clock: f.clock,
        ids: sequentialIdFactory("idle"), reader: f.reader, stateRoot: f.root, sampleLogWriterState: writer?.sampleStateVersion });
      const debugEvents = writer === undefined ? undefined : createDebugEventWriter({ enqueue: writer.appendDebug, clock: f.clock, build: "test", development: false });
      const observeIdlePeriod = async () => {
        for (let elapsed = 0; elapsed <= IDLE_MS; elapsed += GATE_PARK_WATCH_MS) {
          if (debugEvents !== undefined && elapsed % 60_000 === 0) {
            const before = f.db.changeKey();
            const receipt = debugEvents.emit({ category: "boot", phase: "settled", area: "event-loop", reason: "event-loop-stall", correlationId: `00000000-0000-4000-8000-${String(elapsed).padStart(12, "0")}`, durationMs: 250 });
            await Promise.all([receipt, writer?.flush()]);
            expect(f.db.changeKey().dataVersion).toBe(before.dataVersion);
            if (elapsed === IDLE_MS / 2 && peer !== undefined) {
              const captured = f.db.changes.capturedChangeKey();
              const beforePeer = f.db.changeKey();
              peer.prepare("UPDATE database_states SET updated_at=? WHERE id=1").run(f.clock.now().toISOString());
              expect(f.db.changes.capturedChangeKey()).toEqual(captured);
              const afterPeer = f.db.changeKey();
              expect(afterPeer.authorityGeneration).toBe(beforePeer.authorityGeneration);
              expect(afterPeer.dataVersion).not.toBe(beforePeer.dataVersion);
            }
          }
          await observer.observe();
          expect(observer.status().state).toBe("ready");
          if (elapsed === IDLE_MS / 2 && peer !== undefined) expect(liveRunLists).toHaveBeenCalledTimes(2);
          f.clock.advanceWall(GATE_PARK_WATCH_MS);
        }
      };
      await observeIdlePeriod();
      await observer.stop();
      expect(observer.status().state).toBe("stopped");
      expect(faults).toEqual([]);
      return { backupInspections: backupInspections.mock.calls.length, liveRunLists: liveRunLists.mock.calls.length };
    } finally {
      backupInspections.mockRestore(); liveRunLists.mockRestore();
      await writer?.close();
    }
  } finally { await f.close(); }
}

describe("dashboard idle load", () => {
  it.each([1, 4])("samples heartbeats with %i sealed backup(s) and zero inspection workers over an idle period", async backups => {
    expect(await idleReads(backups)).toEqual(idle);
  });

  it("reuses the heartbeat sample across its own event-loop stall lines", async () => {
    expect(await idleReads(1, "debug")).toEqual(idle);
  });

  it("refreshes heartbeats after an unrelated peer commit in the same interval as a queued debug batch", async () => {
    expect(await idleReads(1, "mixed")).toEqual({ ...idle, liveRunLists: 2 });
  });
});
