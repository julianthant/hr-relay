import { afterAll, afterEach, describe, it, vi } from "vitest";
import { runningWorkerView } from "../../../../support/helpers/backend/fake-worker-port.js";
import assert from "node:assert/strict";
import { BackfillGapObservationSchema } from "../../../../../src/backend/runs/notifications/backfill-gap.js";
import { createDashboardStreamHub,type DashboardStreamHub } from "../../../../../src/backend/transports/http/subscriptions/dashboard-stream.js";
import { createDashboardClient } from "../../../../../src/dashboard/client/index.js";
import { createTimelineEmitter } from "../../../../../src/backend/storage/events/timeline-emitter.js";
import { RunRecordSchema } from "../../../../../src/models/run/record.js";
import { WorkerBrowserObservationSchema } from "../../../../../src/models/run/worker-control.js";
import type { DashboardDayWire } from "../../../../../src/models/dashboard/projection.js";
import { notificationWireOf } from "../../../../../src/models/dashboard/notification-wire.js";
import type { DashboardStreamEnvelope } from "../../../../../src/models/dashboard/subscription.js";
import { claimEventOf, claimRunOf, DAY, makeWorld, queuedEventOf, runRecordOf, taskEventsOf, uuidOf } from "../../../../support/helpers/backend/dashboard-harness.js";
import {
  admitOwnedWorker, applyEnvelope, disposeReplayResources, drain, gapNotification, harness, hubs,
  observedGapHarness, profileFixtures, VALIDATING_BACKFILL_GAPS, worlds,
} from "./dashboard-stream.replay-harness.js";

afterAll(() => profileFixtures.close());
afterEach(disposeReplayResources);

describe("dashboard stream hub", () => {
  it("delivers a buffered multi-run timeline page to the real client without a reconnect or dropped row", async () => {
    const { w, hub } = await harness();
    queuedEventOf(w, { seed: 1 }); queuedEventOf(w, { seed: 2 });
    claimRunOf(w, 1); claimRunOf(w, 2);
    const connection = await hub.connect({ day: DAY });
    const days: DashboardDayWire[] = [];
    let output: ReadableStreamDefaultController<Uint8Array> | undefined;
    let fetches = 0, reconnects = 0;
    const send = (envelopes: readonly DashboardStreamEnvelope[]) => {
      assert.ok(output);
      for (const envelope of envelopes) output.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(envelope)}\n\n`));
    };
    const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async () => {
      fetches++;
      return new Response(new ReadableStream<Uint8Array>({ start(controller) { output = controller; send(connection.initial); } }),
        { headers: { "content-type": "text/event-stream" } });
    } });
    const subscription = client.subscribeDay({ day: DAY, onDay: day => days.push(day), onState: () => {},
      schedule: () => { reconnects++; return () => {}; } });
    try {
      await vi.waitFor(() => assert.equal(days.length, 1));
      const before = days[0];
      const buffered = { ...w, writer: createTimelineEmitter({ repository: w.timeline, clock: w.clock, pid: 777 }) };
      taskEventsOf(buffered, 1, "searching", "done"); taskEventsOf(buffered, 2, "searching", "done");
      w.projection.ingestFromTimeline(); w.projection.ingestAuthority();
      const live = await drain(connection);
      assert.deepEqual(live.map(envelope => envelope.type), ["snapshot"]);
      send(live);
      await vi.waitFor(() => assert.equal(days.length, 2));
      const current = days.at(-1); assert.ok(current);
      assert.deepEqual(current, JSON.parse(JSON.stringify(w.projection.buildDashboardDayWire(DAY))));
      assert.equal(Number(current.snapshotCursor.slice(3)), Number(before.snapshotCursor.slice(3)) + 1, "four folded events, one envelope, one cursor");
      for (const seed of [1, 2]) {
        assert.equal(w.projection.runFold(uuidOf(seed))?.taskSpans.at(-1)?.outcome, "done");
        assert.notDeepEqual(current.queueSurfaces.find(row => row.runId === uuidOf(seed))?.pipeline,
          before.queueSurfaces.find(row => row.runId === uuidOf(seed))?.pipeline);
      }
      assert.equal(reconnects, 0); assert.equal(fetches, 1);
    } finally { subscription.close(); connection.close(); }
  });
  it("freezes a background snapshot once per subscribed day before delivering it", async () => {
    const { w, hub } = await harness();
    const a = await hub.connect({ day: DAY });
    const b = await hub.connect({ day: DAY });
    const other = await hub.connect({ day: "2026-08-02" });
    const build = vi.spyOn(w.projection, "buildDashboardDayWire");
    const fingerprint = w.projection.descriptorSetHash();
    try {
      await w.projection.pollBackground(async () => ({
        through: 0, cursor: 0, records: [], workers: { fingerprint, next: null, slotWorkflows: [], batchVersions: [], heldDuoLeases: [] },
      }), w.clock.nowMs());
      assert.deepEqual(build.mock.calls, [[DAY], ["2026-08-02"]]);
      const [first, shared, second] = await Promise.all([a.next(), b.next(), other.next()]);
      assert.equal(first, shared);
      assert.ok(first?.type === "snapshot" && second?.type === "snapshot");
      assert.equal(first.cursor, second.cursor);
      assert.equal(first.position, second.position);
      assert.equal(first.cursor, w.projection.cursor());
    } finally {
      build.mockRestore();
      a.close(); b.close(); other.close();
    }
  });

  it("opens with hello -> snapshot -> health and stamps the projection identity", async () => {
    const { w, hub } = await harness();
    queuedEventOf(w, { seed: 1 });
    const connection = await hub.connect({ day: DAY });
    const [hello, snapshot, health] = connection.initial;
    assert.equal(hello.type, "hello");
    if (hello.type !== "hello") assert.fail("expected hello");
    assert.equal(hello.projectionGeneration, w.projection.generation());
    assert.equal(snapshot.type, "snapshot");
    assert.deepEqual(health, { type: "health", state: "live" });
    connection.close();
  });

  it("EXIT: snapshot + any valid live envelope sequence equals a fresh snapshot", async () => {
    const { w, hub } = await harness();
    queuedEventOf(w, { seed: 1 });
    const connection = await hub.connect({ day: DAY });
    let local: DashboardDayWire | undefined;
    for (const envelope of connection.initial) local = applyEnvelope(local, envelope);
    const take = async (): Promise<void> => {
      for (const envelope of await drain(connection)) local = applyEnvelope(local, envelope);
    };

    queuedEventOf(w, { seed: 2 });
    await take();
    claimEventOf(w, 2);
    await take();
    w.authority.put(runRecordOf({
      seed: 2,
      lifecycle: { state: "running", workerId: "person-lookup-worker-1", claimedAt: "2026-08-03T17:00:05.000Z", heartbeatAt: "2026-08-03T17:00:05.000Z" },
      claimGeneration: 1,
      version: 2,
    }));
    taskEventsOf(w, 2, "searching");
    await take();
    taskEventsOf(w, 2, "selecting", "done");
    await take();

    const fresh = w.projection.buildDashboardDayWire(DAY);
    assert.notEqual(local, undefined);
    assert.deepEqual({ ...local, snapshotCursor: "pc:1" }, { ...fresh, snapshotCursor: "pc:1" });
    connection.close();
  });

  it("refreshes a prior-day parent view when its later-day inline child changes", async () => {
    const { w, hub } = await harness();
    queuedEventOf(w, { seed: 71, shape: "operation", enqueuedAt: "2026-08-02T17:00:00.000Z" });
    queuedEventOf(w, { seed: 72, shape: "operation-member", parentSeed: 71 });
    const connection = await hub.connect({ day: "2026-08-02" });
    let local: DashboardDayWire | undefined;
    for (const envelope of connection.initial) local = applyEnvelope(local, envelope);
    assert.equal(local?.queueSurfaces.find(row => row.runId === uuidOf(72))?.status, "queued");
    const child = w.authority.getRun(uuidOf(72)); assert.ok(child);
    w.authority.put(RunRecordSchema.parse({ ...child, version: child.version + 1, claimGeneration: 1,
      lifecycle: { state: "running", workerId: "person-lookup-worker-1", claimedAt: w.clock.now().toISOString(), heartbeatAt: w.clock.now().toISOString() } }));
    claimEventOf(w, 72);
    const updates = await drain(connection);
    assert.ok(updates.some(envelope => envelope.type === "snapshot"));
    for (const envelope of updates) local = applyEnvelope(local, envelope);
    assert.equal(local?.queueSurfaces.find(row => row.runId === uuidOf(72))?.status, "running");
    const fresh = w.projection.buildDashboardDayWire("2026-08-02");
    assert.deepEqual({ ...local, snapshotCursor: "pc:1" }, { ...fresh, snapshotCursor: "pc:1" });
    connection.close();
  });

  it("resnapshots worker cards when a browser session opens", async () => {
    const { w, hub } = await harness(true);
    const { slot, owned } = admitOwnedWorker(w);
    const connection = await hub.connect({ day: DAY });
    const observed: DashboardStreamEnvelope[] = [];
    const workerPath = "worker/person-lookup/person-lookup-worker-1";

    w.writer.emit({
      t: "span.started",
      kind: "worker",
      ts: w.clock.now().toISOString(),
      workflow: "person-lookup",
      workerId: "person-lookup-worker-1",
      spanPath: workerPath,
      name: "person-lookup",
    });
    const runtime = w.database.authority.runtimeConfig.get(); assert.ok(runtime);
    owned.set(slot.workerId, runningWorkerView(slot, { version: 1, browsers: [WorkerBrowserObservationSchema.parse({ workerId: slot.workerId,
      sessionId: uuidOf(50), system: "ucpath", instance: "prod", configFingerprint: runtime.configFingerprint,
      signInFingerprint: runtime.configFingerprint, browserMode: "headless", acceptDownloads: false, exclusive: false,
      health: "unknown", openedAt: w.clock.now().toISOString(), observedAt: w.clock.now().toISOString(), profileRevision: 1 })] }));
    w.projection.reconcileWorkerAuthority();
    w.writer.emit({
      t: "span.started",
      kind: "browser",
      ts: w.clock.now().toISOString(),
      workflow: "person-lookup",
      workerId: "person-lookup-worker-1",
      spanPath: `${workerPath}/browser:ucpath#${uuidOf(50)}`,
      parentSpanPath: workerPath,
      name: "browser-session:ucpath",
      system: "ucpath",
    });

    observed.push(...await drain(connection));
    const latest = observed.filter((envelope) => envelope.type === "snapshot").at(-1);
    assert.ok(latest);
    assert.equal(latest.topic, "dashboard-day");
    if (latest.topic !== "dashboard-day") assert.fail("expected a dashboard-day snapshot");
    assert.deepEqual(latest.payload.workerCards[0]?.browsers, [
      { sessionId: uuidOf(50), system: "ucpath", openedAt: w.clock.now().toISOString(), observation: { state: "present", health: "unknown", instance: "prod", observedAt: w.clock.now().toISOString(),
        browserMode: "headless", configFingerprint: runtime.configFingerprint }, signIn: "unknown" },
    ]);
    connection.close();
  });

  it("resnapshots worker cards when a pool member changes without any span", async () => {
    const { w, hub } = await harness(true);
    const connection = await hub.connect({ day: DAY });
    const observed: DashboardStreamEnvelope[] = [];
    const [initial] = connection.initial.filter((envelope) => envelope.type === "snapshot");
    if (initial?.topic !== "dashboard-day") assert.fail("expected a dashboard-day snapshot");
    assert.deepEqual(initial.payload.workerCards, []);

    admitOwnedWorker(w);
    w.projection.reconcileWorkerAuthority();

    observed.push(...await drain(connection));
    const latest = observed.filter((envelope) => envelope.type === "snapshot").at(-1);
    assert.ok(latest);
    if (latest.topic !== "dashboard-day") assert.fail("expected a dashboard-day snapshot");
    assert.equal(latest.payload.workerCards.length, 1);
    assert.equal(latest.payload.workerCards[0]?.state, "idle");
    assert.deepEqual(latest.payload.workerCards[0]?.browsers, []);
    connection.close();
  });

  it("replays retained changes for a resumable cursor and never re-snapshots", async () => {
    const { w, hub } = await harness();
    queuedEventOf(w, { seed: 1 });
    claimEventOf(w, 1);
    const first = await hub.connect({ day: DAY });
    const cursorAt = w.projection.cursor();
    const generationAt = w.projection.generation();
    first.close();

    const buildDay = vi.spyOn(w.projection, "buildDashboardDayWire");
    const atHead = await hub.connect({
      day: DAY,
      lastEventId: cursorAt,
      lastProjectionGeneration: generationAt,
    });
    assert.deepEqual(atHead.initial.map(({ type }) => type), ["hello", "health", "change"], "at head: only the connection's own cursor-only handoff");
    atHead.close();

    taskEventsOf(w, 1, "searching"); // count-neutral -> retained change
    const resumed = await hub.connect({
      day: DAY,
      lastEventId: cursorAt,
      lastProjectionGeneration: generationAt,
    });
    const types = resumed.initial.map(({ type }) => type);
    assert.deepEqual(types, ["hello", "health", "change", "change"], "the retained change, then the connection's own handoff");
    resumed.close();
    assert.equal(buildDay.mock.calls.length, 0);
  });

  it("reports the exact historical cursor transition when a retained snapshot forces replacement", async () => {
    const { w, hub, observed } = await observedGapHarness();
    queuedEventOf(w, { seed: 1 });
    const heldCursor = w.projection.cursor();
    const heldGeneration = w.projection.generation();
    queuedEventOf(w, { seed: 2 });
    const currentCursor = w.projection.cursor();

    const buildDay = vi.spyOn(w.projection, "buildDashboardDayWire");
    const replaced = await hub.connect({
      day: DAY,
      lastEventId: heldCursor,
      lastProjectionGeneration: heldGeneration,
    });
    assert.deepEqual(replaced.initial.map(({ type }) => type), ["hello", "snapshot", "health"]);
    assert.equal(buildDay.mock.calls.length, 1);
    assert.deepEqual(observed, [{
      kind: "backfill-gap",
      detector: "server-resume",
      reason: "snapshot-boundary",
      topic: "dashboard-day",
      requestedCursor: heldCursor,
      currentCursor,
      projectionGeneration: w.projection.generation(),
    }]);
    replaced.close();

    const current = await hub.connect({
      day: DAY,
      lastEventId: w.projection.cursor(),
      lastProjectionGeneration: w.projection.generation(),
    });
    current.close();
    const future = await hub.connect({
      day: DAY,
      lastEventId: "pc:999999",
      lastProjectionGeneration: w.projection.generation(),
    });
    future.close();
    assert.equal(observed.length, 1, "a current or future cursor is not evidence that history was missed");
  });

  it("resnapshots a cursor from an earlier projection generation without reporting missed history", async () => {
    const { w, hub, observed } = await observedGapHarness();
    queuedEventOf(w, { seed: 1 });
    const heldCursor = w.projection.cursor();
    const heldGeneration = w.projection.generation();

    w.projection.rebuildFromAuthority();
    const replacement = await hub.connect({
      day: DAY,
      lastEventId: heldCursor,
      lastProjectionGeneration: heldGeneration,
    });

    assert.deepEqual(replacement.initial.map(({ type }) => type), ["hello", "snapshot", "health"]);
    assert.deepEqual(observed, []);
    replacement.close();
  });

  it("resnapshots a historical cursor without generation evidence without reporting missed history", async () => {
    const { w, hub, observed } = await observedGapHarness();
    queuedEventOf(w, { seed: 1 });
    const heldCursor = w.projection.cursor();
    queuedEventOf(w, { seed: 2 });

    const replacement = await hub.connect({ day: DAY, lastEventId: heldCursor });

    assert.deepEqual(replacement.initial.map(({ type }) => type), ["hello", "snapshot", "health"]);
    assert.deepEqual(observed, []);
    replacement.close();
  });

  it("never pairs a hello from one generation with a snapshot captured after publish rebuilt projection", async () => {
    const w = await makeWorld({ profileFixture: profileFixtures.create });
    worlds.push(w);
    const hub: DashboardStreamHub = createDashboardStreamHub({
      projection: w.projection,
      backfillGaps: {
        detected: (input: unknown) => {
          const gap = BackfillGapObservationSchema.parse(input);
          w.projection.rebuildFromAuthority();
          return Promise.resolve({ published: false as const, gap });
        },
      },
    });
    hubs.push(hub);
    queuedEventOf(w, { seed: 1 });
    const heldCursor = w.projection.cursor();
    const heldGeneration = w.projection.generation();
    queuedEventOf(w, { seed: 2 });

    const replacement = await hub.connect({
      day: DAY,
      lastEventId: heldCursor,
      lastProjectionGeneration: heldGeneration,
    });
    const hello = replacement.initial.find((entry) => entry.type === "hello");
    const snapshot = replacement.initial.find((entry) => entry.type === "snapshot");
    if (hello?.type !== "hello" || snapshot?.type !== "snapshot" || snapshot.topic !== "dashboard-day") {
      assert.fail("expected one replacement handshake");
    }

    assert.equal(snapshot.payload.projectionGeneration, hello.projectionGeneration);
    assert.equal(Number(snapshot.cursor.slice(3)), Number(hello.cursor.slice(3)) + 1, "the snapshot takes the cursor after the one the greeting read");
    assert.equal(hello.projectionGeneration, w.projection.generation());
    replacement.close();
  });

  it("captures the complete replacement snapshot after durable gap publication without projection movement", async () => {
    const w = await makeWorld({ profileFixture: profileFixtures.create });
    worlds.push(w);
    const counts = { beforePublication: -1, afterPublication: -1 };
    const hub = createDashboardStreamHub({
      projection: w.projection,
      notificationList: { read: () => w.authority.notifications.map(record => notificationWireOf(record, w.clock.nowMs())),
        onChange: () => () => undefined },
      backfillGaps: {
        detected: (input: unknown) => {
          const gap = BackfillGapObservationSchema.parse(input);
          const cursor = w.projection.cursor();
          const generation = w.projection.generation();
          counts.beforePublication = w.authority.notifications.length;
          const notification = gapNotification(w);
          w.authority.notifications.push(notification);
          counts.afterPublication = w.authority.notifications.length;
          assert.equal(w.projection.cursor(), cursor);
          assert.equal(w.projection.generation(), generation);
          return Promise.resolve({
            published: true as const,
            gap,
            report: { notification, durable: "created" as const, delivery: { state: "no-channel" as const } },
          });
        },
      },
    });
    hubs.push(hub);
    queuedEventOf(w, { seed: 1 });
    const heldCursor = w.projection.cursor();
    const heldGeneration = w.projection.generation();
    queuedEventOf(w, { seed: 2 });

    const replacement = await hub.connect({
      day: DAY,
      lastEventId: heldCursor,
      lastProjectionGeneration: heldGeneration,
    });
    const snapshot = replacement.initial.find((entry) => entry.type === "snapshot");
    if (snapshot?.type !== "snapshot" || snapshot.topic !== "dashboard-day") {
      assert.fail("expected one replacement dashboard snapshot");
    }
    const inbox = snapshot.rows.find(row => row.model === "notification-list");
    assert.equal("notifications" in snapshot.payload, false);
    assert.ok(inbox?.value.state === "available");
    assert.deepEqual({
      ...counts,
      servedNotifications: inbox.value.value.length,
      freshNotifications: w.authority.notifications.length,
    }, {
      beforePublication: 0,
      afterPublication: 1,
      servedNotifications: 1,
      freshNotifications: 1,
    });
    replacement.close();
  });

  it("refuses to serve a replacement handshake when durable gap publication fails", async () => {
    const w = await makeWorld({ profileFixture: profileFixtures.create });
    worlds.push(w);
    const hub = createDashboardStreamHub({
      projection: w.projection,
      backfillGaps: {
        detected: () => Promise.reject(new Error("notification authority is unavailable")),
      },
    });
    hubs.push(hub);
    queuedEventOf(w, { seed: 1 });
    const heldCursor = w.projection.cursor();
    const heldGeneration = w.projection.generation();
    queuedEventOf(w, { seed: 2 });

    await assert.rejects(
      hub.connect({
        day: DAY,
        lastEventId: heldCursor,
        lastProjectionGeneration: heldGeneration,
      }),
      /notification authority is unavailable/u,
    );
  });

  it("serves a fresh snapshot for an expired or foreign cursor", async () => {
    const { w, hub } = await harness();
    queuedEventOf(w, { seed: 1 });
    const connection = await hub.connect({
      day: DAY,
      lastEventId: "pc:999999",
      lastProjectionGeneration: w.projection.generation(),
    });
    assert.deepEqual(connection.initial.map(({ type }) => type), ["hello", "snapshot", "health"]);
    connection.close();
  });

  it("broadcasts reset-required when the projection generation changes", async () => {
    const { w, hub } = await harness();
    queuedEventOf(w, { seed: 1 });
    const connection = await hub.connect({ day: DAY });
    w.projection.rebuildFromAuthority();
    const live = await drain(connection);
    assert.deepEqual(live.map(({ type }) => type), ["reset-required"]);
    if (live[0].type !== "reset-required") assert.fail("expected reset-required");
    assert.equal(live[0].reason, "generation-changed");
    connection.close();
  });

  it("replaces an overflowing pending queue with one loud reset-required", async () => {
    const { w, hub } = await harness();
    queuedEventOf(w, { seed: 1 });
    claimEventOf(w, 1);
    const connection = await hub.connect({ day: DAY });
    for (let step = 0; step < 8; step += 1) taskEventsOf(w, 1, `node-${String(step)}`);
    assert.equal(connection.pending, 1, "the overflow collapses to exactly one queued envelope");
    const delivered = await drain(connection);
    assert.deepEqual(delivered.map(({ type }) => type), ["reset-required"]);
    if (delivered[0]?.type !== "reset-required") assert.fail("expected reset-required");
    assert.equal(delivered[0].reason, "cursor-expired");
    assert.equal(delivered[0].cursor, w.projection.cursor(), "the reset names the CURRENT cursor so the client resnapshots from head");
    connection.close();
  });

  it("greets a degraded projection with health degraded instead of a fabricated snapshot", async () => {
    const degradedWorld = await makeWorld({ profileFixture: profileFixtures.create, collectRebuilds: true });
    worlds.push(degradedWorld);
    const degradedHub = createDashboardStreamHub({
      projection: degradedWorld.projection,
      backfillGaps: VALIDATING_BACKFILL_GAPS,
    });
    hubs.push(degradedHub);
    degradedWorld.authority.workerMembers = () => {
      throw new Error("pool unreadable");
    };
    degradedWorld.projection.reconcileWorkerAuthority();
    assert.equal(degradedWorld.projection.health().state, "degraded");
    const connection = await degradedHub.connect({ day: DAY });
    assert.deepEqual(connection.initial.map(({ type }) => type), ["hello", "health"]);
    const health = connection.initial[1];
    if (health.type !== "health") assert.fail("expected health");
    assert.equal(health.state, "degraded");
    connection.close();
  });
  it("hands a live envelope straight to an outstanding next() and never queues past it", async () => {
    const { w, hub } = await harness();
    queuedEventOf(w, { seed: 1 });
    claimEventOf(w, 1);
    const connection = await hub.connect({ day: DAY });
    const waiting = connection.next();
    taskEventsOf(w, 1, "searching");
    const envelope = await waiting;
    assert.equal(envelope?.type, "change");
    assert.equal(connection.pending, 0);
    connection.close();
  });

  it("keeps a consumer that stops asking bounded: N > maxPending publishes leave one reset-required, then nothing", async () => {
    const { w, hub } = await harness();
    queuedEventOf(w, { seed: 1 });
    claimEventOf(w, 1);
    const connection = await hub.connect({ day: DAY });
    taskEventsOf(w, 1, "a");
    taskEventsOf(w, 1, "b");
    assert.equal((await connection.next())?.type, "change");
    assert.equal((await connection.next())?.type, "change");
    for (let step = 0; step < 50; step += 1) taskEventsOf(w, 1, `node-${String(step)}`);
    assert.equal(connection.pending, 1);
    const reset = await connection.next();
    assert.equal(reset?.type, "reset-required");

    assert.equal(connection.pending, 0);
    const resumed = await hub.connect({ day: DAY });
    assert.deepEqual(resumed.initial.map(({ type }) => type), ["hello", "snapshot", "health"]);
    if (resumed.initial[1]?.type !== "snapshot") assert.fail("expected snapshot");
    assert.equal(resumed.initial[1].cursor, w.projection.cursor());
    resumed.close();
    connection.close();
  });

  it("resolves an outstanding next() with undefined when the connection or the hub closes", async () => {
    const { w, hub } = await harness();
    queuedEventOf(w, { seed: 1 });
    const byConnection = await hub.connect({ day: DAY });
    const byHub = await hub.connect({ day: DAY });
    const first = byConnection.next();
    const second = byHub.next();
    byConnection.close();
    assert.equal(await first, undefined);
    assert.equal(hub.subscriberCount(), 1);
    hub.close();
    assert.equal(await second, undefined);
    assert.equal(hub.subscriberCount(), 0);
    assert.equal(await byHub.next(), undefined, "a closed connection answers undefined forever");
  });

  it("refuses a second concurrent next() instead of racing two consumers over one queue", async () => {
    const { w, hub } = await harness();
    queuedEventOf(w, { seed: 1 });
    const connection = await hub.connect({ day: DAY });
    const outstanding = connection.next();
    await assert.rejects(connection.next(), /outstanding next\(\)/u);
    connection.close();
    assert.equal(await outstanding, undefined);
  });

  it("builds one snapshot per distinct day for a count-bearing change, however many subscribers share it", async () => {
    const w = await makeWorld({ profileFixture: profileFixtures.create });
    worlds.push(w);
    const builds: string[] = [];
    const counting = new Proxy(w.projection, {
      get(target, property, receiver) {
        if (property === "requestDashboardDay") {
          return (day: string, request?: Parameters<typeof target.requestDashboardDay>[1]) => {
            builds.push(day);
            return target.requestDashboardDay(day, request);
          };
        }
        const value: unknown = Reflect.get(target, property, receiver);
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
    const hub = createDashboardStreamHub({ projection: counting, maxPending: 4, backfillGaps: VALIDATING_BACKFILL_GAPS });
    hubs.push(hub);
    queuedEventOf(w, { seed: 1 });
    const sameDayA = await hub.connect({ day: DAY });
    const sameDayB = await hub.connect({ day: DAY });
    builds.length = 0;
    queuedEventOf(w, { seed: 2 }); // count-bearing → snapshot for every subscriber
    assert.deepEqual(builds, [DAY]);
    const [a, b] = await Promise.all([drain(sameDayA), drain(sameDayB)]);
    assert.equal(a[0]?.type, "snapshot");
    assert.equal(a[0], b[0], "the shared day is ONE immutable envelope, not two equal ones");
    sameDayA.close();
    sameDayB.close();
  });
});
