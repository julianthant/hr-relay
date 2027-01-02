import assert from "node:assert/strict";
import { it, vi } from "vitest";
import { createOperatorRunDetail, runDetailLane } from "../../../../../src/backend/app/composition/dashboard/run-detail.js";
import { bindRunDetailReadLane, LanePanelSchema, requestRunRead, unwrapRunReply } from "../../../../../src/backend/runs/queries/run-detail/read-lane.js";
import { dashboardModelEvents } from "../../../../../src/backend/storage/sqlite/dashboard-model-events.js";
import type { ReadModel } from "../../../../../src/backend/storage/sqlite/read-model/read-model.js";
import { ReadLaneReadError } from "../../../../../src/backend/storage/sqlite/dashboard-read-host.js";
import { failureStatus } from "../../../../../src/backend/transports/http/routes/failure-status.js";
import { createDashboardStreamHub } from "../../../../../src/backend/transports/http/subscriptions/dashboard-stream.js";
import { dashboardEventStreamBody } from "../../../../../src/backend/transports/http/subscriptions/sse-response.js";
import { createDashboardClient } from "../../../../../src/dashboard/client/index.js";
import { createRowStore } from "../../../../../src/dashboard/client/subscriptions/row-store.js";
import { streamedRunState } from "../../../../../src/dashboard/state/run-streamed-logs.js";
import type { QueueSurfaceWire } from "../../../../../src/models/dashboard/projection.js";
import { RunDecisionWireSchema } from "../../../../../src/models/dashboard/run-decision.js";
import { RunIdSchema } from "../../../../../src/rules/identity/ids.js";
import { claimRunOf, DAY, makeWorld, queuedEventOf, uuidOf } from "../../../../support/helpers/backend/dashboard-harness.js";
import { personLookupDescriptor } from "../../../../support/helpers/registered-workflows.js";
import { manualTimers, panelOf } from "./dashboard-stream.panel-reader.js";

const run = RunIdSchema.parse(uuidOf(1));
const key = `run-panel:${run}` as const;

function saveBody(revision: number, answered: boolean) {
  const { detail, logs, logsPosition, sections } = panelOf(run, revision);
  const decision = RunDecisionWireSchema.parse({ type: "write-unknown", title: "Did the hire save in UCPath?",
    options: [{ id: "saved", label: "Saved in UCPath", send: { via: "command", family: "run", type: "recheck-write" } }],
    ...(answered ? { answer: { optionId: "saved", label: "Saved in UCPath", at: "2026-08-03T09:00:00.000Z", actor: { kind: "person" } } } : {}) });
  const state = answered ? { settledSaveDecisions: [{ id: run, order: 1, decision }] } : { decision };
  return JSON.stringify({ detail: { ...detail, ...state }, logs, logsPosition, sections });
}

function saveStream(world: Awaited<ReturnType<typeof makeWorld>>, tab?: string) {
  const { projection, database, stateRoot } = world;
  const detail = createOperatorRunDetail({ projection, database, stateRoot, operatorName: () => "Fixture Operator" });
  const timers = manualTimers();
  const reopened = Promise.withResolvers<void>();
  let panelOpens = 0;
  const events = dashboardModelEvents();
  let acknowledged = 0;
  const model: ReadModel = { ...events.readModel, open(view, signal, queue, options) {
    return events.readModel.open(view, signal, queue, { ...options, onIssued(request) {
      acknowledged = request;
      options?.onIssued?.(request);
      if (view === key && ++panelOpens === 2) reopened.resolve();
    } });
  } };
  const opening = Promise.withResolvers<void>();
  const selected = Promise.withResolvers<void>();
  const complete = Promise.withResolvers<void>();
  const seq = projection.position();
  const live = { state: "live", seq, acknowledged: 0 } as const;
  events.publish({ ...live, views: [], removed: [] });
  const push = (offset: number, body: string) => {
    const panel = { key, pinned: true, body: JSON.stringify({ state: "served", body }) };
    const day = projection.buildLaneDay(DAY);
    day.f.position = seq + offset;
    const queue = { key: `queue-day:${DAY}` as const, pinned: true, body: JSON.stringify(day) };
    events.publish({ ...live, seq: seq + offset, acknowledged, removed: [], views: offset === 1 ? [queue, panel] : [panel] });
  };
  const available = (body: string) => ({ state: "available" as const, ...LanePanelSchema.parse(JSON.parse(body)) });
  bindRunDetailReadLane(detail, { model, onModelFrame: events.onModelFrame, ready: Promise.resolve(),
    read: async () => assert.fail("unexpected navigation read"), close: async () => {},
    status: () => ({ walPeakBytes: 0, checkpoints: [], restarts: 0, retryPending: false, bootMs: [] }),
  }, runDetailLane, () => opening.promise);
  const hub = createDashboardStreamHub({ projection, schedule: timers.schedule, backfillGaps: { detected: () => assert.fail("unexpected gap") },
    modelStream: { model, onModelFrame: events.onModelFrame, async panel(_, body) {
      const reply = unwrapRunReply(body);
      assert.ok(reply);
      const result = available(reply);
      if (result.detail.rowRevision === 1) await complete.promise;
      return result;
    } },
    runPanels: { describeRefusal: failureStatus, async read(runId, signal) {
      const result = await requestRunRead(detail, { kind: "panel", runId, captures: { state: "absent", reason: "no-captures" } }, signal, tab);
      assert.ok(result);
      selected.resolve();
      await complete.promise;
      return available(result);
    } } });
  const evict = () => events.publish({ ...live, seq: model.position().seq, acknowledged, removed: [key], views: [] });
  return { hub, opening, selected, complete, push, timers, reopened, evict, panelOpens: () => panelOpens };
}

function observeSave(hub: ReturnType<typeof createDashboardStreamHub>, resume: boolean) {
  const rows = createRowStore();
  const connected = Promise.withResolvers<boolean>();
  const shown: ReturnType<typeof rows.runPanel>[] = [];
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => {
    const headers = new Headers(init?.headers);
    const lastEventId = headers.get("last-event-id");
    const panel = decodeURIComponent(url).includes(`run:${run}`);
    const connection = await hub.connect({ day: DAY, ...(panel ? { run } : {}),
      ...(lastEventId === null ? {} : { lastEventId, lastProjectionGeneration: Number(headers.get("dashboard-projection-generation")) }) });
    init?.signal?.addEventListener("abort", () => connection.close(), { once: true });
    if (panel) connected.resolve(lastEventId !== null);
    return new Response(dashboardEventStreamBody(connection), { headers: { "content-type": "text/event-stream" } });
  } });
  const stop = rows.subscribe(() => { shown.push(rows.runPanel(run)); });
  const day = Promise.withResolvers<QueueSurfaceWire | undefined>();
  const snapshots: string[] = [];
  const subscription = client.subscribeDay({ day: DAY, rows, ...(resume ? {} : { run }),
    onDay(value) {
      snapshots.push(value.snapshotCursor);
      day.resolve(value.queueSurfaces.find(item => item.runId === run));
    }, onState: () => {} });
  const decisions = (row: QueueSurfaceWire) => shown.map(panel => {
    assert.ok(panel);
    if (panel.state === "refused") return [panel.error.code];
    const view = streamedRunState({ client, authority: { epoch: undefined, actorId: undefined }, row, panel, candidate: panel,
      behind: rows.deliveredBehindRow(panel), confirmed: true, refusedAgain: false });
    assert.equal(view.state, "loaded");
    return view.projection?.steps.flatMap(step => step.entries.flatMap(entry => entry.kind === "decision" ? [entry.decision.state] : []));
  });
  return {
    connected, day, subscription, snapshots, shown, decisions,
    close: () => {
      stop();
      subscription.close();
    },
  };
}

it.each([
  { resume: false, answered: true, ahead: false }, { resume: true, answered: true, ahead: false },
  { resume: false, answered: false, ahead: false }, { resume: true, answered: false, ahead: false },
  { resume: false, answered: true, ahead: true }, { resume: true, answered: false, ahead: true },
])("keeps the latest Save decision through panel handoff (resume $resume, answered $answered, Queue ahead $ahead)", async ({ resume, answered, ahead }) => {
  const world = await makeWorld({ descriptors: { resolve: id => id === personLookupDescriptor.id ? personLookupDescriptor : undefined } });
  queuedEventOf(world, { seed: 1, descriptor: personLookupDescriptor });
  if (ahead) claimRunOf(world, 1);
  const stream = saveStream(world, resume ? "save-tab" : undefined);
  const { hub, opening, selected, complete, push, reopened } = stream;
  const { connected, day, subscription, snapshots, shown, decisions, close } = observeSave(hub, resume);
  try {
    if (resume) {
      await day.promise;
      subscription.select(run);
    }
    assert.equal(await connected.promise, resume);
    push(1, saveBody(1, !answered));
    push(2, saveBody(2, answered));
    opening.resolve();
    await reopened.promise;
    push(2, saveBody(2, answered));
    await selected.promise;
    push(3, saveBody(3, !answered));
    complete.resolve();
    const row = await day.promise;
    assert.ok(row);
    assert.equal(row.rowRevision, ahead ? 2 : 1);
    await vi.waitFor(() => {
      const last = shown.at(-1);
      assert.ok(last?.state === "available" && last.detail.rowRevision === 3);
    });
    assert.equal(new Set(snapshots).size, 2);
    assert.deepEqual(decisions(row), [[answered ? "resolved" : "held"], [answered ? "held" : "resolved"]]);
  } finally {
    opening.resolve();
    complete.resolve();
    close();
    hub.close();
    await world.dispose();
  }
});

it.each([
  { source: "cached", immediate: false },
  { source: "reopened", immediate: false },
  { source: "reopened", immediate: true },
])("keeps the latest Save answer after a deadline retry selects a $source panel (immediate push $immediate)", async ({ source, immediate }) => {
  const world = await makeWorld({ descriptors: { resolve: id => id === personLookupDescriptor.id ? personLookupDescriptor : undefined } });
  queuedEventOf(world, { seed: 1, descriptor: personLookupDescriptor });
  const { hub, opening, complete, timers, push, reopened, evict, panelOpens } = saveStream(world);
  const { connected, day, shown, decisions, close } = observeSave(hub, false);
  try {
    assert.equal(await connected.promise, false);
    timers.fireOldest();
    opening.resolve();
    const row = await day.promise;
    assert.ok(row);
    await vi.waitFor(() => assert.equal(shown[0]?.state, "refused"));
    push(1, saveBody(1, false));
    timers.fireOldest();
    push(2, saveBody(2, false));
    push(3, saveBody(3, true));
    if (source === "reopened") evict();
    complete.resolve();
    if (source === "reopened") {
      await reopened.promise;
      push(3, saveBody(3, true));
      if (immediate) push(4, saveBody(4, false));
    }
    await vi.waitFor(() => {
      const retry = shown[2];
      assert.ok(retry?.state === "available" && retry.detail.rowRevision === 3);
    });
    assert.equal(panelOpens(), source === "cached" ? 1 : 2);
    if (!immediate) push(4, saveBody(4, false));
    await vi.waitFor(() => {
      const last = shown.at(-1);
      assert.ok(last?.state === "available" && last.detail.rowRevision === 4);
    });
    assert.deepEqual(decisions(row), [["DASHBOARD_READ_FAILED"], ["held"], ["resolved"], ["held"]]);
    assert.equal(timers.live(), 0);
  } finally {
    opening.resolve();
    complete.resolve();
    close();
    hub.close();
    await world.dispose();
  }
});

it("preserves the model lane diagnostic when degradation rejects a framing connection", async () => {
  const world = await makeWorld();
  const events = dashboardModelEvents();
  events.publish({ state: "live", seq: world.projection.position(), acknowledged: 0, views: [], removed: [] });
  const held = Promise.withResolvers<Awaited<ReturnType<typeof world.projection.requestDashboardDay>>>();
  const read = vi.spyOn(world.projection, "requestDashboardDay").mockReturnValue(held.promise);
  const hub = createDashboardStreamHub({ projection: world.projection, modelStream: { model: events.readModel, onModelFrame: events.onModelFrame },
    backfillGaps: { detected: () => assert.fail("unexpected gap") } });
  try {
    const opening = hub.connect({ day: DAY });
    assert.equal(read.mock.calls.length, 1);
    events.publish({ state: "degraded", cause: { detail: "synthetic lane failure" } });
    await assert.rejects(opening, error => ReadLaneReadError.causeDetail(error) === "synthetic lane failure");
    assert.equal(hub.subscriberCount(), 0);
  } finally {
    held.reject(new Error("fixture closed"));
    read.mockRestore();
    hub.close();
    await world.dispose();
  }
});
