import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { afterEach, it, vi } from "vitest";
import { z } from "zod";
import { workerBootstrapEnvironment } from "../../../../src/models/config/secrets.js";
import { workerExecArgv } from "../../../../src/backend/app/host/backend-entry.js";
import { runQueuedSpanEvent } from "../../../../src/backend/runs/commands/run-queued-span.js";
import { createNoteTimelineWriter } from "../../../../src/backend/storage/events/note-timeline-writer.js";
import { createTimelineEmitter } from "../../../../src/backend/storage/events/timeline-emitter.js";
import { acquireEntrypointAdmission } from "../../../../src/backend/storage/admission/bootstrap-admission.js";
import { acquireRuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import type { RuntimeAdmission } from "../../../../src/backend/storage/admission/admission.js";
import { createCredentialStore } from "../../../../src/backend/storage/configuration/credential-store.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { createDashboardBackgroundReader } from "../../../../src/backend/storage/sqlite/dashboard-background-read-worker.js";
import { createLaneActivity } from "../../../../src/backend/storage/sqlite/dashboard-read-lane-close.js";
import { createDashboardReadHost, ReadLaneClosedError, ReadLaneReadError } from "../../../../src/backend/storage/sqlite/dashboard-read-host.js";
import { prepareReadLaneStart } from "../../../../src/backend/storage/sqlite/read-lane-admission.js";
import { ConfigSnapshotIdSchema, LOCAL_OPERATOR_ACTOR_ID } from "../../../../src/rules/identity/ids.js";
import { systemClock } from "../../../../src/rules/time/clock.js";
import { buildBackend } from "../../../../scripts/build/backend.js";
import { importProfileLibrary } from "../../../../scripts/profiles/profile-copy.js";
import { CONFIG_SNAPSHOT } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { createBoundProfileFixture, openBoundDatabaseFixture } from "../../../support/helpers/admission-fixture.js";
import { runRecordOf } from "../../../support/helpers/backend/dashboard-harness.js";
import { createBackupFixtures } from "../../../support/helpers/storage/backup-fixtures.js";
import { bindFixtureLogFiles } from "../../../support/helpers/storage/captured-logs.js";

const probe = vi.hoisted(() => ({ preload: "", protocol: undefined as string | undefined, exits: [] as number[], workers: [] as Worker[] }));
vi.mock("node:worker_threads", async importOriginal => {
  const actual = await importOriginal<typeof import("node:worker_threads")>();
  class Worker extends actual.Worker {
    constructor(...args: ConstructorParameters<typeof actual.Worker>) {
      const [entry, options] = args;
      super(entry, probe.preload !== "" && options?.name?.startsWith("relay-dashboard-read-") === true
        ? { ...options, execArgv: [...(String(entry).endsWith(".ts") ? options.execArgv ?? [] : []), "--import", probe.preload] }
        : options);
      if (args[1]?.name?.startsWith("relay-dashboard-read-") === true) {
        probe.workers.push(this);
        this.once("exit", code => { probe.exits.push(code); });
      }
    }
  }
  return { ...actual, Worker, default: { ...actual, Worker } };
});
vi.mock("../../../../src/backend/storage/sqlite/read-lane-admission.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../../../src/backend/storage/sqlite/read-lane-admission.js")>();
  return { ...actual, prepareReadLaneStart: (...args: Parameters<typeof actual.prepareReadLaneStart>) => ({
    ...actual.prepareReadLaneStart(...args), ...(probe.protocol === undefined ? {} : { protocol: probe.protocol }) }) };
});

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  probe.preload = "";
  probe.protocol = undefined;
  probe.exits.length = 0;
  probe.workers.length = 0;
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const COMPOSED_ENTRY = new URL("../../../../src/backend/app/composition/dashboard/read-lane-entry.js", import.meta.url);
const DEFAULT_ENTRY = new URL("../../../../src/backend/storage/sqlite/dashboard-read-lane.js", import.meta.url);
const ENTRIES = [["Relay's lane entry", undefined], ["composition's lane entry", COMPOSED_ENTRY]] as const;
const PROBE_ENTRY = new URL("./dashboard-read-host.worker-probe.js", import.meta.url);
const PROBED_ENTRIES = [["Relay's lane entry", "default"], ["composition's lane entry", "composed"]] as const;
const PROBE_FILES = [".probe-entry", ".probe-writes", ".probe-swap"];
const READ_ONLY_REFUSAL = "attempt to write a readonly database";
const ProbeWriteSchema = z.strictObject({ location: z.string(), refused: z.string().nullable() });

function navigationHost(admission: RuntimeAdmission, database: AuthorityDatabase, entry: URL | undefined) {
  const lanes = createDashboardReadHost({ admission, database, clock: systemClock, lanes: ["navigation"], ...(entry === undefined ? {} : { entry }) });
  cleanups.push(() => lanes.close());
  return { lanes, reader: createDashboardBackgroundReader(lanes) };
}

async function laneWorld(entry: URL | undefined) {
  const fixture = await openBoundDatabaseFixture("read-lane-worker-protocol");
  cleanups.push(() => fixture.close());
  return { fixture, ...navigationHost(fixture.profile.admission, fixture.database, entry) };
}

async function probedWorld(entry: "default" | "composed") {
  const fixture = await openBoundDatabaseFixture("read-lane-worker-protocol");
  cleanups.push(() => fixture.close());
  writeFileSync(`${fixture.path}.probe-entry`, entry);
  cleanups.push(() => { for (const suffix of PROBE_FILES) rmSync(fixture.path + suffix, { force: true }); });
  return { fixture, ...navigationHost(fixture.profile.admission, fixture.database, PROBE_ENTRY) };
}

const page = (after = 0) => ({ after, limit: 1000, nowMs: systemClock.nowMs() });

function fileFacts(path: string) {
  return ["", "-wal"].map(suffix => {
    const status = statSync(path + suffix, { throwIfNoEntry: false });
    return status === undefined ? null : { size: status.size, mtimeMs: status.mtimeMs, ino: status.ino };
  });
}

it.each(ENTRIES)("refuses a start on the wrong protocol by name through %s, and its reads carry the refusal", async (_name, entry) => {
  probe.protocol = "relay.dashboard-read-lane.v0";
  const { lanes, reader } = await laneWorld(entry);
  await assert.rejects(lanes.ready, /read-lane-protocol-mismatch/u);
  await assert.rejects(reader.read(page()), /read-lane-protocol-mismatch/u);
});

it("serves navigation reads from a worker with a 24 MiB young generation", async () => {
  const { lanes, reader } = await laneWorld(COMPOSED_ENTRY);
  await lanes.ready;
  assert.deepEqual((await reader.read(page())).records, []);
  assert.deepEqual(probe.workers.map(worker => worker.resourceLimits?.maxYoungGenerationSizeMb), [24]);
});

it.each(ENTRIES)("serves reads through %s without changing the store's files while another connection holds the write lock", async (_name, entry) => {
  const { fixture, lanes, reader } = await laneWorld(entry);
  await lanes.ready;
  await reader.read(page());
  const writer = new DatabaseSync(fixture.path);
  cleanups.push(() => { writer.close(); });
  writer.exec("BEGIN IMMEDIATE");
  const before = fileFacts(fixture.path);
  assert.deepEqual((await reader.read(page())).records, []);
  assert.deepEqual(fileFacts(fixture.path), before);
  writer.exec("ROLLBACK");
});

(process.platform === "win32" ? it.skip : it).each(ENTRIES)("refuses a reply from %s at the host once the store is replaced, and serves again once it returns", async (_name, entry) => {
  const { fixture, lanes, reader } = await laneWorld(entry);
  await lanes.ready;
  await reader.read(page());
  const held = `${fixture.path}.held`;
  renameSync(fixture.path, held);
  copyFileSync(held, fixture.path);
  chmodSync(fixture.path, 0o600);
  try {
    await assert.rejects(reader.read(page()), (error: unknown) => error instanceof Error && error.constructor === Error
      && error.message === "profile-database-open-source-changed");
  }
  finally {
    unlinkSync(fixture.path);
    renameSync(held, fixture.path);
  }
  assert.deepEqual((await reader.read(page())).records, []);
});

it.each(PROBED_ENTRIES)("opens the store handles %s reads through read-only, so a write refuses even with query_only off", async (_name, entry) => {
  const { fixture, lanes, reader } = await probedWorld(entry);
  await lanes.ready;
  await reader.read(page());
  const writes = readFileSync(`${fixture.path}.probe-writes`, "utf8").trim().split("\n").map(line => ProbeWriteSchema.parse(JSON.parse(line)));
  assert.ok(writes.some(write => [fixture.path, realpathSync(fixture.path)].includes(write.location)));
  assert.deepEqual(writes.map(write => write.refused), writes.map(() => READ_ONLY_REFUSAL));
});

(process.platform === "win32" ? it.skip : it).each(PROBED_ENTRIES)("refuses a read inside the worker on %s when only the worker sees the store replaced, and serves again once it returns", async (_name, entry) => {
  const { fixture, lanes, reader } = await probedWorld(entry);
  await lanes.ready;
  await reader.read(page());
  writeFileSync(`${fixture.path}.probe-swap`, "");
  try {
    await assert.rejects(reader.read(page()), (error: unknown) => error instanceof ReadLaneReadError
      && error.message === "profile-database-open-source-changed");
  } finally { unlinkSync(`${fixture.path}.probe-swap`); }
  assert.deepEqual((await reader.read(page())).records, []);
});

(process.platform === "win32" ? it.skip : it).each(ENTRIES)("refuses a start in the worker on %s when the store was replaced after the host prepared it", async (_name, entry) => {
  const fixture = await openBoundDatabaseFixture("read-lane-worker-protocol");
  cleanups.push(() => fixture.close());
  const start = prepareReadLaneStart(fixture.profile.admission, fixture.database, "navigation");
  const held = `${fixture.path}.held`;
  renameSync(fixture.path, held);
  copyFileSync(held, fixture.path);
  chmodSync(fixture.path, 0o600);
  try {
    const worker = new Worker(entry ?? DEFAULT_ENTRY, { workerData: { start, gate: new Int32Array(new SharedArrayBuffer(4)), activity: createLaneActivity(), clock: "host" },
      execArgv: workerExecArgv(), env: workerBootstrapEnvironment() });
    const failure = await new Promise<unknown>(resolve => worker.once("error", resolve));
    assert.ok(failure instanceof Error);
    assert.equal(failure.message, "profile-database-open-source-changed");
  } finally {
    unlinkSync(fixture.path);
    renameSync(held, fixture.path);
  }
});

it.each(ENTRIES)("reports one boot and no restart through %s, then closes its lane gracefully and refuses reads after", async (_name, entry) => {
  const { lanes, reader } = await laneWorld(entry);
  await lanes.ready;
  await reader.read(page());
  const status = lanes.status();
  assert.equal(status.bootMs.length, 1);
  assert.equal(status.restarts, 0);
  assert.equal(status.retryPending, false);
  const forced: Error[] = [];
  await lanes.close(error => { forced.push(error); });
  assert.deepEqual(forced, []);
  assert.deepEqual(probe.exits, [0]);
  await assert.rejects(reader.read(page()), ReadLaneClosedError);
});

async function archivedProfile() {
  const { openCurrentWorld, takeBackup } = createBackupFixtures(cleanups, systemClock);
  const source = await openCurrentWorld();
  const destination = await createBoundProfileFixture();
  cleanups.push(() => destination.close());
  const configSnapshotId = ConfigSnapshotIdSchema.parse(randomUUID());
  source.database.authority.runtimeConfig.initialize({ ...CONFIG_SNAPSHOT, configSnapshotId });
  const archivedRun = runRecordOf({ seed: 862, enqueuedAt: systemClock.now().toISOString() });
  archivedRun.envelope.configSnapshotId = configSnapshotId;
  source.database.authority.runs.enqueue(archivedRun);
  {
    using _logs = bindFixtureLogFiles(source.database, { path: source.authorityPath, stateRoot: source.stateRoot, admission: source.admission });
    createTimelineEmitter({ repository: source.database.authority.timelineEvents, clock: systemClock }).emit(
      runQueuedSpanEvent({ run: archivedRun, actorId: LOCAL_OPERATOR_ACTOR_ID, title: "Archived before copy" }));
    createNoteTimelineWriter({ repository: source.database.authority.timelineEvents, clock: systemClock }).emitNote({ workflow: "person-lookup",
      address: { workerId: "worker-1", spanPath: "worker-1" }, level: "step", message: "archived note" });
  }
  await takeBackup(source);
  const binding = destination.admission.profileBinding;
  await destination.closeController();
  const lock = await acquireRuntimeLifetimeLock(0);
  cleanups.push(() => lock.close());
  const imported = await importProfileLibrary({ sourceWorkspace: source.workspace, targetWorkspace: destination.workspace,
    sourceProfile: source.admission.profileBinding.profileId }, lock);
  assert.ok(imported.history.timeline_events > 0);
  const machine = acquireEntrypointAdmission(destination.workspace, "exclusive", lock);
  cleanups.push(() => { machine.release(); });
  const admission = machine.profiles.admitProfile(binding.profileId);
  cleanups.push(() => { admission.release(); });
  const database = AuthorityDatabase.open(admission, { path: destination.path, busyTimeoutMs: 250, migrationOwner: "read-lane-worker-protocol" },
    systemClock, undefined, undefined, undefined, createCredentialStore({ admission, stateRoot: admission.stateRoot }));
  cleanups.push(() => { database.close(); });
  if (database.authority.runtimeConfig.get() === undefined) database.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
  const nativeRun = runRecordOf({ seed: 861, enqueuedAt: systemClock.now().toISOString() });
  database.authority.runs.enqueue(nativeRun);
  createTimelineEmitter({ repository: database.authority.timelineEvents, clock: systemClock }).emit(
    runQueuedSpanEvent({ run: nativeRun, actorId: LOCAL_OPERATOR_ACTOR_ID, title: "Native after copy" }));
  const history = database.history.dashboardHistory();
  return { admission, database, offset: history.history.timelineCursorOffset(),
    expected: history.authority.timelineEvents.page({ after: 0, limit: 1000 }) };
}

it.each(ENTRIES)("reads a profile copy's history archive through %s below the host's cursor offset and native rows above it", async (_name, entry) => {
  const { admission, database, offset, expected } = await archivedProfile();
  assert.ok(offset > 0);
  const { reader } = navigationHost(admission, database, entry);
  const served = await reader.read(page());
  assert.deepEqual(served.records, JSON.parse(JSON.stringify(expected)));
  assert.ok(served.records.some(record => record.cursor <= offset));
  assert.ok(served.records.some(record => record.cursor > offset));
  assert.deepEqual((await reader.read(page(offset))).records.map(record => record.cursor), expected.filter(record => record.cursor > offset).map(record => record.cursor));
});

const bootProbe = `
  import { workerData } from "node:worker_threads";
  import { writeFileSync } from "node:fs";
  const { activity, start } = workerData;
  const store = Atomics.store;
  Atomics.store = (array, index, value) => {
    const result = store(array, index, value);
    if (array.buffer === activity.buffer) {
      const first = performance.now();
      Atomics.store = store;
      const loaded = performance.getEntriesByName("lane-modules-loaded")[0].startTime;
      writeFileSync(start.path + "." + start.lane + ".boot", JSON.stringify({
        moduleMs: loaded - entered, restMs: first - loaded, totalMs: first - entered
      }));
    }
    return result;
  };
  const entered = performance.now();
`;

it.each(["source", "bundle"])("records the first activity of both parallel read lanes from %s", async mode => {
  const fixture = await openBoundDatabaseFixture("read-lane-worker-protocol");
  cleanups.push(() => fixture.close());
  fixture.database.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
  const output = join("node_modules", ".cache", "relay", randomUUID());
  cleanups.push(() => { rmSync(output, { recursive: true, force: true }); });
  const entry = mode === "bundle" ? pathToFileURL(join(output, await buildBackend(output), "dashboard-read-lane.js")) : undefined;
  probe.preload = "data:text/javascript," + encodeURIComponent(bootProbe);
  const lanes = createDashboardReadHost({ admission: fixture.profile.admission, database: fixture.database,
    clock: systemClock, lanes: ["navigation", "model"], start: "parallel", ...(entry === undefined ? {} : { entry }) });
  cleanups.push(() => lanes.close());
  await lanes.ready;
  assert.deepEqual((await createDashboardBackgroundReader(lanes).read(page())).records, []);
  await lanes.close();
  assert.equal(lanes.status().restarts, 0);
  for (const lane of ["navigation", "model"]) {
    const path = fixture.path + "." + lane + ".boot";
    cleanups.push(() => { rmSync(path, { force: true }); });
    const sample = z.strictObject({ moduleMs: z.number(), restMs: z.number(), totalMs: z.number() }).parse(JSON.parse(readFileSync(path, "utf8")));
    process.stdout.write(`lane-boot ${mode} ${lane} ${JSON.stringify(sample)}\n`);
  }
});
