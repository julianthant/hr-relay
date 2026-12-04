import { testProcessImport } from "../../../support/compiled-process.js";
import { default as assert } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID as randomUUID_m0 } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "vitest";
import { createDebugEventWriter } from "../../../../src/backend/logs/debug-events.js";
import { createNoteTimelineWriter } from "../../../../src/backend/storage/events/note-timeline-writer.js";
import { SQLITE_MIGRATIONS } from "../../../../src/backend/storage/sqlite/migrations.js";
import { createTimelineRepository, type LogPruning } from "../../../../src/backend/storage/sqlite/timeline-repository.js";
import type { TimelineAppend } from "../../../../src/models/events/timeline.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { trustWorld } from "../../../support/helpers/backend/trust-authority-fixture.js";
import { resolutionApp, resolutionFixture } from "../../../support/helpers/failure-resolution/fixtures.js";
import { captureLogs } from "../../../support/helpers/storage/captured-logs.js";

{

const AT = new Date("2026-10-10T12:00:00.000Z");
const RUN_ID = randomUUID_m0();
function fixture(path = ":memory:") {
  const database = new DatabaseSync(path, { enableForeignKeyConstraints: false });
  for (const migration of SQLITE_MIGRATIONS) for (const statement of migration.statements) database.exec(statement);
  const logged: TimelineAppend[] = [], pruned: LogPruning[] = [];
  const repository = createTimelineRepository({ database, read: read => read(), assertOwner: () => {},
    publishLog: record => { logged.push(record); }, publishPrune: pruning => { pruned.push(pruning); },
    mutate: work => { const nested = database.isTransaction; database.exec(nested ? "SAVEPOINT logging_fixture" : "BEGIN IMMEDIATE"); try { const result = work(); database.exec(nested ? "RELEASE logging_fixture" : "COMMIT"); return result.result; } catch (error) { database.exec(nested ? "ROLLBACK TO logging_fixture; RELEASE logging_fixture" : "ROLLBACK"); throw error; } } });
  return { database, repository, logged, pruned };
}
/** A run span that `state.db` keeps as run evidence. */
function gateAppend(eventId = randomUUID_m0(), gate = "approval") {
  const ts = AT.toISOString();
  return { schemaVersion: 1, eventId, workflow: "person-lookup", scope: { kind: "run", runId: RUN_ID }, occurredAt: ts, recordedAt: ts,
    retentionDate: "2026-10-10", source: { kind: "native" },
    payload: { kind: "span", event: { t: "gate.opened", ts, workflow: "person-lookup", pid: 1, runId: RUN_ID, attempt: 1,
      traceId: "pl-120000-0001", spanPath: "pl-120000-0001/gate", gate } } };
}
describe("native logging authority", () => {
  it("constructs and reads a read-only repository without initializing write accounting", () => {
    const root = mkdtempSync(join(tmpdir(), "logging-readonly-"));
    const path = join(root, "state.db");
    const seeded = fixture(path);
    const appended = seeded.repository.append(gateAppend());
    if (appended.state !== "inserted") throw new Error("run evidence expected");
    seeded.database.close();
    const before = readFileSync(path);
    const inventory = readdirSync(root).sort();
    const database = new DatabaseSync(path, { readOnly: true });
    try {
      const repository = createTimelineRepository({ database, read: read => read(),
        assertOwner: () => { throw new Error("read-only query attempted owner mutation"); },
        mutate: () => { throw new Error("read-only query attempted mutation"); } });
      assert.deepEqual(repository.page({}), [appended.record]);
      assert.deepEqual(repository.get(appended.record.eventId), appended.record);
      assert.equal(repository.highWaterMark(), appended.record.cursor);
    } finally {
      database.close();
      try {
        assert.deepEqual(readdirSync(root).sort(), inventory);
        assert.deepEqual(readFileSync(path), before);
      } finally { rmSync(root, { recursive: true, force: true }); }
    }
  });
  it("redacts quoted credential payloads and routes before the log writer receives them", () => {
    const { database, repository, logged } = fixture();
    try {
      const message = JSON.stringify({ password: 'NATIVE_PASSWORD_SECRET "quoted"\nsecond line', nested: { cookie: "NATIVE_COOKIE_SECRET", token: ["NATIVE_TOKEN_SECRET"] }, employee: "Ada" });
      const writer = createDebugEventWriter({ repository, clock: manualClock(AT), build: "test" });
      const input = { category: "client", phase: "failed", correlationId: "native-redaction", message,
        stack: `Error ${message}`, route: "/run?unlabelled=NATIVE_ROUTE_SECRET#fragment", pinned: true };
      assert.equal(writer.emit(input).state, "queued");
      assert.equal(writer.emit(input).state, "queued");
      assert.equal(logged.length, 2);
      assert.equal(logged[0].eventId, logged[1].eventId);
      const payload = logged[0].payload; assert.equal(payload.kind, "debug");
      if (payload.kind !== "debug") throw new Error("debug event expected");
      assert.equal(payload.event.route, "/run"); assert.equal(payload.event.pinned, true);
      assert.equal(payload.event.correlationId, "native-redaction"); assert.ok(payload.event.message?.includes("Ada"));
      const stored = JSON.stringify(logged);
      for (const secret of ["NATIVE_PASSWORD_SECRET", "NATIVE_COOKIE_SECRET", "NATIVE_TOKEN_SECRET", "NATIVE_ROUTE_SECRET"]) assert.equal(stored.includes(secret), false, secret);
      assert.deepEqual(repository.page({}), []);
    } finally { database.close(); }
  });
  it("hands strict notes to the log writer with no secrets and keeps them out of state", () => {
    const { database, repository, logged } = fixture();
    try {
      const note = createNoteTimelineWriter({ repository, clock: manualClock(AT), pid: 1 }).emitNote({ workflow: "person-lookup", address: { workerId: "worker-1", spanPath: "worker-1" }, level: "debug", message: "token=CANARY", fields: [
        { key: "password", classification: "secret", transform: "allow", value: "CANARY" },
        { key: "name", classification: "sensitive-hr", transform: "allow", value: "Ada" }] });
      assert.equal(logged.length, 1);
      assert.equal(logged[0].payload.kind, "note"); assert.equal(JSON.stringify(logged).includes("CANARY"), false);
      assert.ok(JSON.stringify(note).includes("Ada"));
      assert.deepEqual(repository.page({}), []);
      assert.equal(repository.append(logged[0]).state, "queued");
    } finally { database.close(); }
  });
  it("caps each ordinary append before mutation and publishes nothing for the refused one", () => {
    const { database, repository, logged } = fixture();
    try {
      const writer = createDebugEventWriter({ repository, clock: manualClock(AT), build: "test" });
      writer.emit({ category: "http", phase: "failed", correlationId: "request-1", message: "ok" });
      const first = logged[0];
      assert.throws(() => repository.append({ ...first, workflow: "person-lookup", scope: { kind: "worker", workerId: "worker-1" }, eventId: crypto.randomUUID(), payload: { kind: "note", note: { workflow: "person-lookup", workerId: "worker-1", spanPath: "worker-1", ts: AT.toISOString(), pid: 1, level: "debug", message: "a".repeat(256 * 1024) } } }), /size-exceeded/u);
      assert.equal(repository.page({}).length, 0);
      assert.equal(logged.length, 1);
    } finally { database.close(); }
  });
  it("keeps a debug write out of state and out of the change log", () => {
    const { database, repository, logged } = fixture();
    try {
      const changes = () => Number(database.prepare("SELECT count(*) AS n FROM authority_changes").get()?.n);
      const before = changes();
      const written = createDebugEventWriter({ repository, clock: manualClock(AT), build: "test" })
        .emit({ category: "http", phase: "failed", correlationId: "debug-only" });
      assert.equal(written.state, "queued");
      assert.equal(Number(database.prepare("SELECT count(*) AS n FROM run_evidence").get()?.n), 0);
      assert.equal(changes(), before);
      assert.equal(repository.highWaterMark(), 0);
      assert.deepEqual(logged.map(record => record.payload.kind), ["debug"]);
    } finally { database.close(); }
  });
  it("wakes no timeline or run reader for a run-scoped debug write", async () => {
    const f = await trustWorld();
    try {
      const run = f.create(830);
      const logs = captureLogs(f.database);
      const timeline = f.database.trackAuthorityTables(["run_evidence"]);
      const runs = f.database.trackAuthorityTables(["runs", "run_results", "run_failures"]);
      const before = { timeline: timeline(), runs: runs(), cursor: f.database.authority.timelineEvents.highWaterMark() };
      createDebugEventWriter({ repository: f.database.authority.timelineEvents, clock: f.world.clock, build: "test" })
        .emit({ category: "worker", phase: "failed", correlationId: "run-scoped" }, { kind: "run", runId: run.envelope.runId }, run.envelope.workflow);
      assert.deepEqual({ timeline: timeline(), runs: runs(), cursor: f.database.authority.timelineEvents.highWaterMark() }, before);
      const [written] = logs.debug();
      assert.ok(written);
      assert.deepEqual(logs.debug().map(record => record.scope), [{ kind: "run", runId: run.envelope.runId }]);
      assert.equal(f.database.authority.timelineEvents.page({ runId: run.envelope.runId }).some(record => record.eventId === written.eventId), false);
    } finally { await f.dispose(); }
  });
  it("keeps the authority and search generations and search state across debug-only commits and prunes", async () => {
    const f = await trustWorld();
    const peer = new DatabaseSync(f.profile.path, { readOnly: true });
    try {
      f.create(831);
      const logs = captureLogs(f.database);
      const state = () => peer.prepare("SELECT authority_generation, search_generation, search_state FROM database_states WHERE id=1").get();
      const before = state();
      const repository = f.database.authority.timelineEvents;
      createDebugEventWriter({ repository, clock: f.world.clock, build: "test" }).emit({ category: "http", phase: "failed", correlationId: "search-still" });
      repository.pruneLogs({ debugBefore: "2999-01-01" });
      assert.equal(logs.debug().length, 1);
      assert.deepEqual(logs.prunes(), [{ kind: "prune", debugBefore: "2999-01-01" }]);
      assert.deepEqual(state(), before);
    } finally { peer.close(); await f.dispose(); }
  });
  it("answers a repeated evidence append as existing and refuses one event ID with other content", () => {
    const { database, repository, logged } = fixture();
    try {
      const evidence = gateAppend();
      assert.equal(repository.append(evidence).state, "inserted");
      assert.equal(repository.append(evidence).state, "existing");
      assert.throws(() => repository.append(gateAppend(evidence.eventId, "other-gate")), /timeline-event-identity-conflict/u);
      assert.equal(Number(database.prepare("SELECT count(*) AS n FROM run_evidence WHERE id=?").get(evidence.eventId)?.n), 1);
      assert.equal(logged.length, 1);
    } finally { database.close(); }
  });
  it("hands a prune to the log writer and removes no run evidence", () => {
    const { database, repository, pruned } = fixture();
    try {
      repository.append(gateAppend());
      const before = repository.page({});
      repository.pruneLogs({ timelineBefore: "2027-01-01", debugBefore: "2026-10-10" });
      repository.pruneLogs({ debugBefore: "2026-10-11" });
      assert.deepEqual(pruned, [{ timelineBefore: "2027-01-01", debugBefore: "2026-10-10" }, { debugBefore: "2026-10-11" }]);
      assert.throws(() => repository.pruneLogs({ timelineBefore: "tomorrow" }));
      assert.deepEqual(repository.page({}), before);
    } finally { database.close(); }
  });
});

describe("loopback debug reporting", () => {
  it("admits strict reports and sanitizes once while rejecting secrets in unknown fields", async () => {
    const f = await resolutionFixture();
    try {
      const app = resolutionApp(f);
      const logs = captureLogs(f.db);
      const send = (body: unknown, origin = "http://localhost") => app.request("http://localhost/api/v1/debug/errors", { method: "POST", headers: { origin, host: "localhost", "content-type": "application/json" }, body: JSON.stringify(body) });
      const report = { reportId: randomUUID_m0(), clientId: "browser-1", release: "test", route: "/", surface: "app",
        code: "INTERNAL_FAILURE", reason: "cause-unavailable", message: "UnknownError", stack: "UnknownError\n    at assets/index-abc.js:1:2" };
      const firstResponse = await send(report); assert.equal(firstResponse.status, 201, await firstResponse.text());
      const rows = logs.debug();
      assert.equal(rows.filter(row => row.payload.kind === "debug" && row.payload.event.category === "client").length, 1);
      assert.equal(JSON.stringify(rows).includes("CANARY"), false);
      assert.equal((await send({ ...report, headers: { authorization: "CANARY" } })).status, 400);
      assert.equal((await send(report, "https://untrusted.test")).status, 403);
      assert.equal((await send({ ...report, message: "a".repeat(65537) })).status, 413);
      for (let i = 0; i < 27; i++) assert.equal((await send({ ...report, reportId: randomUUID_m0() })).status, 201);
      assert.equal((await send(report)).status, 429);
      assert.equal(JSON.stringify(logs.debug()).includes("CANARY"), false);
    } finally { await f.dispose(); }
  });
  it("refuses a closed cause row that carries message text or a private frame", async () => {
    const f = await resolutionFixture();
    try {
      const app = resolutionApp(f);
      const logs = captureLogs(f.db);
      const send = (body: unknown) => app.request("http://localhost/api/v1/debug/errors", { method: "POST", headers: { origin: "http://localhost", host: "localhost", "content-type": "application/json" }, body: JSON.stringify(body) });
      const report = { reportId: randomUUID_m0(), clientId: "browser-1", release: "test", route: "/", surface: "app",
        code: "INTERNAL_FAILURE", reason: "cause-unavailable", message: "UnknownError", stack: "UnknownError\n    at assets/index-abc.js:1:2" };
      assert.equal((await send({ ...report, message: "token=CANARY" })).status, 400);
      assert.equal((await send({ ...report, stack: "UnknownError\n    at /Users/example/record.js:1:2" })).status, 400);
      assert.equal(JSON.stringify(logs.debug()).includes("CANARY"), false);
    } finally { await f.dispose(); }
  });
});
}

{

const probe = String.raw`
  import assert from 'node:assert/strict';
  import { createHash, randomUUID } from 'node:crypto';
  import { resolutionFixture, resolutionCommand } from './tests/support/helpers/failure-resolution/fixtures.ts';
  import { createDebugEventWriter } from './src/backend/logs/debug-events.ts';
  import { captureLogs } from './tests/support/helpers/storage/captured-logs.ts';
  import { AuthorityDatabase } from './tests/support/helpers/synthetic-storage-admission.ts';
  import { localDatePart } from './src/rules/time/clock.ts';
  const [instant, localDay, cutoff] = process.argv.slice(1);
  const f = await resolutionFixture();
  const logs = captureLogs(f.db);
  const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  try {
    f.clock.setWall(new Date(instant));
    assert.equal(localDatePart(f.clock.now()), localDay, 'timezone control');
    AuthorityDatabase.inspectExistingReadOnly(f.path);
    const command = resolutionCommand({ requestedAt: instant });
    assert.equal(f.kernel.execute(command).state, 'applied');
    const resolution = f.db.authority.timelineEvents.page({}).find(row => row.payload.kind === 'failure-resolution');
    assert.ok(resolution);
    createDebugEventWriter({ repository: f.db.authority.timelineEvents, clock: f.clock, build: 'retention-test' }).emit({
      category: 'http', phase: 'settled', correlationId: randomUUID(), code: 'RETENTION_PROOF',
      pinned: false, method: 'GET', route: '/api/v1/storage/doctor', status: 200,
    });
    const [ordinary] = logs.debug();
    assert.ok(ordinary);
    assert.equal(ordinary.retentionDate, localDay, 'ordinary emitter control');
    assert.equal(resolution.retentionDate, localDay, 'resolution uses the same local append day');
    const state = () => hash({ rows: f.db.authority.timelineEvents.page({}), meta: f.db.getMeta(),
      annotation: f.db.authority.failureResolution.read(f.record.runId, f.record.failureId),
      command: f.db.authority.commands.get(command.commandId), audit: f.db.authority.commandAudits.findByCommand(command.commandId) });
    const beforeReplay = state();
    assert.equal(f.kernel.execute(command).state, 'already-applied');
    assert.equal(state(), beforeReplay, 'exact replay changes no authority');
    f.db.authority.timelineEvents.pruneLogs({ timelineBefore: cutoff, debugBefore: cutoff });
    assert.deepEqual(logs.prunes(), [{ kind: 'prune', timelineBefore: cutoff, debugBefore: cutoff }]);
    assert.ok(f.db.authority.timelineEvents.get(resolution.eventId), 'run evidence outlives a log prune');
    const afterPrune = state();
    assert.equal(afterPrune, beforeReplay, 'a log prune changes no authority');
    assert.equal(f.kernel.execute(command).state, 'already-applied');
    assert.equal(state(), afterPrune, 'replay changes no authority after a prune');
    assert.equal(f.db.authority.failureResolution.read(f.record.runId, f.record.failureId)?.resolution.status, 'resolved');
    AuthorityDatabase.inspectExistingReadOnly(f.path);
    const other = AuthorityDatabase.open({ path: f.path, busyTimeoutMs: 250, migrationOwner: 'retention-reopen' }, f.clock);
    try { assert.deepEqual(other.authority.timelineEvents.page({}), f.db.authority.timelineEvents.page({})); }
    finally { other.close(); }
  } finally { await f.dispose(); }
`;

for (const [label, tz, instant, localDay, cutoff] of [
  ["Los Angeles before UTC/local rollover", "America/Los_Angeles", "2026-09-10T02:00:00.000Z", "2026-09-09", "2026-09-10"],
  ["Tokyo after UTC/local rollover", "Asia/Tokyo", "2026-09-09T16:00:00.000Z", "2026-09-10", "2026-09-10"],
  ["UTC control", "UTC", "2026-09-10T02:00:00.000Z", "2026-09-10", "2026-09-11"],
  ["Los Angeles midday control", "America/Los_Angeles", "2026-09-10T19:00:00.000Z", "2026-09-10", "2026-09-11"],
] as const) {
  it(`stamps resolution evidence and log rows with one local day and keeps the evidence through a log prune: ${label}`, () => {
    const child = spawnSync(process.execPath,
      ["--import", testProcessImport(), "--input-type=module", "-e", probe, instant, localDay, cutoff],
      { cwd: process.cwd(), env: { ...process.env, TZ: tz }, encoding: "utf8", timeout: 20_000 });
    assert.equal(child.status, 0, `${child.error?.message ?? ""}${child.stdout}${child.stderr}`);
  });
}
}
