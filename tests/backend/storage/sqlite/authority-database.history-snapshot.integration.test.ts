import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { composeActivity } from "../../../../src/backend/app/composition/dashboard/activity.js";
import { composeQueueSummaries } from "../../../../src/backend/app/composition/dashboard/queue-summaries.js";
import { createOperatorProjection } from "../../../../src/backend/app/composition/dashboard/queue.js";
import { runQueuedSpanEvent } from "../../../../src/backend/runs/commands/run-queued-span.js";
import { RunRecordService } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { createTimelineEmitter } from "../../../../src/backend/storage/events/timeline-emitter.js";
import { importIsolatedProfileData } from "../../../../src/backend/storage/maintenance/isolated-library-import.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import * as historyLanes from "../../../../src/backend/storage/sqlite/authority-database/history-lanes.js";
import { createTransactionHistory } from "../../../../src/backend/storage/sqlite/transaction-history.js";
import { createDashboardStreamHub } from "../../../../src/backend/transports/http/subscriptions/dashboard-stream.js";
import { searchPartitionDay } from "../../../../src/models/dashboard/search-calendar.js";
import { ConfigSnapshotIdSchema, LOCAL_OPERATOR_ACTOR_ID } from "../../../../src/rules/identity/ids.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { CONFIG_SNAPSHOT } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { DESCRIPTOR_SET_HASH, runRecordOf, uuidOf } from "../../../support/helpers/backend/dashboard-harness.js";
import { runCloseInterleavings } from "../../../support/helpers/interleaving-harness.js";
import { personLookupDescriptor } from "../../../support/helpers/registered-workflows.js";
import { createBackupFixtures } from "../../../support/helpers/storage/backup-fixtures.js";

const clock = manualClock(new Date("2026-11-25T12:00:00.000Z"));
const day = searchPartitionDay(clock.now());
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanups.splice(0).reverse()) await close(); });
const { openCurrentWorld, takeBackup } = createBackupFixtures(cleanups, clock);

async function importedCopy() {
  const source = await openCurrentWorld(), copy = await openCurrentWorld();
  const configSnapshotId = ConfigSnapshotIdSchema.parse(randomUUID());
  source.database.authority.runtimeConfig.initialize({ ...CONFIG_SNAPSHOT, configSnapshotId });
  copy.database.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
  const archived = runRecordOf({ seed: 884, enqueuedAt: clock.now().toISOString() });
  archived.envelope.configSnapshotId = configSnapshotId;
  source.database.authority.runs.enqueue(archived);
  createTimelineEmitter({ repository: source.database.authority.timelineEvents, clock })
    .emit(runQueuedSpanEvent({ run: archived, actorId: LOCAL_OPERATOR_ACTOR_ID, title: "Archived fixture" }));
  const backup = await takeBackup(source);
  await importIsolatedProfileData(copy.admission, copy.database, { source: { manifestPath: backup.manifestPath,
    binding: source.admission.profileBinding }, destination: copy.admission.profileBinding }, clock);
  const peer = AuthorityDatabase.open(copy.admission, { path: copy.authorityPath, busyTimeoutMs: 250, migrationOwner: "history-peer" },
    clock, undefined, undefined, undefined, copy.credentials);
  cleanups.push(() => { peer.close(); });
  let seed = 885;
  const commit = () => { peer.authority.runs.enqueue(runRecordOf({ seed: seed++, enqueuedAt: clock.now().toISOString() })); };
  return { copy, history: copy.database.history.dashboardHistory(), archivedId: archived.envelope.runId, commit,
    insertSnapshot: (id: string) => peer.authority.configSnapshots.insert({ ...CONFIG_SNAPSHOT, configSnapshotId: id }), archivedSnapshotId: configSnapshotId };
}

it("checks new settings snapshot identities without scanning unchanged history tables", async () => {
  const { history, archivedSnapshotId, insertSnapshot } = await importedCopy();
  const read = () => history.withAuthorityReadSnapshot(() => history.authority.runs.listByWorkflow("person-lookup"));
  expect(read()).toHaveLength(1);
  const snapshot = ConfigSnapshotIdSchema.parse(randomUUID());
  insertSnapshot(snapshot);
  const sql = vi.spyOn(DatabaseSync.prototype, "prepare");
  expect(read()).toHaveLength(1);
  expect(sql.mock.calls.some(([statement]) => statement.includes("history.settings_snapshots") && statement.includes("main.settings_snapshots"))).toBe(true);
  expect(sql.mock.calls.some(([statement]) => statement.includes("history.run_checkpoints JOIN main.run_checkpoints"))).toBe(false);
  sql.mockRestore();
  insertSnapshot(archivedSnapshotId);
  expect(read).toThrow("isolated-history-local-id-collision: settings_snapshots");
});

it("looks up only the ordered page IDs in each run table when history is attached", async () => {
  const { history, archivedId, commit } = await importedCopy();
  commit();
  const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
  const page = (offset: number) => history.withAuthorityReadSnapshot(() => history.authority.runs.listPage({ offset, limit: 1 }));
  expect([page(0)[0]?.envelope.runId, page(1)[0]?.envelope.runId]).toEqual([archivedId, uuidOf(885)]);

  const index = prepare.mock.calls.findIndex(([sql]) => sql.includes("SELECT r.*") && sql.includes("canonical_run_page"));
  const connection = prepare.mock.contexts[index];
  const statement = prepare.mock.calls[index]?.[0];
  if (!(connection instanceof DatabaseSync) || statement === undefined) throw new Error("canonical page statement was not captured");
  const plan = connection.prepare(`EXPLAIN QUERY PLAN ${statement}`).all(0, 1).map(row => row.detail);
  expect(plan).toEqual(expect.arrayContaining([
    expect.stringMatching(/^SEARCH main\.runs .*\(id=\?\)/u),
    expect.stringMatching(/^SEARCH history\.runs .*\(id=\?\)/u),
  ]));
});

it("opens the queue stream while a worker commits during its day read", async () => {
  const { copy, history, archivedId, commit } = await importedCopy();
  const descriptors = { resolve: () => personLookupDescriptor };
  const ledger = createTransactionHistory(history.authority);
  const { activity } = composeActivity({ database: history, clock, descriptors, ledger });
  const service = new RunRecordService({ database: history, clock, ids: { uuid: randomUUID }, publishQueued: () => {} });
  const reader = { read: service.read.bind(service), list: service.list.bind(service), withRunTreeSnapshot: service.withRunTreeSnapshot.bind(service),
    summaries: { ...composeQueueSummaries(history), queue(input: Parameters<ReturnType<typeof composeQueueSummaries>["queue"]>[0]) {
      commit(); commits += 1; return composeQueueSummaries(history).queue(input);
    }, activity: (from: string, to: string) => activity.read(from, to) } };
  let commits = 0;
  const projection = createOperatorProjection({ database: history, reader, clock, stateRoot: copy.stateRoot, appVersion: "0.1.0",
    descriptorSetHash: DESCRIPTOR_SET_HASH, descriptors, ledger });
  projection.rebuildFromTimeline();
  expect(projection.health().state).toBe("live");
  const hub = createDashboardStreamHub({ projection, backfillGaps: { detected: () => Promise.reject(new Error("unexpected-backfill-gap")) } });
  cleanups.push(() => { hub.close(); });

  const connection = await hub.connect({ day });

  expect(commits).toBeGreaterThan(0);
  const snapshot = connection.initial.find(envelope => envelope.type === "snapshot");
  expect(snapshot?.payload.queueSurfaces.map(row => row.runId)).toEqual([archivedId]);
  expect(history.authority.runs.listByWorkflow("person-lookup")).toHaveLength(1 + commits);
});

it("starts a history read over when a worker commits between opening its two snapshots", async () => {
  const { copy, history, commit } = await importedCopy();
  const getMeta = copy.database.getMeta.bind(copy.database);
  const commitAfter = () => { const meta = getMeta(); commit(); return meta; };
  const spy = vi.spyOn(copy.database, "getMeta").mockImplementationOnce(commitAfter);
  expect(history.withAuthorityReadSnapshot(() => history.authority.runs.listByWorkflow("person-lookup").length)).toBe(2);
  spy.mockImplementation(commitAfter);
  let reads = 0;
  expect(() => history.withAuthorityReadSnapshot(() => { reads += 1; })).toThrow("isolated-history-snapshot-changed");
  expect(reads).toBe(0);
  spy.mockRestore();
  expect(history.dashboard.summaryWorkflows()).toEqual(["person-lookup"]);
});

type ImportedCopy = Awaited<ReturnType<typeof importedCopy>>;

function openOwner(copy: ImportedCopy["copy"]): AuthorityDatabase {
  const owner = AuthorityDatabase.open(copy.admission, { path: copy.authorityPath, busyTimeoutMs: 250, migrationOwner: "history-reuse-owner" },
    clock, undefined, undefined, undefined, copy.credentials);
  cleanups.push(() => { owner.close(); });
  return owner;
}

function openOwnerWithoutDigest(copy: ImportedCopy["copy"]): AuthorityDatabase {
  // eslint-disable-next-line @typescript-eslint/unbound-method -- The spy calls the saved prototype method with its own receiver.
  const prepare = DatabaseSync.prototype.prepare;
  const oversized = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function prepareOversized(this: DatabaseSync, ...args: Parameters<DatabaseSync["prepare"]>) {
    return prepare.call(this, args[0] === "PRAGMA page_size" ? "SELECT 1073741824 AS page_size" : args[0]);
  });
  try { return openOwner(copy); } finally { oversized.mockRestore(); }
}

function openHistoryCountingScans(owner: AuthorityDatabase): { history: AuthorityDatabase; scans: number } {
  const sql = vi.spyOn(DatabaseSync.prototype, "prepare");
  try {
    const history = owner.history.dashboardHistory();
    return { history, scans: sql.mock.calls.filter(([statement]) => statement === "PRAGMA quick_check(1)").length };
  } finally { sql.mockRestore(); }
}

const archivedRuns = (history: AuthorityDatabase) => history.withAuthorityReadSnapshot(() => history.authority.runs.listByWorkflow("person-lookup")).length;

it("reuses the owner's startup inspection when the history reader proves the same snapshot", async () => {
  const { copy } = await importedCopy();
  const { history, scans } = openHistoryCountingScans(openOwner(copy));
  expect(scans).toBe(0);
  expect(archivedRuns(history)).toBe(1);
});

it.each([
  ["a commit changed the snapshot after the owner proved it", ({ copy, commit }: ImportedCopy) => { const owner = openOwner(copy); commit(); return owner; }, 2],
  ["the owner proved no snapshot digest", ({ copy }: ImportedCopy) => openOwnerWithoutDigest(copy), 1],
])("scans the authority in full when %s", async (_case, open, runs) => {
  const imported = await importedCopy();
  const { history, scans } = openHistoryCountingScans(open(imported));
  expect(scans).toBeGreaterThan(0);
  expect(archivedRuns(history)).toBe(runs);
});

async function prepareHistoryCountingScans(owner: AuthorityDatabase): Promise<{ history: AuthorityDatabase; scans: number }> {
  const sql = vi.spyOn(DatabaseSync.prototype, "prepare");
  try {
    const history = await owner.history.prepareDashboardHistory();
    return { history, scans: sql.mock.calls.filter(([statement]) => statement === "PRAGMA quick_check(1)").length };
  } finally { sql.mockRestore(); }
}

it("reuses the owner's startup inspection through the observed history reader open and keeps the reader for later reads", async () => {
  const { copy } = await importedCopy();
  const owner = openOwner(copy);
  const { history, scans } = await prepareHistoryCountingScans(owner);
  expect(scans).toBe(0);
  expect(owner.history.dashboardHistory()).toBe(history);
  expect(archivedRuns(history)).toBe(1);
});

it("scans the authority in full through the observed history reader open when a commit changed the snapshot", async () => {
  const imported = await importedCopy();
  const owner = openOwner(imported.copy);
  imported.commit();
  const { history, scans } = await prepareHistoryCountingScans(owner);
  expect(scans).toBeGreaterThan(0);
  expect(archivedRuns(history)).toBe(2);
});

it("refuses a corrupt authority through the observed history reader open", async () => {
  const { copy } = await importedCopy();
  const owner = openOwner(copy);
  const raw = new DatabaseSync(copy.authorityPath);
  try { raw.exec("CREATE TABLE unexpected_fixture_table(id INTEGER)"); }
  finally { raw.close(); }
  await expect(owner.history.prepareDashboardHistory()).rejects.toThrow(/failed to open authority database/u);
});

it("closes the observed history reader when the owner closes during its open", async () => {
  const { copy } = await importedCopy();
  await runCloseInterleavings(hold => {
    const bind = historyLanes.bindHistoryLaneConnection;
    const binding = vi.spyOn(historyLanes, "bindHistoryLaneConnection").mockImplementation(session => {
      const connection = bind(session);
      const openReader = connection.openObservedReader.bind(connection);
      vi.spyOn(connection, "openObservedReader").mockImplementation(hold("openObservedReader", openReader));
      return connection;
    });
    const owner = (() => { try { return openOwner(copy); } finally { binding.mockRestore(); } })();
    const exec = vi.spyOn(DatabaseSync.prototype, "exec"), sql = vi.spyOn(DatabaseSync.prototype, "prepare");
    const handles = () => new Set([...exec.mock.contexts, ...sql.mock.contexts].filter(handle => handle instanceof DatabaseSync));
    return {
      open: () => owner.history.prepareDashboardHistory(),
      close: () => owner.close(),
      stillHeld(result) {
        const observed = handles();
        const open = [...observed].filter(handle => handle.isOpen);
        if (open.length > 0) return open.map(() => "history SQLite handle");
        expect(result.status).toBe("rejected");
        expect(result).toMatchObject({ status: "rejected", reason: expect.any(Error) });
        expect(observed.size).toBeGreaterThan(0);
        expect(open).toEqual([]);
        return [];
      },
      dispose() {
        try {
          owner.close();
          for (const handle of handles()) if (handle.isOpen) handle.close();
        } finally { exec.mockRestore(); sql.mockRestore(); }
      },
    };
  });
});
