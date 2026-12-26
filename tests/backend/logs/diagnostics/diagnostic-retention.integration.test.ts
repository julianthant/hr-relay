import { startDashboardHttpServer } from "../../../../src/backend/transports/http/http-server.js";
import { CONFIG_SNAPSHOT } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../src/rules/identity/ids.js";
import { personLookupQueuedRun } from "../../../support/helpers/phase1f-executor-harness.js";
import { RunRecordService } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, it, vi } from "vitest";
import { composeDashboardTimeline } from "../../../../src/backend/app/composition/dashboard/timeline.js";
import { composeDashboardRuntime } from "../../../../src/backend/app/composition/dashboard/compose.js";
import { composeProfileRuntime } from "../../../../src/backend/app/composition/profile-runtime.js";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import type { StartupCleanup } from "../../../../src/backend/app/composition/dashboard/runtime-contracts.js";
import { createDebugEventWriter } from "../../../../src/backend/logs/debug-events.js";
import { createNoteTimelineWriter } from "../../../../src/backend/storage/events/note-timeline-writer.js";
import { createDiagnosticCaptureService } from "../../../../src/backend/logs/diagnostics/diagnostic-capture.js";
import { operatorRequestedCapture } from "../../../../src/backend/logs/diagnostics/run-diagnostic-capture.js";
import * as artifactsModule from "../../../../src/backend/storage/artifacts/content-addressed-artifact-writer.js";
import type { DiagnosticBundle } from "../../../../src/models/trust/diagnostic.js";
import { lifecycleCommandId } from "../../../../src/rules/identity/identifiers.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { healthyRuntimePreflightRunners } from "../../../support/fixtures/preflight-seams.js";
import { createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";
import { trustWorld } from "../../../support/helpers/backend/trust-authority-fixture.js";
import { captureLogs } from "../../../support/helpers/storage/captured-logs.js";

const DAY_MS = 86_400_000;
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

type TrustFixture = Awaited<ReturnType<typeof trustWorld>>;

async function captures(fixture: { database: TrustFixture["database"]; profile: Pick<TrustFixture["profile"], "admission">;
  world: Pick<TrustFixture["world"], "clock"> }) {
  const artifacts = artifactsModule.createContentAddressedArtifactWriter({ admission: fixture.profile.admission });
  await artifacts.ready;
  const service = createDiagnosticCaptureService({ authority: fixture.database.authority,
    artifacts, clock: fixture.world.clock, ids: { uuid: randomUUID } });
  const request = (runId: string, text: string) => ({ service, runId,
    configFingerprint: "a".repeat(64), descriptorFingerprint: "b".repeat(64), fields: [],
    attachments: [{ kind: "console-summary" as const, mediaType: "application/json", sensitivity: "redacted" as const,
      bytes: Buffer.from(text) }] });
  return { service, request, path(bundle: DiagnosticBundle) {
    const attachment = bundle.attachments[0];
    assert.ok(attachment);
    return join(fixture.profile.admission.artifactRoot, `${attachment.digest}.artifact`);
  } };
}

async function startTimeline(fixture: Awaited<ReturnType<typeof trustWorld>>, firstResponse?: Promise<void>) {
  const startupCleanups: StartupCleanup[] = [];
  const loggingRepository = fixture.database.authority.timelineEvents;
  const clock = fixture.world.clock;
  const runtime = await composeDashboardTimeline({ database: fixture.database, clock, loggingRepository,
    projection: fixture.world.projection, startupCleanups, ...(firstResponse && { firstResponse }), admission: fixture.profile.admission,
    lifecycle: fixture.service, debugEvents: createDebugEventWriter({ repository: loggingRepository, clock, build: "test" }) });
  return { ...runtime, async stop() { for (const cleanup of startupCleanups.reverse()) await cleanup(); } };
}

it("removes expired ordinary diagnostic rows and bytes at dashboard start", async () => {
  const fixture = await trustWorld();
  let timeline: Awaited<ReturnType<typeof startTimeline>> | undefined;
  try {
    const run = fixture.create(820);
    fixture.cancel(run, 821);
    const capture = await captures(fixture);
    const clock = fixture.world.clock;
    const bundle = await operatorRequestedCapture(capture.request(run.envelope.runId, '{"safe":true}'));
    const path = capture.path(bundle);
    assert.equal(existsSync(path), true);
    clock.advanceWall(31 * DAY_MS);

    timeline = await startTimeline(fixture);
    assert.equal(fixture.database.authority.diagnosticBundles.get(bundle.bundleId), undefined);

    assert.equal(existsSync(path), false, "the expired diagnostic file must be removed with its row");
  } finally {
    await timeline?.stop();
    await fixture.dispose();
  }
});

it("keeps rows and files for not-due, pinned, active, shared and pending diagnostics", async () => {
  const fixture = await trustWorld();
  let timeline: Awaited<ReturnType<typeof startTimeline>> | undefined;
  const capture = await captures(fixture);
  let prepared: DiagnosticBundle | undefined;
  try {
    const run = fixture.create(820);
    fixture.cancel(run, 821);
    const active = fixture.create(822);
    const pinned = await operatorRequestedCapture({ ...capture.request(run.envelope.runId, '{"pinned":true}'),
      retention: { kind: "pinned", reason: "write-recovery" } });
    const activeBundle = await operatorRequestedCapture(capture.request(active.envelope.runId, '{"active":true}'));
    const shared = await operatorRequestedCapture(capture.request(run.envelope.runId, '{"shared":true}'));
    const sharedPin = await operatorRequestedCapture({ ...capture.request(run.envelope.runId, '{"shared":true}'),
      retention: { kind: "pinned", reason: "knowledge" } });
    const pending = await operatorRequestedCapture(capture.request(run.envelope.runId, '{"pending":true}'));
    prepared = await capture.service.prepare({ ...capture.request(run.envelope.runId, '{"pending":true}'),
      trigger: "operator-request", requestedBy: "local-operator", retention: { kind: "pinned", reason: "write-recovery" } });
    fixture.world.clock.advanceWall(31 * DAY_MS);
    const notDue = await operatorRequestedCapture(capture.request(run.envelope.runId, '{"recent":true}'));

    timeline = await startTimeline(fixture);

    for (const bundle of [pinned, activeBundle, shared, sharedPin, pending, notDue]) {
      assert.ok(fixture.database.authority.diagnosticBundles.get(bundle.bundleId), `retain row ${bundle.bundleId}`);
      assert.equal(existsSync(capture.path(bundle)), true, `retain file ${bundle.bundleId}`);
    }
  } finally {
    await timeline?.stop();
    if (prepared !== undefined) capture.service.discard(prepared);
    await fixture.dispose();
  }
});

it("sweeps diagnostics and requests log pruning daily on an unref'd timer and clears it on cleanup", async () => {
  const fixture = await trustWorld();
  const logs = captureLogs(fixture.database);
  let timeline: Awaited<ReturnType<typeof startTimeline>> | undefined;
  try {
    const run = fixture.create(820);
    fixture.cancel(run, 821);
    const capture = await captures(fixture);
    const repository = fixture.database.authority.timelineEvents;
    const clock = fixture.world.clock;
    createNoteTimelineWriter({ repository, clock, pid: 1 }).emitNote({ workflow: "person-lookup",
      address: { workerId: fixture.workerId, spanPath: fixture.workerId }, level: "step", message: "daily-timeline" });
    const record = logs.timeline().find(row => row.payload.kind === "note");
    assert.ok(record);
    assert.equal(createDebugEventWriter({ repository, clock, build: "test" })
      .emit({ category: "http", phase: "settled", correlationId: "daily-debug" }).state, "queued");
    const debug = logs.debug()[0];
    assert.ok(debug);
    clock.advanceWall(DAY_MS);
    const bundle = await operatorRequestedCapture(capture.request(run.envelope.runId, '{"daily":true}'));
    clock.advanceWall(29 * DAY_MS);
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    timeline = await startTimeline(fixture);
    clearInterval(timeline.timelineTimer);
    assert.equal(timeline.diagnosticRetentionTimer.hasRef(), false);
    const [startup, ...later] = logs.prunes();
    assert.deepEqual(later, []);
    assert.ok(startup?.kind === "prune" && startup.debugBefore !== undefined && startup.timelineBefore !== undefined);
    assert.ok(startup.debugBefore > debug.retentionDate);
    assert.ok(startup.timelineBefore <= record.retentionDate);
    const queueGeneration = fixture.world.projection.generation();
    clock.advanceWall(DAY_MS - 1);
    vi.advanceTimersByTime(DAY_MS - 1);
    assert.ok(fixture.database.authority.diagnosticBundles.get(bundle.bundleId));
    assert.equal(existsSync(capture.path(bundle)), true);
    assert.equal(logs.prunes().length, 1);

    clock.advanceWall(1);
    vi.advanceTimersByTime(1);
    assert.equal(fixture.database.authority.diagnosticBundles.get(bundle.bundleId), undefined);
    assert.equal(existsSync(capture.path(bundle)), false);
    const daily = logs.prunes()[1];
    assert.equal(logs.prunes().length, 2);
    assert.ok(daily?.kind === "prune" && daily.timelineBefore !== undefined && daily.timelineBefore > record.retentionDate);
    assert.equal(fixture.world.projection.generation(), queueGeneration);
    await timeline.stop();
    assert.equal(vi.getTimerCount(), 0);
  } finally {
    await timeline?.stop();
    vi.useRealTimers();
    await fixture.dispose();
  }
});

it.each(["bytes", "rows"])("records one debug event per failed %s sweep and keeps the timer running", async phase => {
  const fixture = await trustWorld();
  const logs = captureLogs(fixture.database);
  let timeline: Awaited<ReturnType<typeof startTimeline>> | undefined;
  try {
    const run = fixture.create(820);
    fixture.cancel(run, 821);
    const capture = await captures(fixture);
    const bundle = await operatorRequestedCapture(capture.request(run.envelope.runId, '{"retry":true}'));
    fixture.world.clock.advanceWall(31 * DAY_MS);
    const fail = () => { throw new Error("synthetic purge failure"); };
    const fault = phase === "bytes"
      ? vi.spyOn(fixture.database.custody, "sweepOrdinaryDiagnostics").mockImplementation(fail)
      : vi.spyOn(fixture.service, "purge").mockImplementation(fail);
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    timeline = await startTimeline(fixture);
    clearInterval(timeline.timelineTimer);
    const failures = () => logs.debug().filter(record =>
      record.payload.kind === "debug" && record.payload.event.area === "diagnostic-retention");
    assert.equal(failures().length, 1);
    fixture.world.clock.advanceWall(DAY_MS);
    vi.advanceTimersByTime(DAY_MS);
    assert.equal(failures().length, 2);
    assert.ok(fixture.database.authority.diagnosticBundles.get(bundle.bundleId));

    fault.mockRestore();
    fixture.world.clock.advanceWall(DAY_MS);
    vi.advanceTimersByTime(DAY_MS);
    assert.equal(failures().length, 2);
    assert.equal(fixture.database.authority.diagnosticBundles.get(bundle.bundleId), undefined);
    assert.equal(existsSync(capture.path(bundle)), false);
  } finally {
    await timeline?.stop();
    vi.useRealTimers();
    await fixture.dispose();
  }
});

it("clears the retention timer when the composed dashboard shuts down normally", async () => {
  const fixture = await createBoundProfileFixture();
  const clock = manualClock(new Date("2026-10-21T12:00:00.000Z"));
  for (const name of ["package.json", "package-lock.json"]) copyFileSync(name, join(fixture.workspace, name));
  const profile = composeProfileRuntime({ admission: fixture.machine, clock, hostFacts: { primaryDisplay: null } });
  let dashboard: Awaited<ReturnType<typeof composeDashboardRuntime>> | undefined;
  try {
    const active = profile.storage.session.openInstallationPerson({ at: clock.now().toISOString() });
    assert.equal(active.state, "active");
    if (active.state !== "active") throw new Error("synthetic active profile required");
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    dashboard = await composeDashboardRuntime({ lifetimeLock: fixture.lifetime, admission: fixture.machine,
      profile: { runtime: profile, token: active.token }, repoRoot: fixture.workspace, clock,
      isolation: rebuildRuntimeIsolation, backendPortOverride: 0, frontendPortOverride: 0, env: {},
      preflightRunnerFactory: healthyRuntimePreflightRunners });
    assert.ok(vi.getTimerCount() > 0);

    await dashboard.stop();
    dashboard = undefined;

    assert.equal(vi.getTimerCount(), 0);
    clock.advanceWall(DAY_MS);
    vi.advanceTimersByTime(DAY_MS);
  } finally {
    if (dashboard !== undefined) await dashboard.stop();
    vi.useRealTimers();
    await profile.logout.close();
    await fixture.close();
  }
});

it.each([false, true])("yields between expired records and cancels unstarted work on stop (%s)", async stop => {
  const fixture = await trustWorld();
  const { database, world: { clock } } = fixture;
  let timeline: Awaited<ReturnType<typeof startTimeline>> | undefined;
  try {
    const run = fixture.create(850);
    fixture.cancel(run, 851);
    const capture = await captures(fixture);
    const bundles: DiagnosticBundle[] = [];
    for (let index = 0; index < 2; index++) {
      bundles.push(await operatorRequestedCapture(capture.request(run.envelope.runId, JSON.stringify({ index }))));
    }
    bundles.sort((a, b) => a.bundleId < b.bundleId ? -1 : 1);
    clock.advanceWall(DAY_MS);
    const later = await operatorRequestedCapture(capture.request(run.envelope.runId, '{"later":true}'));
    clock.advanceWall(29 * DAY_MS);
    const first = Promise.withResolvers<void>();
    timeline = await startTimeline(fixture, first.promise);
    const sweep = vi.spyOn(database.custody, "sweepOrdinaryDiagnostics");
    const purge = vi.spyOn(fixture.service, "purge");
    const turn = new Promise<void>(resolve => setImmediate(resolve));
    first.resolve();
    await turn;
    assert.equal(sweep.mock.calls.length, 1);
    assert.equal(purge.mock.calls.length, 1);
    for (const [index, bundle] of bundles.entries()) {
      assert.deepEqual(database.authority.diagnosticBundles.get(bundle.bundleId), index < 1 ? undefined : bundle);
      assert.equal(existsSync(capture.path(bundle)), index >= 1);
    }
    clock.advanceWall(DAY_MS);
    if (stop) await timeline.stopTimeline();
    await new Promise<void>(resolve => setImmediate(resolve));
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(sweep.mock.calls.length, stop ? 1 : 2);
    assert.equal(purge.mock.calls.length, stop ? 1 : 2);
    assert.deepEqual(database.authority.diagnosticBundles.get(later.bundleId), later);
  } finally {
    await timeline?.stop();
    await fixture.dispose();
  }
});

it.each(["file", "row"])("reports a %s failure once and journals the next expired record", async phase => {
  const fixture = await trustWorld();
  const { database, world: { clock } } = fixture;
  const logs = captureLogs(database);
  let timeline: Awaited<ReturnType<typeof startTimeline>> | undefined;
  try {
    const run = fixture.create(856);
    fixture.cancel(run, 857);
    const capture = await captures(fixture);
    const failed = await operatorRequestedCapture(capture.request(run.envelope.runId, '{"first":true}'));
    clock.advanceWall(DAY_MS);
    const healthy = await operatorRequestedCapture(capture.request(run.envelope.runId, '{"second":true}'));
    clock.advanceWall(31 * DAY_MS);
    const first = Promise.withResolvers<void>();
    const attempts = vi.spyOn(fixture.service, "purge");
    const fault = () => { throw new Error("synthetic failure"); };
    if (phase === "file") vi.spyOn(artifactsModule, "removeArtifactDeletionFile").mockImplementationOnce(fault);
    else attempts.mockImplementationOnce(fault);
    timeline = await startTimeline(fixture, first.promise);
    const sweep = vi.spyOn(database.custody, "sweepOrdinaryDiagnostics");
    first.resolve();
    await first.promise;
    const result = sweep.mock.results[0];
    assert.ok(result?.type === "return");
    assert.deepEqual(result.value.failed, [failed.bundleId]);
    assert.deepEqual(database.authority.diagnosticBundles.get(healthy.bundleId), healthy);
    await new Promise<void>(resolve => setImmediate(resolve));
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(attempts.mock.calls.length, phase === "file" ? 1 : 2);
    assert.equal(existsSync(capture.path(failed)), phase === "file");
    assert.equal(existsSync(capture.path(healthy)), false);
    assert.equal(logs.debug().filter(row => row.payload.kind === "debug" && row.payload.event.area === "diagnostic-retention").length, 1);
    assert.equal(database.authority.diagnosticBundles.get(failed.bundleId)?.availability?.state, "purged");
    assert.equal(database.authority.diagnosticBundles.get(healthy.bundleId), undefined);
    for (const { bundleId } of [failed, healthy]) {
      const command = lifecycleCommandId("diagnostic-retention", { bundleId, sweptAt: clock.now().toISOString() });
      assert.equal(Boolean(database.authority.lifecycleJournal.getCommand(command)), bundleId === healthy.bundleId);
      assert.equal(Boolean(database.authority.lifecycleJournal.findAuditByCommand(command)), bundleId === healthy.bundleId);
    }
  } finally {
    await timeline?.stop();
    await fixture.dispose();
  }
});

it.each(["500", "SSE", "daily", "stop", "retry"])("runs one composed dashboard sweep after the qualifying response or tick (%s)", async scenario => {
  const fixture = await createBoundProfileFixture();
  const clock = manualClock(new Date("2026-10-21T12:00:00.000Z"));
  for (const name of ["package.json", "package-lock.json"]) copyFileSync(name, join(fixture.workspace, name));
  const open = () => {
    const runtime = composeProfileRuntime({ admission: fixture.machine, clock, hostFacts: { primaryDisplay: null } });
    const active = runtime.storage.session.openInstallationPerson({ at: clock.now().toISOString() });
    assert.ok(active.state === "active");
    const context = runtime.storage.selectedContext(active.token);
    return { runtime, token: active.token, context, sweep: vi.spyOn(context.database.custody, "sweepOrdinaryDiagnostics") };
  };
  let profile = open();
  let dashboard: Awaited<ReturnType<typeof composeDashboardRuntime>> | undefined;
  let finished: (() => void) | undefined;
  const start = () => composeDashboardRuntime({ lifetimeLock: fixture.lifetime, admission: fixture.machine, profile,
    repoRoot: fixture.workspace, clock, isolation: rebuildRuntimeIsolation, backendPortOverride: 0, frontendPortOverride: 0, env: {},
    preflightRunnerFactory: healthyRuntimePreflightRunners, httpServerStarter(input) {
      finished = input.observation?.onResponseFinished;
      const reply = vi.spyOn(input.app, "fetch").mockImplementation(() => new Response("done"));
      if (scenario === "500") reply.mockImplementationOnce(() => new Response("failed", { status: 500 }));
      if (scenario === "SSE") reply.mockImplementationOnce(() => new Response("data: ok\n\n", { headers: { "content-type": "text/event-stream" } }));
      return startDashboardHttpServer(input);
    } });
  const respond = async (status: number) => {
    assert.ok(dashboard);
    const response = await fetch(`http://127.0.0.1:${String(dashboard.port)}/`);
    assert.equal(response.status, status);
    await response.text();
  };
  try {
    const { database, admission } = profile.context;
    database.authority.configSnapshots.insert(CONFIG_SNAPSHOT);
    const { record } = database.authority.runs.enqueue(personLookupQueuedRun({ dryRun: true }));
    const runId = record.envelope.runId;
    database.authority.runStateFacts.admit(runId, { kind: "admitted", actorId: LOCAL_OPERATOR_ACTOR_ID, title: "Retention fixture", subtitle: null });
    const now = clock.now().toISOString();
    const lifecycle = new RunRecordService({ database, clock, ids: { uuid: randomUUID }, publishQueued() {} });
    assert.equal(lifecycle.transition({ commandId: randomUUID(), runId, expectedVersion: record.version,
      lifecycle: { state: "terminal", outcome: "cancelled", endedAt: now } }).state, "applied");
    assert.deepEqual(database.authority.runResults.getSettlement(runId, record.version + 1)?.run.lifecycle,
      { state: "terminal", outcome: "cancelled", endedAt: now });
    const capture = await captures({ database, profile: { admission }, world: { clock } });
    const bundle = await operatorRequestedCapture(capture.request(runId, '{"composed":true}'));
    const path = capture.path(bundle);
    clock.advanceWall(31 * DAY_MS);
    const timers = vi.spyOn(globalThis, "setInterval");
    dashboard = await start();
    assert.equal(profile.sweep.mock.calls.length, 0);
    assert.ok(existsSync(path));
    assert.deepEqual(database.authority.diagnosticBundles.get(bundle.bundleId), bundle);
    if (scenario === "stop") {
      await dashboard.stop();
      dashboard = undefined;
      assert.ok(finished);
      finished();
      await Promise.resolve();
      assert.equal(profile.sweep.mock.calls.length, 0);
      assert.ok(existsSync(path));
      return;
    }
    if (scenario === "daily") {
      const daily = timers.mock.calls.filter(([, delay]) => delay === DAY_MS);
      assert.equal(daily.length, 1);
      const tick = daily[0]?.[0];
      assert.ok(typeof tick === "function");
      clock.advanceWall(DAY_MS);
      tick();
      assert.equal(profile.sweep.mock.calls.length, 1);
    }
    if (scenario === "SSE") {
      await respond(200);
      assert.equal(profile.sweep.mock.calls.length, 0);
      assert.ok(existsSync(path));
    }
    if (scenario === "retry") vi.spyOn(RunRecordService.prototype, "purge").mockImplementationOnce(() => { throw new Error("row fault"); });
    await respond(scenario === "500" ? 500 : 200);
    assert.equal(profile.sweep.mock.calls.length, 1);
    assert.equal(existsSync(path), false);
    const command = lifecycleCommandId("diagnostic-retention", { bundleId: bundle.bundleId, sweptAt: clock.now().toISOString() });
    if (scenario === "retry") {
      assert.equal(database.authority.diagnosticBundles.get(bundle.bundleId)?.availability?.state, "purged");
      assert.equal(database.authority.lifecycleJournal.getCommand(command), undefined);
      await dashboard.stop();
      dashboard = undefined;
      profile = open();
      dashboard = await start();
      assert.equal(profile.context.database.authority.diagnosticBundles.get(bundle.bundleId)?.availability?.state, "purged");
      await respond(200);
    }
    await respond(200);
    assert.equal(profile.sweep.mock.calls.length, 1);
    assert.equal(profile.context.database.authority.diagnosticBundles.get(bundle.bundleId), undefined);
    assert.ok(profile.context.database.authority.lifecycleJournal.getCommand(command));
    assert.ok(profile.context.database.authority.lifecycleJournal.findAuditByCommand(command));
  } finally {
    await dashboard?.stop();
    await profile.runtime.logout.close();
    await fixture.close();
  }
});
