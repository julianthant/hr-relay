import { randomUUID } from "node:crypto";
import { appendFileSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { RunRecordSchema } from "../../../../../src/models/run/record.js";
import { QUEUED_RUN, sequentialIdFactory } from "../../../../support/fixtures/phase1f-run-fixtures.js";
import { createTrustNotifications } from "../../../../../src/backend/app/composition/dashboard/notifications.js";
import { describe, expect, it, vi } from "vitest";
import { createNotificationHealthObserver, readNotificationHealth, type NotificationHealthReading } from "../../../../../src/backend/app/composition/dashboard/notification-health.js";
import * as backupInspection from "../../../../../src/backend/storage/sqlite/backup-inspection.js";
import { nativeOrdinaryRecordFromRow } from "../../../../../src/backend/storage/sqlite/native-record-row.js";
import * as backupInspectionWorker from "../../../../../src/backend/storage/sqlite/backup-inspection-worker.js";
import * as backupService from "../../../../../src/backend/storage/sqlite/backup-service.js";
import { AuthorityBackupService, syntheticStateRoot } from "../../../../support/helpers/synthetic-storage-admission.js";
import { runRecordOf } from "../../../../support/helpers/backend/dashboard-harness.js";
import { createNotificationCompositionTestWorld } from "../../../../support/helpers/backend/notification-composition-world.js";
import { releaseSeededWriteOwners } from "../../../../support/helpers/timeline-write-fixture.js";

const { fixture, seedRun } = createNotificationCompositionTestWorld();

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

  it("publishes no notice for a damaged authority and still verifies actual backups without creating any", async () => {
    const f = await fixture();
    const damagedRoot = mkdtempSync(join(tmpdir(), "relay-health-damaged-"));
    try {
      writeFileSync(join(damagedRoot, "state.db"), Buffer.alloc(4096, 1), { mode: 0o600 });
      const { observer, inbox } = createTrustNotifications({ admission: syntheticStateRoot(damagedRoot),
        database: f.db, clock: f.clock, ids: sequentialIdFactory("b"), reader: f.reader, stateRoot: damagedRoot });
      await observer.observe();
      expect(observer.status()).toEqual({ state: "ready", pending: 0 });
      expect(inbox.list("local-operator")).toEqual([]);

      const read = () => readNotificationHealth({ admission: syntheticStateRoot(f.root), database: f.db, reader: f.reader, stateRoot: f.root, clock: f.clock });
      expect((await read()).failedBackups).toHaveLength(0);
      const directory = join(f.root, "backups", "authority"); mkdirSync(directory, { recursive: true });
      const backup = new AuthorityBackupService(f.db.backup, { directory }, f.clock);
      await backup.request({ trigger: "schema-migration", requiredGeneration: f.db.getMeta().authorityGeneration });
      const files = readdirSync(directory);
      f.db.withAuthorityTransaction(repos => repos.notificationHealth.put({ concern: "disk-space", active: false, occurrence: 0, observedAt: f.clock.now().toISOString(), createdAt: f.clock.now().toISOString(), samples: [] }));
      expect((await read()).failedBackups).toHaveLength(0); expect(readdirSync(directory)).toEqual(files);
      const backupFile = join(directory, files.find(name => name.endsWith(".sqlite"))!), bytes = readFileSync(backupFile);
      bytes[bytes.length - 1] ^= 0xff; writeFileSync(backupFile, bytes);
      expect((await read()).failedBackups).toHaveLength(1);
      bytes[bytes.length - 1] ^= 0xff; writeFileSync(backupFile, bytes);
      expect((await read()).failedBackups).toHaveLength(0);
      writeFileSync(`${backupFile}-wal`, Buffer.alloc(4096, 1));
      expect((await read()).failedBackups).toHaveLength(1);
      rmSync(`${backupFile}-wal`);
      expect((await read()).failedBackups).toHaveLength(0);
      const timelineBackup = `${backupFile}.timeline.db`, timelineBytes = readFileSync(timelineBackup);
      rmSync(timelineBackup);
      expect((await read()).failedBackups).toHaveLength(1);
      writeFileSync(timelineBackup, timelineBytes, { mode: 0o600 });
      expect((await read()).failedBackups).toHaveLength(0);
      const manifestFile = join(directory, files.find(name => name.endsWith(".manifest.json"))!), manifestText = readFileSync(manifestFile, "utf8");
      const seeded = backupService.parseBackupManifestFile(manifestFile);
      writeFileSync(manifestFile, JSON.stringify({ ...seeded, pageCount: seeded.pageCount + 1, verification: { ...seeded.verification, pageCount: seeded.verification.pageCount + 1 } }));
      expect((await read()).failedBackups).toHaveLength(1);
      writeFileSync(manifestFile, manifestText);
      expect((await read()).failedBackups).toHaveLength(0);
      writeFileSync(join(directory, "corrupt.manifest.json"), "not a manifest");
      expect((await read()).failedBackups).toHaveLength(1);
    } finally { rmSync(damagedRoot, { recursive: true, force: true }); await f.close(); }
  });

  it("checks sealed backup membership without launching content verification on either health pass", async () => {
    const f = await fixture();
    try {
      const { directory } = await withOneBackup(f);
      const files = readdirSync(directory);
      const verify = vi.spyOn(backupService, "verifyBackupManifestOffThread");
      const inspect = vi.spyOn(backupInspectionWorker, "inspectAuthorityBackupOffThread");
      try {
        const read = () => readNotificationHealth({ admission: syntheticStateRoot(f.root), database: f.db, reader: f.reader, stateRoot: f.root, clock: f.clock });
        expect((await read()).failedBackups).toEqual([]);
        expect(verify).toHaveBeenCalledTimes(0);
        expect(inspect).toHaveBeenCalledTimes(0);
        f.clock.advanceWall(60_000);
        expect((await read()).failedBackups).toEqual([]);
        expect(verify).toHaveBeenCalledTimes(0);
        expect(inspect).toHaveBeenCalledTimes(0);
        expect(readdirSync(directory)).toEqual(files);
      } finally { verify.mockRestore(); inspect.mockRestore(); }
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
      const transaction = f.db.withAuthorityTransaction.bind(f.db);
      let peerCommitted = false;
      const spy = vi.spyOn(f.db, "withAuthorityTransaction").mockImplementation((work: Parameters<typeof transaction>[0]) => {
        const result = transaction(work);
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
  it("samples heartbeats again after an owner write lands while backup verification is suspended", async () => {
    const f = await fixture();
    const lists = vi.spyOn(f.reader, "list");
    const inspections = holdBackupInspections();
    try {
      await withOneBackup(f);
      const read = () => readNotificationHealth({ admission: syntheticStateRoot(f.root), database: f.db, reader: f.reader, stateRoot: f.root, clock: f.clock });
      const pending = read();
      await vi.waitFor(() => expect(inspections.held).toHaveLength(1));
      f.db.withAuthorityTransaction(repos => repos.notificationHealth.put({ concern: "disk-space", active: false, occurrence: 0, observedAt: f.clock.now().toISOString(), createdAt: f.clock.now().toISOString(), samples: [] }));
      inspections.held[0].settle("inspect");
      await pending;
      await read();
      expect(lists).toHaveBeenCalledTimes(2);
      await read();
      expect(lists).toHaveBeenCalledTimes(2);
    } finally { inspections.restore(); lists.mockRestore(); await f.close(); }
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
  it("restarts a heartbeat walk overtaken by an authority write and reuses the post-write reading", async () => {
    const f = await fixture();
    const inspect = vi.spyOn(backupInspectionWorker, "inspectBackupFileOffThread");
    try {
      seedQueuedRuns(f, 6);
      const list = vi.spyOn(f.reader, "list");
      const write = yieldTurn().then(() => {
        seedRun(f, RunRecordSchema.parse({ ...QUEUED_RUN, lifecycle: { state: "running", workerId: "person-lookup-worker-1",
          claimedAt: QUEUED_RUN.envelope.enqueuedAt, heartbeatAt: QUEUED_RUN.envelope.enqueuedAt, currentNodeId: "searching" }, claimGeneration: 1 }));
        f.clock.advanceWall(60_001);
      });
      const [, reading] = await Promise.all([write, readNotificationHealth({ admission: syntheticStateRoot(f.root), database: f.db, reader: f.reader, stateRoot: f.root, clock: f.clock })]);
      expect(reading.leaseExpired).toBe(true);
      expect(list.mock.calls.map(([request]) => [request.limit, request.cursor?.offset])).toEqual([[5, undefined], [5, 5], [5, undefined], [5, 5]]);
      expect(inspect).toHaveBeenCalledTimes(0);
      expect((await readNotificationHealth({ admission: syntheticStateRoot(f.root), database: f.db, reader: f.reader, stateRoot: f.root, clock: f.clock })).leaseExpired).toBe(true);
      expect(list).toHaveBeenCalledTimes(4);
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
      const transaction = vi.spyOn(f.db, "withAuthorityTransaction");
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

function holdBackupInspections() {
  const held: Array<{ settle(outcome: "inspect" | Error): void; signal: AbortSignal | undefined; path: string }> = [];
  const spy = vi.spyOn(backupInspectionWorker, "inspectAuthorityBackupOffThread").mockImplementation((admission, path, expectedSchemaVersion, options) =>
    new Promise((resolve, reject) => {
      options?.signal?.addEventListener("abort", () => reject(new DOMException("stopped", "AbortError")), { once: true });
      held.push({ signal: options?.signal, path, settle: outcome => {
        if (outcome instanceof Error) reject(outcome);
        else resolve(backupInspection.inspectAuthorityBackupReadOnly(admission, path, expectedSchemaVersion));
      } });
    }));
  return { held, restore: () => spy.mockRestore() };
}
async function withOneBackup(f: Awaited<ReturnType<typeof fixture>>) {
  const directory = join(f.root, "backups", "authority"); mkdirSync(directory, { recursive: true });
  const { manifests } = await new AuthorityBackupService(f.db.backup, { directory }, f.clock)
    .request({ trigger: "schema-migration", requiredGeneration: f.db.getMeta().authorityGeneration });
  const [manifest] = manifests;
  if (manifests.length !== 1 || manifest === undefined) throw new Error("expected one sealed backup");
  const manifestName = `${manifest.backupFileName}.manifest.json`;
  return { directory, manifest, manifestName, manifestPath: join(directory, manifestName), backupPath: join(directory, manifest.backupFileName) };
}
const settledYet = (promise: Promise<unknown>) => { let settled = false; void promise.then(() => { settled = true; }, () => { settled = true; }); return () => settled; };

describe("backup inspection off the main thread", () => {
  it("returns to the event loop while a backup inspection runs and waits for its verdict", async () => {
    const f = await fixture();
    const inspections = holdBackupInspections();
    try {
      await withOneBackup(f);
      const reading = readNotificationHealth({ admission: syntheticStateRoot(f.root), database: f.db, reader: f.reader, stateRoot: f.root, clock: f.clock });
      const settled = settledYet(reading);
      await vi.waitFor(() => expect(inspections.held).toHaveLength(1));
      await new Promise(resolve => setTimeout(resolve, 5));
      expect(settled()).toBe(false);
      inspections.held[0].settle("inspect");
      expect((await reading).failedBackups).toHaveLength(0);
    } finally { inspections.restore(); await f.close(); }
  });

  it.each([
    ["a worker exit", new Error("backup-inspection-worker-exited: 1")],
    ["a transient file refusal", Object.assign(new Error("file busy"), { code: "EBUSY" })],
  ] as const)("reports %s and retries the same backup on the next pass", async (_label, refusal) => {
    const f = await fixture();
    const inspections = holdBackupInspections();
    try {
      await withOneBackup(f);
      const read = () => readNotificationHealth({ admission: syntheticStateRoot(f.root), database: f.db, reader: f.reader, stateRoot: f.root, clock: f.clock });
      const pass = createNotificationHealthObserver({ database: f.db, clock: f.clock, inbox: f.inbox, read })();
      await vi.waitFor(() => expect(inspections.held).toHaveLength(1));
      expect(f.inbox.list("local-operator")).toEqual([]);
      expect(f.db.authority.notificationHealth.get("backup")).toBeUndefined();
      inspections.held[0].settle(refusal);
      await pass;
      expect(f.db.authority.notificationHealth.get("backup")?.active).toBe(true);
      expect(f.inbox.list("local-operator").filter(row => row.title.includes("backup"))).toHaveLength(1);
      const again = read();
      await vi.waitFor(() => expect(inspections.held).toHaveLength(2));
      inspections.held[1].settle("inspect");
      expect((await again).failedBackups).toHaveLength(0);
    } finally { inspections.restore(); await f.close(); }
  });

  it("verifies an unchanged backup that failed its inspection once, and again when its files change", async () => {
    const f = await fixture();
    const inspections = holdBackupInspections();
    try {
      await withOneBackup(f);
      const read = () => readNotificationHealth({ admission: syntheticStateRoot(f.root), database: f.db, reader: f.reader, stateRoot: f.root, clock: f.clock });
      const first = read();
      await vi.waitFor(() => expect(inspections.held).toHaveLength(1));
      inspections.held[0].settle(Object.assign(new Error("backup contents refused"), { code: "authority-inspection-integrity-failed" }));
      expect((await first).failedBackups).toHaveLength(1);
      expect((await read()).failedBackups).toHaveLength(1);
      expect(inspections.held).toHaveLength(1);
      const manifest = `${inspections.held[0].path}.manifest.json`;
      writeFileSync(manifest, readFileSync(manifest));
      const changed = read();
      await vi.waitFor(() => expect(inspections.held).toHaveLength(2));
      inspections.held[1].settle("inspect");
      expect((await changed).failedBackups).toHaveLength(0);
    } finally { inspections.restore(); await f.close(); }
  });

  it("a stop during a pending inspection ends it, writes nothing and is not a failed observation", async () => {
    const f = await fixture();
    const inspections = holdBackupInspections();
    try {
      await withOneBackup(f);
      const { observer, inbox } = createTrustNotifications({ admission: syntheticStateRoot(f.root), database: f.db, clock: f.clock, ids: sequentialIdFactory("stop"), reader: f.reader, stateRoot: f.root });
      const pass = observer.observe();
      await vi.waitFor(() => expect(inspections.held).toHaveLength(1));
      await observer.stop();
      expect(inspections.held[0].signal?.aborted).toBe(true);
      await pass;
      expect(observer.status().state).toBe("stopped");
      expect(inbox.list("local-operator")).toEqual([]);
      expect(f.db.authority.notificationHealth.get("backup")).toBeUndefined();
    } finally { inspections.restore(); await f.close(); }
  });

  it.each(["authority database", "timeline companion"])("fails a backup when its %s changes before the verdict arrives", async changedFile => {
    const f = await fixture();
    const inspections = holdBackupInspections();
    try {
      await withOneBackup(f);
      const read = () => readNotificationHealth({ admission: syntheticStateRoot(f.root), database: f.db, reader: f.reader, stateRoot: f.root, clock: f.clock });
      const first = read();
      await vi.waitFor(() => expect(inspections.held).toHaveLength(1));
      const { path } = inspections.held[0];
      if (changedFile === "timeline companion") rmSync(`${path}.timeline.db`);
      inspections.held[0].settle("inspect");
      if (changedFile === "authority database") {
        const bytes = readFileSync(path); bytes[bytes.length - 1] ^= 1; writeFileSync(path, bytes);
      }
      expect((await first).failedBackups).toHaveLength(1);
      expect((await read()).failedBackups).toHaveLength(1);
      expect(inspections.held).toHaveLength(1);
    } finally { inspections.restore(); await f.close(); }
  });
});
