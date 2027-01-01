import { createDashboardStreamHub } from "../../../../../src/backend/transports/http/subscriptions/dashboard-stream.js";
import { createReadModel } from "../../../../../src/backend/storage/sqlite/read-model/read-model.js";
import { notificationReadsOnModel } from "../../../../../src/backend/app/composition/dashboard/notification-sources.js";
import { ERROR_CATALOG } from "../../../../../src/models/failures/error-catalog.js";
import assert from "node:assert/strict";
import { request } from "node:http";
import { Hono } from "hono";
import { afterAll, afterEach, it, vi } from "vitest";
import { z } from "zod";
import { composeModelPublications, composeNotificationRoutes, createHistoryNotificationTarget } from "../../../../../src/backend/app/composition/dashboard/notification-wiring.js";
import { createComposedDashboardReadHost } from "../../../../../src/backend/app/composition/dashboard/runtime-resources.js";
import { RunRecordService } from "../../../../../src/backend/runs/lifecycle/run-record-service.js";
import { createNotificationInbox } from "../../../../../src/backend/runs/notifications/inbox.js";
import { createNotificationObserver } from "../../../../../src/backend/runs/notifications/observation.js";
import { DashboardClientDisconnectedError, startDashboardHttpServer } from "../../../../../src/backend/transports/http/http-server.js";
import type { DashboardApp } from "../../../../../src/backend/transports/http/routes/api-types.js";
import { registerNotificationRoutes } from "../../../../../src/backend/transports/http/routes/notifications.js";
import { NotificationWireSchema } from "../../../../../src/models/dashboard/notification-wire.js";
import { NotificationTargetSchema } from "../../../../../src/models/notifications/notification-target.js";
import { ActorIdSchema } from "../../../../../src/rules/identity/ids.js";
import { createProfileFixtureSet, findProfileFixtureAdmission } from "../../../../support/helpers/admission-fixture.js";
import { DAY, uuidOf } from "../../../../support/helpers/backend/dashboard-harness.js";
import { createRunQueueProjectionTestWorld } from "../../../../support/helpers/backend/run-queue-projection-world.js";
import { personLookupDescriptor } from "../../../../support/helpers/registered-workflows.js";
import { WireErrorSchema } from "../../../../../src/models/dashboard/primitives.js";
import { disposeHttpRouteHarness, harness } from "../../../../support/helpers/backend/http-route-harness.js";

afterEach(disposeHttpRouteHarness);

const notificationReads = {
  snapshot: () => [],
  status: () => ({ state: "ready" as const, pending: 0 }),
  target: () => { throw new Error("unexpected notification target read"); },
};

it("leaves the notification collection route unregistered", async () => {
  const { app } = await harness({ notifications: () => notificationReads });
  assert.equal((await app.request("/api/v1/notifications/collection?operation=read")).status, 404);
});

const profiles = createProfileFixtureSet();
afterAll(() => profiles.close());
const projectionWorld = createRunQueueProjectionTestWorld(profiles.create);
afterEach(projectionWorld.cleanup);

it("serves notification reads and stream refreshes on a lane with the main read connection disabled", async () => {
  const w = await projectionWorld.world();
  const profile = findProfileFixtureAdmission(w.stateRoot);
  assert.ok(profile);
  const { database, clock } = w;
  let seed = 100;
  const ids = { uuid: () => uuidOf(++seed) };
  const lifecycle = new RunRecordService({ database, clock, ids, publishQueued: () => undefined });
  const inbox = createNotificationInbox({ authority: database, clock, ids, actorId: "local-operator" });
  const observer = { ...createNotificationObserver({ inbox, read: () => ({ observations: [], diagnostics: [] }), health: async () => undefined }),
    healthDueAt: () => Infinity };
  const lanes = createComposedDashboardReadHost({ admission: profile, database, clock, lanes: ["navigation", "model"] });
  try {
    const readLanes = { ...lanes, read: vi.fn(() => { throw new Error("unexpected navigation read"); }) };
    const routes = composeNotificationRoutes({ database, clock, lifecycle, descriptors: { resolve: () => personLookupDescriptor },
      notificationObserver: observer,
      notificationTarget: createHistoryNotificationTarget(database, lifecycle, { resolve: () => personLookupDescriptor }), readLanes });
    await inbox.publish({ kind: "storage-degraded", concern: "backup", state: "failed", diagnosticFingerprint: "1".repeat(64) });
    const app: DashboardApp = new Hono();
    app.use("*", async (c, next) => { c.set("requestActorId", ActorIdSchema.parse("local-operator")); await next(); });
    registerNotificationRoutes(app, { notifications: routes });
    const read = async (path: string) => {
      const response = await app.request(path);
      const body: unknown = await response.json();
      assert.equal(response.status, 200, JSON.stringify(body));
      return body;
    };
    const snapshot = vi.spyOn(database, "withAuthorityReadSnapshot").mockImplementation(() => { throw new Error("main-connection read"); });
    try {
      const rows = z.array(NotificationWireSchema).parse(await read("/api/v1/notifications"));
      assert.equal(rows.length, 1);
      const row = rows[0];
      assert.ok(row?.kind === "notification");
      assert.deepEqual(row.context, { state: "storage", concern: "backup" });
      NotificationTargetSchema.parse(await read(`/api/v1/notifications/${row.notificationId}/target`));
      assert.deepEqual(await routes.streamList.read(), rows);
      const changed = vi.fn();
      const stop = routes.streamList.onChange(changed);
      try {
        await routes.pollList();
        assert.equal(changed.mock.calls.length, 0);
      } finally { stop(); }
      assert.equal(snapshot.mock.calls.length, 0);
      assert.equal(readLanes.read.mock.calls.length, 0);
    } finally { snapshot.mockRestore(); }
  } finally { await lanes.close(); }
});

it("serves observation status only through the dashboard stream", async () => {
  const { app } = await harness({ notifications: () => notificationReads });
  assert.equal((await app.request("/api/v1/notifications/status")).status, 404);
});

it.each(["/api/v1/notifications", `/api/v1/notifications/${uuidOf(1)}/target`])(
  "returns a retryable model error when rebuilding exceeds the deadline on %s", async path => {
    const deadline = new AbortController();
    const { readModel, publish } = createReadModel(request => {
      if (request.kind === "model-open") deadline.abort();
    });
    publish({ state: "rebuilding" });
    const { app } = await harness({ notifications: () => ({ ...notificationReads,
      lane: notificationReadsOnModel(readModel) }) });
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    try {
      const response = await app.request(path);
      assert.equal(response.status, 503);
      const code = "DASHBOARD_READ_MODEL_UNAVAILABLE";
      assert.deepEqual(await response.json(), { state: "error", code, message: ERROR_CATALOG[code].text, retryable: true });
    } finally { timeout.mockRestore(); }
  });

it("releases the linked target view when its socket closes and serves the next request", async () => {
  const id = uuidOf(102), key = `notification-target:${id}` as const;
  const path = `/api/v1/notifications/${id}/target`;
  const target = NotificationTargetSchema.parse({ kind: "storage" });
  const pending = Promise.withResolvers<number>(), released = Promise.withResolvers<number>();
  let opens = 0;
  const model = createReadModel(message => {
    if (message.kind === "model-release") {
      assert.equal(message.key, key);
      released.resolve(message.openId);
    }
    if (message.kind !== "model-open") return;
    assert.equal(message.key, key);
    if (++opens === 1) {
      pending.resolve(message.request);
      return;
    }
    model.publish({ state: "live", seq: 1, acknowledged: message.request, removed: [],
      views: [{ key, body: JSON.stringify(target), pinned: false }] });
  });
  const signals: AbortSignal[] = [];
  const { app } = await harness({ notifications: () => ({ ...notificationReads, lane: notificationReadsOnModel({
    ...model.readModel, open(view, signal) {
      signals.push(signal);
      return model.readModel.open(view, signal);
    },
  }) }) });
  const server = await startDashboardHttpServer({ app, port: 0 });
  const client = request({ hostname: "127.0.0.1", port: server.port, path }, response => {
    pending.reject(new Error(`target responded before its model view was released: ${String(response.statusCode)}`));
    response.resume();
  });
  client.once("error", error => pending.reject(error));
  client.end();
  try {
    const openId = await pending.promise;
    assert.equal(signals[0]?.aborted, false);
    client.destroy();
    assert.equal(await released.promise, openId);
    assert.ok(signals[0]?.reason instanceof DashboardClientDisconnectedError);
    const response = await fetch(`http://127.0.0.1:${String(server.port)}${path}`);
    assert.equal(response.status, 200);
    assert.deepEqual(NotificationTargetSchema.parse(await response.json()), target);
    assert.equal(opens, 2);
    assert.notEqual(signals[1], signals[0]);
  } finally {
    client.destroy();
    await server.close();
  }
});

it("distinguishes a model refusal from a plain error with the same message", async () => {
  const code = "DASHBOARD_READ_MODEL_UNAVAILABLE";
  const message = ERROR_CATALOG[code].text;
  const error = new Error(message);
  const { app } = await harness({ notifications: () => ({ ...notificationReads, snapshot: () => { throw error; } }) });
  const response = await app.request("/api/v1/notifications");
  assert.equal(response.status, 500);
  assert.equal(WireErrorSchema.parse(await response.json()).code, "INTERNAL_FAILURE");
  Object.assign(error, { name: "DashboardReadModelError", code });
  const refused = await app.request("/api/v1/notifications");
  assert.equal(refused.status, 503);
  assert.equal(WireErrorSchema.parse(await refused.json()).code, code);
});

it.each([
  ["/api/v1/notifications", "notification-list", "[ ]\n"],
  [`/api/v1/notifications/${uuidOf(1)}/target`, `notification-target:${uuidOf(1)}`, '{ "kind": "storage" }'],
])("passes the model body through byte for byte on %s", async (path, key, body) => {
  const { readModel } = createReadModel(() => {});
  const open = vi.fn<typeof readModel.open>(async () => body);
  const { app } = await harness({ notifications: () => ({ ...notificationReads,
    lane: notificationReadsOnModel({ ...readModel, open }) }) });
  const response = await app.request(path);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), body);
  assert.deepEqual(open.mock.calls.map(([view]) => view), [key]);
});

it("holds live publications for the model and replays folded occurrences in commit order without main-thread projection", async () => {
  const { stateRoot, database, clock, projection } = await projectionWorld.world();
  const admission = findProfileFixtureAdmission(stateRoot);
  assert.ok(admission);
  const lanes = createComposedDashboardReadHost({ admission, database, clock, lanes: ["navigation", "model"] });
  try {
    const model = lanes.model;
    assert.ok(model);
    const held = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const open = vi.fn<typeof model.open>(async (key, signal) => {
      held.resolve();
      await release.promise;
      return model.open(key, signal);
    });
    const inbox = createNotificationInbox({ authority: database, clock, ids: { uuid: () => uuidOf(110) }, actorId: "local-operator" });
    const publications = composeModelPublications({ notificationInbox: inbox, clock, readLanes: { model: { ...model, open } } });
    const hub = createDashboardStreamHub({ projection, notificationPublications: publications,
      backfillGaps: { detected: () => Promise.reject(new Error("unexpected gap")) } });
    try {
      const connection = await hub.connect({ day: DAY });
      const cursor = projection.cursor();
      const snapshot = vi.spyOn(database, "withAuthorityReadSnapshot");
      const sources: string[] = [];
      const unsubscribe = inbox.onPublication(event => sources.push(event.sourceId));
      const event = { kind: "storage-degraded", concern: "backup", state: "failed", diagnosticFingerprint: "a".repeat(64) };
      await inbox.publish(event);
      await held.promise;
      await inbox.publish(event, { identity: "b".repeat(64), occurredAt: clock.now().toISOString() });
      unsubscribe();
      assert.equal(connection.pending, 0);
      assert.equal(projection.cursor(), cursor);
      assert.equal(snapshot.mock.calls.length, 0);
      release.resolve();
      const arrivals = [await connection.next(), await connection.next()];
      for (const [index, arrival] of arrivals.entries()) {
        assert.ok(arrival?.type === "notification-publication");
        assert.equal(arrival.publication.sourceId, sources[index]);
        assert.equal(arrival.publication.notification.count, index + 1);
        assert.equal(arrival.listed.count, 2);
        assert.deepEqual(arrival.target, { kind: "storage" });
      }
      assert.equal(snapshot.mock.calls.length, 0);
      snapshot.mockRestore();
      connection.close();
      const resume = await hub.connect({ day: DAY, lastEventId: cursor, lastProjectionGeneration: projection.generation() });
      assert.deepEqual(resume.initial.filter(row => row.type === "notification-publication"), arrivals);
      open.mockRejectedValueOnce(new Error("model read unavailable"));
      await inbox.publish(event, { identity: "c".repeat(64), occurredAt: clock.now().toISOString() });
      assert.deepEqual(await resume.next(), { type: "reset-required", reason: "cursor-expired", cursor: projection.cursor() });
      resume.close();
    } finally {
      release.resolve();
      hub.close();
      vi.restoreAllMocks();
    }
  } finally { await lanes.close(); }
});
