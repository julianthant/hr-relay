import { createBoundProfileFixture } from "../../../../support/helpers/admission-fixture.js";
import { RuntimeLifetimeLock } from "../../../../../src/backend/storage/admission/lifetime-lock.js";
import { randomUUID } from "node:crypto";
import { appendFileSync, linkSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { join } from "node:path";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { RunRecordSchema } from "../../../../../src/models/run/record.js";
import { QUEUED_RUN, sequentialIdFactory } from "../../../../support/fixtures/phase1f-run-fixtures.js";
import { describe, expect, it, vi } from "vitest";
import { createNotificationHealthObserver, readNotificationHealth, type NotificationHealthReading } from "../../../../../src/backend/app/composition/dashboard/notification-health.js";
import { nativeOrdinaryRecordFromRow } from "../../../../../src/backend/storage/sqlite/native-record-row.js";
import * as backupInspectionWorker from "../../../../../src/backend/storage/sqlite/backup-inspection-worker.js";
import { AuthorityBackupService, syntheticStateRoot } from "../../../../support/helpers/synthetic-storage-admission.js";
import { runRecordOf } from "../../../../support/helpers/backend/dashboard-harness.js";
import { createNotificationCompositionTestWorld, createTestTrustNotifications as createTrustNotifications } from "../../../../support/helpers/backend/notification-composition-world.js";
import { releaseSeededWriteOwners } from "../../../../support/helpers/timeline-write-fixture.js";

const { fixture, seedRun } = createNotificationCompositionTestWorld(() => createBoundProfileFixture({ sharedMachine: true }));

function storedHealthConcerns(path: string): string[] {
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    return database.prepare("SELECT id FROM notification_states ORDER BY id").all().map(row => {
      if (row === null || typeof row !== "object" || !("id" in row) || typeof row.id !== "string") throw new Error("notification-health-id-missing");
      return row.id;
    });
  } finally { database.close(); }
}

function seedQueuedRuns(f: Awaited<ReturnType<typeof fixture>>, count: number): void {
  for (let seed = 1; seed <= count; seed++) seedRun(f, runRecordOf({ seed }));
}

describe("canonical notification producers", () => {
  it("publishes retained health concerns without inspecting the active authority", async () => {
    const f = await fixture();
    const inspect = vi.spyOn(backupInspectionWorker, "inspectBackupFileOffThread")
      .mockRejectedValue(new Error("backup-inspection-scratch-failed"));
    try {
      const directory = join(f.root, "backups", "authority");
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, "corrupt.manifest.json"), "not a manifest");
      const { observer, inbox } = createTrustNotifications({ admission: syntheticStateRoot(f.root), database: f.db, clock: f.clock, ids: sequentialIdFactory("b"), reader: f.reader, stateRoot: f.root });
      await observer.observe();
      expect(inspect).not.toHaveBeenCalled();
      expect(observer.status()).toEqual({ state: "ready", pending: 0 });
      expect(f.db.authority.notificationHealth.get("backup")?.active).toBe(true);
      expect(f.db.authority.notificationHealth.get("wal-growth")?.samples).toHaveLength(1);
      expect(storedHealthConcerns(f.path)).toEqual(["backup", "disk-space", "lease-stalled", "wal-growth"]);
      expect(inbox.list("local-operator").filter(row => row.title.includes("backup"))).toHaveLength(1);
      expect(inbox.list("local-operator").filter(row => row.title.includes("integrity-check"))).toEqual([]);
    } finally { inspect.mockRestore(); await f.close(); }
  });

  it.each([
    { failure: "a foreign-key violation", damage: (database: DatabaseSync, at: string) => {
      database.prepare("INSERT INTO command_audits (id, command_id, payload_json, created_at) VALUES (?, ?, ?, ?)")
        .run(randomUUID(), randomUUID(), "{}", at);
    } },
    { failure: "an invalid authority record", damage: (database: DatabaseSync) => {
      database.exec("UPDATE database_states SET updated_at='invalid'");
    } },
    { failure: "an invalid authority generation", damage: (database: DatabaseSync) => {
      database.exec("PRAGMA ignore_check_constraints=ON; UPDATE database_states SET authority_generation=-1");
    } },
    { failure: "missing authority metadata", damage: (database: DatabaseSync) => {
      database.exec("DELETE FROM database_states WHERE id=1");
    } },
    { failure: "an extra run reference", damage: (database: DatabaseSync) => {
      database.prepare("INSERT INTO run_references (run_id, table_name, row_key) VALUES (?, 'command_audits', json_array(?))")
        .run(randomUUID(), randomUUID());
    } },
    { failure: "an invalid authority schema shape", damage: (database: DatabaseSync) => {
      database.exec("DROP INDEX run_references_row_idx");
    } },
    { failure: "a published search generation that disagrees with authority", damage: (database: DatabaseSync) => {
      database.exec("PRAGMA ignore_check_constraints=ON; UPDATE database_states SET search_state='ready', search_generation=authority_generation+1");
    } },
    { failure: "a native run priority that disagrees with its stored envelope",
      beforeCopy: (f: Awaited<ReturnType<typeof fixture>>) => { seedRun(f, RunRecordSchema.parse(QUEUED_RUN)); },
      damage: (database: DatabaseSync) => {
        const update = database.prepare("UPDATE runs SET priority='interactive' WHERE priority='bulk'").run();
        expect(Number(update.changes)).toBe(1);
      } },
    { failure: "a native command digest that disagrees with its stored request", damage: (database: DatabaseSync) => {
      const update = database.prepare("UPDATE commands SET request_digest=? WHERE id=(SELECT min(id) FROM commands WHERE family<>'bulk-parent')")
        .run("0".repeat(64));
      expect(Number(update.changes)).toBe(1);
    } },
    { failure: "a corrupt retained run result",
      beforeCopy: (f: Awaited<ReturnType<typeof fixture>>) => {
        const run = seedRun(f, RunRecordSchema.parse(QUEUED_RUN));
        expect(f.reader.transition({ commandId: randomUUID(), runId: run.envelope.runId, expectedVersion: run.version,
          lifecycle: { state: "terminal", outcome: "cancelled", endedAt: f.clock.now().toISOString() } }).state).toBe("applied");
      },
      damage: (database: DatabaseSync) => {
        const trigger = database.prepare("SELECT sql FROM sqlite_schema WHERE name='run_results_immutable'").get()?.sql;
        if (typeof trigger !== "string") throw new Error("missing retained result trigger in fixture");
        database.exec("DROP TRIGGER run_results_immutable");
        const update = database.prepare("UPDATE run_results SET payload_json=?").run(JSON.stringify({ privateNote: "synthetic malformed result" }));
        expect(Number(update.changes)).toBe(1);
        database.exec(trigger);
        const result = database.prepare("SELECT * FROM run_results").get();
        try {
          nativeOrdinaryRecordFromRow("run_results", result);
          throw new Error("the malformed retained result decoded successfully");
        } catch (error) {
          expect(error).toHaveProperty("message", "run-result-payload-invalid");
          expect(error).not.toHaveProperty("cause");
        }
      } },
    { failure: "an invalid SQLite file", damage: undefined },
  ])("publishes no integrity notice for $failure", async ({ damage, beforeCopy }) => {
    const f = await fixture();
    const root = mkdtempSync(join(tmpdir(), "relay-health-verdict-"));
    const path = join(root, "state.db");
    try {
      if (damage === undefined) {
        writeFileSync(path, Buffer.alloc(4096, 1), { mode: 0o600 });
      } else {
        beforeCopy?.(f);
        const source = new DatabaseSync(f.path, { readOnly: true });
        try { source.prepare("VACUUM INTO ?").run(path); } finally { source.close(); }
        const damaged = new DatabaseSync(path, { enableForeignKeyConstraints: false });
        try { damage(damaged, f.clock.now().toISOString()); } finally { damaged.close(); }
      }

      const { observer, inbox } = createTrustNotifications({ admission: syntheticStateRoot(root), database: f.db, clock: f.clock, ids: sequentialIdFactory("b"), reader: f.reader, stateRoot: root });
      await observer.observe();
      expect(storedHealthConcerns(f.path)).not.toContain("integrity-check");
      expect(inbox.list("local-operator").filter(row => row.title.includes("integrity-check"))).toEqual([]);
      expect(observer.status()).toEqual({ state: "ready", pending: 0 });
    } finally { rmSync(root, { recursive: true, force: true }); await f.close(); }
  });

  it("keeps the inbox empty when only the active authority is damaged", async () => {
    const f = await fixture();
    const damagedRoot = mkdtempSync(join(tmpdir(), "relay-health-damaged-"));
    try {
      writeFileSync(join(damagedRoot, "state.db"), Buffer.alloc(4096, 1), { mode: 0o600 });
      const { observer, inbox } = createTrustNotifications({ admission: syntheticStateRoot(damagedRoot),
        database: f.db, clock: f.clock, ids: sequentialIdFactory("b"), reader: f.reader, stateRoot: damagedRoot });
      await observer.observe();
      expect(observer.status()).toEqual({ state: "ready", pending: 0 });
      expect(inbox.list("local-operator")).toEqual([]);
    } finally { rmSync(damagedRoot, { recursive: true, force: true }); await f.close(); }
  });

  it("checks sealed backup membership with zero inspection workers even when the recorded checksum changes", async () => {
    const f = await fixture();
    try {
      const { directory, manifest, manifestPath } = await withOneBackup(f);
      const files = readdirSync(directory);
      const inspect = vi.spyOn(backupInspectionWorker, "inspectAuthorityBackupOffThread");
      try {
        const read = () => readNotificationHealth({ admission: syntheticStateRoot(f.root), database: f.db, reader: f.reader, stateRoot: f.root, clock: f.clock });
        expect((await read()).failedBackups).toEqual([]);
        expect(inspect).toHaveBeenCalledTimes(0);
        writeFileSync(manifestPath, JSON.stringify({ ...manifest, sha256: "0".repeat(64) }));
        f.clock.advanceWall(60_000);
        expect((await read()).failedBackups).toEqual([]);
        expect(inspect).toHaveBeenCalledTimes(0);
        expect(readdirSync(directory)).toEqual(files);
      } finally { inspect.mockRestore(); }
    } finally { await f.close(); }
  });

  it.each([
    { failure: "missing database", alter: ({ backupPath }) => rmSync(backupPath) },
    { failure: "missing timeline database", alter: ({ backupPath }) => rmSync(`${backupPath}.timeline.db`) },
    { failure: "database size mismatch", alter: ({ backupPath }) => appendFileSync(backupPath, "extra") },
    { failure: "extra hard link", alter: ({ backupPath }) => linkSync(backupPath, `${backupPath}.link`) },
    { failure: "unexpected timeline WAL", alter: ({ backupPath }) => writeFileSync(`${backupPath}.timeline.db-wal`, "unexpected") },
    { failure: "malformed manifest", alter: ({ manifestPath }) => writeFileSync(manifestPath, "not a manifest") },
    { failure: "different source identity", alter: ({ manifestPath, manifest }) =>
      writeFileSync(manifestPath, JSON.stringify({ ...manifest, sourceDatabaseIdentity: "0".repeat(64) })) },
  ] satisfies { failure: string; alter: (backup: Awaited<ReturnType<typeof withOneBackup>>) => void }[])(
    "reports failed retained backup membership for $failure", async ({ alter }) => {
      const f = await fixture();
      try {
        const backup = await withOneBackup(f);
        const read = () => readNotificationHealth({ admission: syntheticStateRoot(f.root), database: f.db, reader: f.reader, stateRoot: f.root, clock: f.clock });
        expect((await read()).failedBackups).toEqual([]);
        alter(backup);
        expect((await read()).failedBackups).toEqual([backup.manifestName]);
      } finally { await f.close(); }
    });

  it("records one notice occurrence for each failing backup across health passes", async () => {
    const f = await fixture();
    try {
      const directory = join(f.root, "backups", "authority");
      mkdirSync(directory, { recursive: true });
      const first = join(directory, "first.manifest.json");
      const second = join(directory, "second.manifest.json");
      const ids = sequentialIdFactory("b");
      const startObserver = () => createTrustNotifications({ admission: syntheticStateRoot(f.root), database: f.db,
        clock: f.clock, ids, reader: f.reader, stateRoot: f.root });
      let { observer, inbox } = startObserver();
      const backupActiveAtPublication: (boolean | undefined)[] = [];
      inbox.onPublication(({ event }) => {
        if (event.kind === "storage-degraded" && event.concern === "backup") {
          backupActiveAtPublication.push(f.db.authority.notificationHealth.get("backup")?.active);
        }
      });
      const observe = async () => {
        f.clock.advanceWall(60_000);
        await observer.observe();
        return inbox.list("local-operator").find(row => row.title.includes("backup"))?.count;
      };
      writeFileSync(first, "not a manifest");
      expect(await observe()).toBe(1);
      expect(backupActiveAtPublication).toEqual([undefined]);
      expect(await observe()).toBe(1);
      rmSync(first);
      expect(await observe()).toBe(1);
      expect(f.db.authority.notificationHealth.get("backup")?.active).toBe(false);
      writeFileSync(first, "not a manifest");
      ({ observer, inbox } = startObserver());
      expect(await observe()).toBe(1);
      writeFileSync(second, "another invalid manifest");
      expect(await observe()).toBe(2);
      expect(await observe()).toBe(2);
    } finally { await f.close(); }
  });

  it("samples heartbeats once for the same change key and again after a write", async () => {
    const f = await fixture();
    const lists = vi.spyOn(f.reader, "list");
    try {
      const read = () => readNotificationHealth({ admission: syntheticStateRoot(f.root), database: f.db, reader: f.reader, stateRoot: f.root, clock: f.clock });
      await read();
      await read();
      expect(lists).toHaveBeenCalledTimes(1);
      f.db.withAuthorityTransaction(repos => repos.notificationHealth.put({ concern: "disk-space", active: false, occurrence: 0, observedAt: f.clock.now().toISOString(), createdAt: f.clock.now().toISOString(), samples: [] }));
      await read();
      expect(lists).toHaveBeenCalledTimes(2);
    } finally { lists.mockRestore(); await f.close(); }
  });

  it("samples heartbeats once across idle observations and again after an external commit or a store write", async () => {
    const f = await fixture();
    const lists = vi.spyOn(f.reader, "list");
    const other = new DatabaseSync(f.path);
    try {
      const observe = createNotificationHealthObserver({ database: f.db, clock: f.clock, inbox: f.inbox, read: () => readNotificationHealth({ admission: syntheticStateRoot(f.root), database: f.db, reader: f.reader, stateRoot: f.root, clock: f.clock }) });
      await observe();
      f.clock.advanceWall(60_000);
      await observe();
      expect(lists).toHaveBeenCalledTimes(1);
      other.exec("CREATE TABLE external_probe(x); DROP TABLE external_probe");
      f.clock.advanceWall(60_000);
      await observe();
      expect(lists).toHaveBeenCalledTimes(2);
      f.db.withAuthorityTransaction(repos => repos.notificationHealth.put({ concern: "disk-space", active: false, occurrence: 0, observedAt: f.clock.now().toISOString(), createdAt: f.clock.now().toISOString(), samples: [] }));
      f.clock.advanceWall(60_000);
      await observe();
      expect(lists).toHaveBeenCalledTimes(3);
    } finally { lists.mockRestore(); other.close(); await f.close(); }
  });
  it("samples heartbeats again after a peer connection commits right after the observer's own health write", async () => {
    const f = await fixture();
    const lists = vi.spyOn(f.reader, "list");
    const other = new DatabaseSync(f.path);
    try {
      const observe = createNotificationHealthObserver({ database: f.db, clock: f.clock, inbox: f.inbox, read: () => readNotificationHealth({ admission: syntheticStateRoot(f.root), database: f.db, reader: f.reader, stateRoot: f.root, clock: f.clock }) });
      await observe();
      expect(lists).toHaveBeenCalledTimes(1);
      const transaction = f.db.dashboard.writeNotificationHealth.bind(f.db.dashboard);
      let peerCommitted = false;
      const spy = vi.spyOn(f.db.dashboard, "writeNotificationHealth").mockImplementation(async records => {
        const result = await transaction(records);
        if (!peerCommitted) { peerCommitted = true; other.exec("CREATE TABLE peer_probe(x); DROP TABLE peer_probe"); }
        return result;
      });
      f.clock.advanceWall(60_000);
      await observe();
      expect(peerCommitted).toBe(true);
      expect(lists).toHaveBeenCalledTimes(1);
      spy.mockRestore();
      f.clock.advanceWall(60_000);
      await observe();
      expect(lists).toHaveBeenCalledTimes(2);
    } finally { lists.mockRestore(); other.close(); await f.close(); }
  });
  it("samples heartbeats again after an owner write lands while inbox publication is suspended", async () => {
    const f = await fixture();
    const lists = vi.spyOn(f.reader, "list");
    const publish = f.inbox.publish.bind(f.inbox);
    let release: () => void = () => undefined;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let published = false;
    const inbox = { ...f.inbox, publish: async (...args: Parameters<typeof publish>) => {
      if (!published) {
        published = true;
        f.db.withAuthorityTransaction(repos => repos.notificationHealth.put({ concern: "backup", active: false, occurrence: 0, observedAt: f.clock.now().toISOString(), createdAt: f.clock.now().toISOString(), samples: [] }));
        await gate;
      }
      return publish(...args);
    } };
    try {
      const observe = createNotificationHealthObserver({ database: f.db, clock: f.clock, inbox, read: async () => ({ ...(await readNotificationHealth({ admission: syntheticStateRoot(f.root), database: f.db, reader: f.reader, stateRoot: f.root, clock: f.clock })), freeBytes: 0 }) });
      const pending = observe();
      release();
      await pending;
      expect(lists).toHaveBeenCalledTimes(1);
      f.clock.advanceWall(60_000);
      await observe();
      expect(lists).toHaveBeenCalledTimes(2);
      f.clock.advanceWall(60_000);
      await observe();
      expect(lists).toHaveBeenCalledTimes(2);
    } finally { lists.mockRestore(); await f.close(); }
  });
  it("reads WAL twice for freshness, once for occurrence and once for scheduling after settlement", async () => {
    const f = await fixture();
    const { observer } = createTrustNotifications({ admission: syntheticStateRoot(f.root), database: f.db,
      clock: f.clock, ids: sequentialIdFactory("health"), reader: f.reader, stateRoot: f.root });
    const get = vi.spyOn(StatementSync.prototype, "get");
    const reads = () => get.mock.calls.filter(args => args.some(value => value === "wal-growth")).length;
    try {
      await observer.observe();
      expect(reads()).toBe(4);
      expect(observer.healthDueAt()).toBe(f.clock.nowMs() + 60_000);
      const wal = f.db.authority.notificationHealth.get("wal-growth");
      expect(wal).toMatchObject({ active: false, occurrence: 0 });
      expect(wal?.samples).toHaveLength(1);
      expect(wal?.samples[0]?.at).toBe(f.clock.now().toISOString());
      expect(wal?.samples[0]?.bytes).toBeTypeOf("number");
      expect(wal?.samples[0]?.bytes).toBeGreaterThanOrEqual(0);
      get.mockClear();
      f.clock.advanceWall(59_999);
      await observer.observe();
      expect(reads()).toBe(2);
      expect(observer.healthDueAt()).toBe(f.clock.nowMs() + 1);
    } finally {
      get.mockRestore();
      await observer.stop();
      await f.close();
    }
  });
  it("closes the unused worker without publishing if WAL becomes fresh during discovery", async () => {
    const f = await fixture();
    const at = f.clock.now().toISOString();
    const fresh = { concern: "wal-growth", observedAt: at, createdAt: at, occurrence: 1, active: false, samples: [] };
    const closed = vi.spyOn(RuntimeLifetimeLock.prototype, "assertOwnedChildClosed");
    try {
      await createNotificationHealthObserver({ database: f.db, clock: f.clock, inbox: f.inbox, read: async () => {
        await yieldTurn();
        f.db.withAuthorityTransaction(repos => repos.notificationHealth.put(fresh));
        return { freeBytes: 0, walBytes: 1, failedBackups: [], leaseExpired: false };
      } })();
      expect(closed).toHaveBeenCalledOnce();
      expect(f.inbox.list("local-operator")).toEqual([]);
      expect(storedHealthConcerns(f.path)).toEqual(["wal-growth"]);
      expect(f.db.authority.notificationHealth.get("wal-growth")).toEqual(fresh);
    } finally {
      closed.mockRestore();
      await f.close();
    }
  });
  it("assembles samples from the post-discovery WAL row and reads occurrence again after disk publication", async () => {
    const f = await fixture();
    const createdAt = f.clock.now().toISOString();
    const bytes = 256 * 1024 ** 2;
    f.clock.advanceWall(60_000);
    const observedAt = f.clock.now().toISOString();
    const samples = [{ at: createdAt, bytes }, { at: observedAt, bytes: bytes + 1 }];
    const prior = { concern: "wal-growth", createdAt, observedAt, occurrence: 1, active: false, samples };
    f.clock.advanceWall(60_000);
    const at = f.clock.now().toISOString();
    f.inbox.onPublication(({ event }) => {
      if (event.kind === "storage-degraded" && event.concern === "disk-space") {
        f.db.withAuthorityTransaction(repos => repos.notificationHealth.put({ ...prior, occurrence: 4, samples: [] }));
      }
    });
    try {
      await createNotificationHealthObserver({ database: f.db, clock: f.clock, inbox: f.inbox, read: async () => {
        f.db.withAuthorityTransaction(repos => repos.notificationHealth.put(prior));
        return { freeBytes: 0, walBytes: bytes + 2, failedBackups: [], leaseExpired: false };
      } })();
      expect(f.db.authority.notificationHealth.get("wal-growth")).toEqual({
        ...prior, observedAt: at, active: true, occurrence: 5, samples: [...samples, { at, bytes: bytes + 2 }],
      });
      expect(f.inbox.list("local-operator")).toHaveLength(2);
    } finally { await f.close(); }
  });
  it("starts the first worker alongside discovery and proves its closure when stopped before publication", async () => {
    const f = await fixture();
    const controller = new AbortController();
    const reading = Promise.withResolvers<NotificationHealthReading>();
    const owned = vi.spyOn(RuntimeLifetimeLock.prototype, "observeOwnedChildClosure");
    const closed = vi.spyOn(RuntimeLifetimeLock.prototype, "assertOwnedChildClosed");
    const read = vi.fn(() => reading.promise);
    try {
      const pass = createNotificationHealthObserver({ database: f.db, clock: f.clock, inbox: f.inbox, signal: controller.signal, read })();
      await yieldTurn();
      const child = owned.mock.calls[0]?.[0];
      controller.abort();
      reading.resolve({ freeBytes: 0, walBytes: 0, failedBackups: [], leaseExpired: false });
      await pass;
      expect(read).toHaveBeenCalledOnce();
      expect(child).toBeDefined();
      expect(closed).toHaveBeenCalledWith(child);
      expect(f.inbox.list("local-operator")).toEqual([]);
      expect(storedHealthConcerns(f.path)).toEqual([]);
    } finally {
      owned.mockRestore();
      closed.mockRestore();
      await f.close();
    }
  });
  it("keeps the first health write through settlement when publication triggers stop", async () => {
    const f = await fixture();
    const controller = new AbortController();
    const write = vi.spyOn(f.db.dashboard, "writeNotificationHealth");
    let started = false;
    f.inbox.onPublication(() => {
      started = write.mock.calls.length === 1;
      controller.abort();
    });
    try {
      await createNotificationHealthObserver({ database: f.db, clock: f.clock, inbox: f.inbox, signal: controller.signal,
        read: async () => ({ freeBytes: 0, walBytes: 0, failedBackups: [], leaseExpired: false }) })();
      expect(started).toBe(true);
      expect(controller.signal.aborted).toBe(true);
      expect(f.db.authority.notificationHealth.get("disk-space")?.active).toBe(true);
    } finally {
      write.mockRestore();
      await f.close();
    }
  });
  it("leaves a published warning visible when the prepared write fails", async () => {
    const f = await fixture();
    const failed = Promise.withResolvers<never>();
    const write = vi.spyOn(f.db.dashboard, "writeNotificationHealth").mockReturnValueOnce(failed.promise);
    const published = Promise.withResolvers<void>();
    f.inbox.onPublication(() => published.resolve());
    try {
      const pass = createNotificationHealthObserver({ database: f.db, clock: f.clock, inbox: f.inbox,
        read: async () => ({ freeBytes: 0, walBytes: 0, failedBackups: [], leaseExpired: false }) })();
      await published.promise;
      failed.reject(new Error("witness-write-outcome-unknown"));
      await expect(pass).rejects.toThrow("witness-write-outcome-unknown");
      expect(write).toHaveBeenCalledOnce();
      expect(f.inbox.list("local-operator")).toHaveLength(1);
      expect(storedHealthConcerns(f.path)).toEqual([]);
    } finally {
      write.mockRestore();
      await f.close();
    }
  });
  it("does not write health after stopping during heartbeat sampling", async () => {
    const f = await fixture();
    const controller = new AbortController();
    const writer = Promise.withResolvers<string>();
    try {
      const sampleLogWriterState = () => writer.promise;
      const read = () => readNotificationHealth({ admission: syntheticStateRoot(f.root), database: f.db, clock: f.clock, reader: f.reader,
        stateRoot: f.root, signal: controller.signal, sampleLogWriterState });
      const pass = createNotificationHealthObserver({ database: f.db, clock: f.clock, inbox: f.inbox, signal: controller.signal, read })();
      controller.abort();
      writer.resolve("unchanged");
      await pass;
      expect(f.db.authority.notificationHealth.get("wal-growth")).toBeUndefined();
      expect(f.inbox.list("local-operator")).toEqual([]);
    } finally { await f.close(); }
  });
  it("observes a claimed run's heartbeat expiry strictly after sixty seconds", async () => {
    const f = await fixture();
    try {
      seedRun(f, RunRecordSchema.parse({ ...QUEUED_RUN, lifecycle: { state: "running", workerId: "person-lookup-worker-1", claimedAt: QUEUED_RUN.envelope.enqueuedAt,
        heartbeatAt: QUEUED_RUN.envelope.enqueuedAt, currentNodeId: "searching" }, claimGeneration: 1 }));
      const read = () => readNotificationHealth({ admission: syntheticStateRoot(f.root), database: f.db, reader: f.reader, stateRoot: f.root, clock: f.clock });
      f.clock.advanceWall(60_000); expect((await read()).leaseExpired).toBe(false);
      f.clock.advanceWall(1); expect((await read()).leaseExpired).toBe(true);
    } finally { releaseSeededWriteOwners(f.db, f.clock.now().toISOString()); await f.close(); }
  });
  it("yields between bounded pages and detects an expired heartbeat on a later page", async () => {
    const f = await fixture();
    try {
      seedRun(f, RunRecordSchema.parse({ ...QUEUED_RUN, lifecycle: { state: "running", workerId: "person-lookup-worker-1", claimedAt: QUEUED_RUN.envelope.enqueuedAt,
        heartbeatAt: QUEUED_RUN.envelope.enqueuedAt, currentNodeId: "searching" }, claimGeneration: 1 }));
      seedQueuedRuns(f, 5);
      f.clock.advanceWall(60_001);
      const list = vi.spyOn(f.reader, "list");
      const callsAtYield = yieldTurn().then(() => list.mock.calls.length);
      const read = readNotificationHealth({ admission: syntheticStateRoot(f.root), database: f.db, reader: f.reader, stateRoot: f.root, clock: f.clock });
      const [calls, reading] = await Promise.all([callsAtYield, read]);
      expect(calls).toBe(1);
      expect(reading.leaseExpired).toBe(true);
      expect(list.mock.calls.map(([request]) => [request.limit, request.cursor?.offset])).toEqual([[5, undefined], [5, 5]]);
    } finally { releaseSeededWriteOwners(f.db, f.clock.now().toISOString()); await f.close(); }
  });
  it.each([
    { control: "rejects the pre-write cache key", stale: true },
    { control: "reuses the successful retry key", stale: false },
  ])("2737 at 2e9ef2435a $control after an overtaking write", async ({ stale }) => {
    const f = await fixture();
    const inspect = vi.spyOn(backupInspectionWorker, "inspectBackupFileOffThread");
    try {
      seedQueuedRuns(f, 6);
      const changeKey = f.db.changeKey.bind(f.db);
      const opening = changeKey();
      const keys = vi.spyOn(f.db, "changeKey").mockImplementation(() => ({ ...changeKey() }));
      const list = vi.spyOn(f.reader, "list");
      const write = yieldTurn().then(() => {
        seedRun(f, RunRecordSchema.parse({ ...QUEUED_RUN, lifecycle: { state: "running", workerId: "person-lookup-worker-1",
          claimedAt: QUEUED_RUN.envelope.enqueuedAt, heartbeatAt: QUEUED_RUN.envelope.enqueuedAt, currentNodeId: "searching" }, claimGeneration: 1 }));
        f.clock.advanceWall(60_001);
      });
      const read = () => readNotificationHealth({ admission: syntheticStateRoot(f.root), database: f.db, reader: f.reader, stateRoot: f.root, clock: f.clock });
      const [, reading] = await Promise.all([write, read()]);
      const successful = changeKey();
      expect(successful).not.toEqual(opening);
      expect(reading.leaseExpired).toBe(true);
      expect(list.mock.calls.map(([request]) => [request.limit, request.cursor?.offset])).toEqual([[5, undefined], [5, 5], [5, undefined], [5, 5]]);
      expect(inspect).toHaveBeenCalledTimes(0);
      for (const result of keys.mock.results) {
        if (stale && result.type === "return") Object.assign(result.value, opening);
      }
      keys.mockRestore();
      expect((await read()).leaseExpired).toBe(true);
      expect(changeKey()).toEqual(successful);
      const requireReuse = () => {
        if (list.mock.calls.length !== 4) throw new Error("unchanged retry key repeated the heartbeat walk");
      };
      if (stale) {
        expect(requireReuse).toThrow("unchanged retry key repeated the heartbeat walk");
        expect(list.mock.calls.slice(4).map(([request]) => request.cursor?.offset)).toEqual([undefined, 5]);
      } else {
        requireReuse();
        expect(list).toHaveBeenCalledTimes(4);
      }
      list.mockClear();
      seedRun(f, runRecordOf({ seed: 8 }));
      expect(changeKey()).not.toEqual(successful);
      expect((await read()).leaseExpired).toBe(true);
      expect(list.mock.calls.map(([request]) => request.cursor?.offset)).toEqual([undefined, 5]);
      expect(inspect).toHaveBeenCalledTimes(0);
    } finally { inspect.mockRestore(); releaseSeededWriteOwners(f.db, f.clock.now().toISOString()); await f.close(); }
  });
  it("refuses a heartbeat walk only after every bounded restart is overtaken", async () => {
    const f = await fixture();
    try {
      seedQueuedRuns(f, 6);
      let seed = 7;
      const list = f.reader.list.bind(f.reader);
      const spy = vi.spyOn(f.reader, "list").mockImplementation(request => {
        const page = list(request);
        if (request.cursor === undefined) seedRun(f, runRecordOf({ seed: seed++ }));
        return page;
      });
      const read = () => readNotificationHealth({ admission: syntheticStateRoot(f.root), database: f.db, reader: f.reader, stateRoot: f.root, clock: f.clock });
      await expect(read()).rejects.toThrow("canonical run list refused: cursor-stale");
      expect(spy.mock.calls.filter(([request]) => request.cursor === undefined)).toHaveLength(3);
      spy.mockRestore();
      expect((await read()).leaseExpired).toBe(false);
    } finally { await f.close(); }
  });
  it("persists health thresholds and clear/re-enter without treating absent backups or retired outbox as failures", async () => {
    const f = await fixture();
    try {
      const reading: NotificationHealthReading = { freeBytes: 2 * 1024 ** 3, walBytes: 256 * 1024 ** 2, failedBackups: [], leaseExpired: false };
      const observe = () => createNotificationHealthObserver({ database: f.db, clock: f.clock, inbox: f.inbox, read: async () => reading })();
      const transaction = vi.spyOn(f.db.dashboard, "writeNotificationHealth");
      try {
        await observe();
        expect(transaction).toHaveBeenCalledTimes(1);
      } finally { transaction.mockRestore(); }
      expect(f.inbox.list("local-operator")).toEqual([]);
      f.clock.advanceWall(60_000); reading.walBytes += 1; await observe(); expect(f.inbox.list("local-operator")).toEqual([]);
      f.clock.advanceWall(60_000); reading.walBytes += 1; await observe(); expect(f.inbox.list("local-operator")).toHaveLength(1);
      f.clock.advanceWall(60_000); reading.freeBytes = 1024 ** 3 - 1; reading.failedBackups = ["failed.manifest.json"]; reading.leaseExpired = true; await observe();
      expect(f.inbox.list("local-operator")).toHaveLength(4);
      expect(f.inbox.list("local-operator").some(row => row.title.includes("integrity-check"))).toBe(false);
      f.clock.advanceWall(60_000); reading.freeBytes = 1024 ** 3; await observe();
      f.clock.advanceWall(60_000); reading.freeBytes -= 1; await observe();
      expect(f.inbox.list("local-operator").find(row => row.title.includes("disk-space"))?.count).toBe(2);
      expect(f.db.authority.notificationHealth.get("outbox-stalled")).toBeUndefined();
    } finally { await f.close(); }
  });
});

async function withOneBackup(f: Awaited<ReturnType<typeof fixture>>) {
  const directory = join(f.root, "backups", "authority"); mkdirSync(directory, { recursive: true });
  const { manifests } = await new AuthorityBackupService(f.db.backup, { directory }, f.clock)
    .request({ trigger: "schema-migration", requiredGeneration: f.db.getMeta().authorityGeneration });
  const [manifest] = manifests;
  if (manifests.length !== 1 || manifest === undefined) throw new Error("expected one sealed backup");
  const manifestName = `${manifest.backupFileName}.manifest.json`;
  return { directory, manifest, manifestName, manifestPath: join(directory, manifestName), backupPath: join(directory, manifest.backupFileName) };
}
