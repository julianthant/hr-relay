import assert from "node:assert/strict";
import type { SpawnOptions } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { lstatSync, readdirSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it, vi } from "vitest";
import { z } from "zod";
import { runDevDashboard } from "../../../../../scripts/dev/dashboard.js";
import { everydayHistory } from "../../../../../scripts/seeds/everyday.js";
import { RuntimeLifetimeLock } from "../../../../../src/backend/storage/admission/lifetime-lock.js";
import { withOperationProof } from "../../../../../src/backend/storage/configuration/credential-safe-file.js";
import { createNoteTimelineWriter } from "../../../../../src/backend/storage/events/note-timeline-writer.js";
import { seedPreviewHistory } from "../../../../../src/backend/storage/maintenance/isolated-history-import.js";
import { openLogDatabases } from "../../../../../src/backend/storage/sqlite/profile-local-databases.js";
import { openPreviewReadLane } from "../../../../../src/backend/storage/sqlite/read-lane-admission.js";
import { ActivityPopulationSelectionSchema, ActivityReportSelectionSchema } from "../../../../../src/models/dashboard/activity.js";
import { FrontendBootstrapWireSchema } from "../../../../../src/models/dashboard/bootstrap.js";
import { CalendarWireSchema } from "../../../../../src/models/dashboard/calendar.js";
import { NotificationWireSchema } from "../../../../../src/models/dashboard/notification-wire.js";
import { DashboardEnvironmentSchema } from "../../../../../src/models/dashboard/environment.js";
import { DashboardDayWireSchema } from "../../../../../src/models/dashboard/projection.js";
import { RunDetailSectionResponseSchema, RunDetailWireSchema, RunLogSearchResponseSchema } from "../../../../../src/models/dashboard/run-detail.js";
import { CrossDateSearchPageSchema } from "../../../../../src/models/dashboard/search.js";
import { searchPartitionDay } from "../../../../../src/models/dashboard/search-calendar.js";
import { TimelineAppendSchema } from "../../../../../src/models/events/timeline.js";
import { NotificationRecordSchema } from "../../../../../src/models/notifications/notifications.js";
import { PreflightReadinessWireSchema } from "../../../../../src/models/preflight/preflight-contract.js";
import { PublicProfileStateSchema } from "../../../../../src/models/profiles/public-profile.js";
import { capturedInstantClock } from "../../../../../src/rules/time/clock.js";
import { FingerprintSchema, NotificationIdSchema } from "../../../../../src/rules/identity/ids.js";
import { CONFIG_SNAPSHOT } from "../../../../support/fixtures/phase1c-contract-fixtures.js";
import { AuthorityDatabase, createBoundProfileFixture } from "../../../../support/helpers/admission-fixture.js";
import { runRecordOf, uuidOf } from "../../../../support/helpers/backend/dashboard-harness.js";
import { personLookupDescriptor } from "../../../../support/helpers/registered-workflows.js";

const inspectSeed = vi.hoisted(() => ({ enabled: false }));

vi.mock("node:child_process", async importOriginal => {
  const child = await importOriginal<typeof import("node:child_process")>();
  const sqliteProbe = `
    import assert from "node:assert/strict";
    import { basename } from "node:path";
    import sqlite, { DatabaseSync as NativeDatabaseSync, StatementSync } from "node:sqlite";
    import { fileURLToPath } from "node:url";
    export * from "node:sqlite";
    const tracked = new Set(["state.db", "timeline.db", "imported-history.sqlite"]);
    const opened = new Set();
    let attached = false;
    export const DatabaseSync = new Proxy(NativeDatabaseSync, { construct(database, args) {
      const [source, options] = args;
      const name = basename(source instanceof URL ? fileURLToPath(source) : source);
      if (tracked.has(name)) {
        assert.equal(options?.readOnly, true, name);
        opened.add(name);
      }
      return Reflect.construct(database, args);
    } });
    export default { ...sqlite, DatabaseSync };
    const run = StatementSync.prototype.run;
    StatementSync.prototype.run = function (...args) {
      if (/^ATTACH DATABASE/iu.test(this.sourceSQL) && String(args[0]).includes("imported-history.sqlite")) {
        assert.equal(new URL(args[0]).searchParams.get("mode"), "ro");
        attached = true;
      }
      return run.apply(this, args);
    };
    export function assertSeedReads() {
      assert.deepEqual(opened, tracked);
      assert.equal(attached, true);
    }`;
  const sqliteUrl = `data:text/javascript,${encodeURIComponent(sqliteProbe)}`;
  const probe = `
    import { registerHooks } from "node:module";
    const sqliteUrl = ${JSON.stringify(sqliteUrl)};
    const { assertSeedReads } = await import(sqliteUrl);
    registerHooks({ resolve(specifier, context, nextResolve) {
      return specifier === "node:sqlite" && context.parentURL !== sqliteUrl
        ? { url: sqliteUrl, shortCircuit: true }
        : nextResolve(specifier, context);
    } });
    const send = process.send;
    process.send = (...args) => {
      if (args[0]?.type === "hrauto-dashboard-ready") assertSeedReads();
      return Reflect.apply(send, process, args);
    };`;
  const url = `data:text/javascript,${encodeURIComponent(probe)}`;
  return { ...child, spawn(command: string, args: readonly string[], options?: SpawnOptions) {
    const entry = args.at(-1);
    const launch = inspectSeed.enabled && entry?.endsWith("seeded-dashboard.ts") === true
      ? [...args.slice(0, -1), "--import", url, entry] : args;
    return options === undefined ? child.spawn(command, launch) : child.spawn(command, launch, options);
  } };
});

function storeFiles(root: string): Record<string, string> {
  return Object.fromEntries(readdirSync(root, { recursive: true }).map(String).sort().map(name => {
    const path = join(root, name);
    return [name, lstatSync(path).isFile() ? createHash("sha256").update(readFileSync(path)).digest("hex") : "directory"];
  }));
}

async function previewPorts() {
  const locks: RuntimeLifetimeLock[] = [];
  try {
    for (let index = 0; index < 3; index++) locks.push(await RuntimeLifetimeLock.acquire(0));
    const [backend, lifetime, frontend] = locks;
    assert.ok(backend && lifetime && frontend);
    return { backendPort: backend.port, lockPort: lifetime.port, frontendPort: frontend.port };
  } finally { await Promise.all(locks.map(lock => lock.close())); }
}

function seedTimelineNote(fixture: Pick<Awaited<ReturnType<typeof createBoundProfileFixture>>, "path" | "stateRoot">,
  { runId, workflow, attempt, traceId, enqueuedAt }: ReturnType<typeof runRecordOf>["envelope"], message: string): void {
  const log = openLogDatabases(fixture.path, fixture.stateRoot);
  try {
    const notes = createNoteTimelineWriter({ clock: capturedInstantClock(enqueuedAt), repository: {
      append(input) {
        const applied = log.apply([{ kind: "append", record: TimelineAppendSchema.parse(input) }]);
        const note = applied.notes[0];
        assert.ok(note);
        return { state: "inserted", record: note };
      },
    } });
    notes.emitNote({ workflow, address: { runId, traceId, attempt, spanPath: traceId }, level: "step", message });
  } finally { log.close(); }
}

it.skipIf(process.platform === "win32")("refuses a linked timeline database before copying the preview seed", async () => {
  const fixture = await createBoundProfileFixture();
  const source = join(fixture.stateRoot, "timeline.db");
  const saved = join(fixture.stateRoot, "timeline-fixture.db");
  const resources: Array<{ close(): void }> = [];
  try {
    openLogDatabases(fixture.path, fixture.stateRoot).close();
    renameSync(source, saved);
    try {
      symlinkSync(saved, source);
      assert.throws(() => openPreviewReadLane(fixture.admission, resource => resources.push(resource)), /preview-seed-file-unsafe: timeline\.db/u);
    } finally {
      for (const resource of resources.reverse()) resource.close();
      if (lstatSync(source, { throwIfNoEntry: false }) !== undefined) unlinkSync(source);
      renameSync(saved, source);
    }
  } finally { await fixture.close(); }
});

it("serves seeded profile, queue, run detail, shell and notices without making Start eligible", async () => {
  const fixture = await createBoundProfileFixture();
  const signals = new EventEmitter();
  let stopped: Promise<number> | undefined;
  try {
    const now = new Date();
    const run = runRecordOf({ seed: 4279, descriptor: personLookupDescriptor, enqueuedAt: now.toISOString() });
    const { runId } = run.envelope;
    const notificationId = uuidOf(4280);
    const fixtureNotice = NotificationRecordSchema.parse({ notificationId, actorId: "local-operator", dedupeFingerprint: "e".repeat(64),
      trigger: "backfill-gap", channel: "ping", status: "unread", snooze: { state: "not-snoozed" },
      title: "Fixture notice", summary: "Fixture timeline gap", links: [], count: 1, version: 1,
      lastSeenAt: now.toISOString(), createdAt: now.toISOString(), updatedAt: now.toISOString() });
    const database = AuthorityDatabase.open({ path: fixture.path, busyTimeoutMs: 500, migrationOwner: "preview-fixture" });
    try {
      database.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
      database.authority.runs.enqueue(run);
      database.authority.notifications.create(fixtureNotice);
    } finally { database.close(); }
    const nativeNote = "Preview fixture retained note";
    seedTimelineNote(fixture, run.envelope, nativeNote);
    const { profileId } = fixture.admission.profileBinding;
    writeFileSync(join(fixture.workspace, ".relay-seeded-store"), "everyday", { mode: 0o600 });
    const earlier = new Date(now.getTime() - 86_400_000);
    const scenario = everydayHistory(earlier, profileId);
    const archiveNoticeId = NotificationIdSchema.parse(uuidOf(4281));
    const plan = scenario.build([]);
    const [sample, untimed] = plan.runs.filter(({ run }) => run.envelope.workflow === "person-lookup" && run.lifecycle.state === "terminal"
      && run.lifecycle.outcome === "done" && run.sessionId === undefined);
    assert.ok(sample && untimed);
    const unmeasured = { ...untimed, events: untimed.events.filter(event => event.t !== "span.ended" || event.kind !== "run") };
    await withOperationProof(() => seedPreviewHistory(fixture.admission, fixture.workspace, { fromDay: scenario.fromDay,
      build: () => ({ runs: [sample, unmeasured], batches: [], sessions: [], notifications: [{ ...fixtureNotice,
        notificationId: archiveNoticeId, title: "Synthetic preview notice", dedupeFingerprint: FingerprintSchema.parse("f".repeat(64)) }],
        readOnlyWorkflows: plan.readOnlyWorkflows }) }));
    const archiveId = sample.run.envelope.runId;
    const archiveDay = searchPartitionDay(new Date(sample.run.envelope.enqueuedAt));
    await fixture.closeController();
    const before = storeFiles(fixture.stateRoot);
    const ports = await previewPorts();
    inspectSeed.enabled = true;
    try {
      stopped = runDevDashboard({ seeded: { storeDirectory: fixture.workspace, ...ports }, signals,
        webArgs: ["-e", "setInterval(() => {}, 60_000)"] });
    } finally { inspectSeed.enabled = false; }
    const base = `http://127.0.0.1:${ports.backendPort}/api/v1`;
    const read = async (path: string) => {
      const response = await fetch(base + path);
      assert.equal(response.status, 200, path);
      return await response.json() as unknown;
    };
    const profile = PublicProfileStateSchema.parse(await vi.waitFor(() => read("/profile/state"), { timeout: 15_000 }));
    assert.equal(profile.state, "active");
    assert.equal(profile.profileId, profileId);
    assert.ok(profile.account);
    assert.equal(profile.account.name, "Fixture Example");
    assert.deepEqual(DashboardEnvironmentSchema.parse(await read("/environment")), { kind: "installed", profile: "development", scenario: "everyday" });
    const bootstrap = FrontendBootstrapWireSchema.parse(await read("/bootstrap"));
    assert.equal(bootstrap.actor.label, "Fixture Example");
    assert.equal(bootstrap.preflight, undefined, "a read-only preview has no observed installation checks");
    const queue = DashboardDayWireSchema.parse(await read(`/dashboard?day=${searchPartitionDay(now)}`));
    assert.deepEqual(queue.queueSurfaces.map(row => row.runId), [runId]);
    const detail = RunDetailWireSchema.parse(await read(`/runs/${runId}`));
    assert.equal(detail.runId, runId);
    const archivedQueue = DashboardDayWireSchema.parse(await read(`/dashboard?day=${archiveDay}`));
    assert.ok(archivedQueue.queueSurfaces.some(row => row.runId === archiveId));
    const archivedDetail = RunDetailWireSchema.parse(await read(`/runs/${archiveId}`));
    assert.equal(archivedDetail.runId, archiveId);
    const archivedLogs = RunDetailSectionResponseSchema.parse(await read(`/runs/${archiveId}/logs`));
    assert.equal(archivedLogs.section, "logs");
    assert.ok(archivedLogs.payload.rows?.some(row => row.kind === "observed"));
    const logs = RunDetailSectionResponseSchema.parse(await read(`/runs/${runId}/logs`));
    assert.equal(logs.section, "logs");
    assert.deepEqual(logs.payload.notes.map(note => note.message), [nativeNote]);
    const noteSearch = RunLogSearchResponseSchema.parse(await read(`/runs/${runId}/log-search?q=retained%20note`));
    assert.deepEqual(noteSearch.matchedNoteIds, logs.payload.notes.map(note => note.noteId));
    const search = CrossDateSearchPageSchema.parse(await read(`/search?q=${archiveId}&scope=run`));
    assert.ok(search.results.some(row => row.runId === archiveId));
    const calendar = CalendarWireSchema.parse(await read(`/calendar?month=${archiveDay.slice(0, 7)}&day=${archiveDay}`));
    assert.ok(calendar.monthCounts.some(row => row.day === archiveDay));
    const day = searchPartitionDay(now);
    ActivityReportSelectionSchema.parse(await read(`/reports/activity?from=${day}&to=${day}`));
    ActivityPopulationSelectionSchema.parse(await read(`/reports/activity/population?from=${day}&to=${day}`));
    const population = ActivityPopulationSelectionSchema.parse(await read(`/reports/activity/population?from=${archiveDay}&to=${archiveDay}`));
    assert.notEqual(population.population.find(row => row.runId === archiveId)?.durationMs ?? null, null, "retained timing measures the archived run");
    const untimedDay = searchPartitionDay(new Date(untimed.run.envelope.enqueuedAt));
    const untimedPopulation = ActivityPopulationSelectionSchema.parse(await read(`/reports/activity/population?from=${untimedDay}&to=${untimedDay}`));
    assert.equal(untimedPopulation.population.find(row => row.runId === untimed.run.envelope.runId)?.durationMs, null,
      "a terminal run without retained timing stays unmeasured");
    const notifications = z.array(NotificationWireSchema).parse(await read("/notifications"));
    assert.deepEqual(new Set(notifications.map(notice => notice.notificationId)), new Set([archiveNoticeId, notificationId]));
    const selection = encodeURIComponent(JSON.stringify({ workflowId: "person-lookup" }));
    const preflight = PreflightReadinessWireSchema.parse(await read(`/preflight?selection=${selection}`));
    assert.deepEqual(preflight, { state: "unavailable", code: "PREFLIGHT_SAMPLE_READ_ONLY",
      reason: "This sample dashboard is read-only. Open an installed Relay profile to check readiness and start a run." });
    for (const path of ["/start-plans", "/commands", "/preflight/rerun", "/profile/sign-in"]) {
      assert.equal((await fetch(base + path, { method: "POST" })).status, 404, path);
    }
    assert.deepEqual(storeFiles(fixture.stateRoot), before);
    signals.emit("SIGTERM");
    assert.equal(await stopped, 0);
    assert.deepEqual(storeFiles(fixture.stateRoot), before);
  } finally {
    signals.emit("SIGTERM");
    await stopped;
    await fixture.close();
  }
});
