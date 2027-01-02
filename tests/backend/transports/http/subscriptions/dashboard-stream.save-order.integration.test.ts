import assert from "node:assert/strict";
import { it, vi } from "vitest";
import { openRunBodies } from "../../../../../src/backend/runs/queries/run-detail/model-bodies.js";
import { LanePanelSchema } from "../../../../../src/backend/runs/queries/run-detail/read-lane.js";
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
import { panelOf } from "./dashboard-stream.panel-reader.js";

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

function saveStream(projection: Awaited<ReturnType<typeof makeWorld>>["projection"]) {
  const events = dashboardModelEvents();
  let acknowledged = 0;
  const model: ReadModel = { ...events.readModel, open(view, signal, queue, options) {
    return events.readModel.open(view, signal, queue, { ...options, onIssued(request) {
      acknowledged = request;
      options?.onIssued?.(request);
    } });
  } };
  const opening = Promise.withResolvers<void>();
  const selected = Promise.withResolvers<void>();
  const complete = Promise.withResolvers<void>();
  const seq = projection.position();
  const live = { state: "live", seq, acknowledged: 0 } as const;
  events.publish({ ...live, views: [], removed: [] });
  const push = (offset: number, body: string) => {
    const panel = { key, pinned: true, body };
    const day = projection.buildLaneDay(DAY);
    day.f.position = seq + offset;
    const queue = { key: `queue-day:${DAY}` as const, pinned: true, body: JSON.stringify(day) };
    events.publish({ ...live, seq: seq + offset, acknowledged, removed: [], views: offset === 1 ? [queue, panel] : [panel] });
  };
  const available = (body: string) => ({ state: "available" as const, ...LanePanelSchema.parse(JSON.parse(body)) });
  const hub = createDashboardStreamHub({ projection, backfillGaps: { detected: () => assert.fail("unexpected gap") },
    modelStream: { model, onModelFrame: events.onModelFrame, panel: async (_, body) => available(body) },
    runPanels: { describeRefusal: failureStatus, async read(runId, signal) {
      await opening.promise;
      const pending = openRunBodies(model, { kind: "panel", runId, captures: { state: "absent", reason: "no-captures" } },
        "{}", { signal, unwrap: value => value, panel: value => LanePanelSchema.parse(value) });
      const current = model.body(key);
      assert.ok(current);
      events.publish({ ...live, seq: current.seq, acknowledged, removed: [], views: [{ key, pinned: true, body: current.body }] });
      const result = available(await pending);
      selected.resolve();
      await complete.promise;
      return result;
    } } });
  return { hub, opening, selected, complete, push };
}

it.each([
  { resume: false, answered: true, ahead: false }, { resume: true, answered: true, ahead: false },
  { resume: false, answered: false, ahead: false }, { resume: true, answered: false, ahead: false },
  { resume: false, answered: true, ahead: true }, { resume: true, answered: false, ahead: true },
])("keeps the latest Save decision through panel handoff (resume $resume, answered $answered, Queue ahead $ahead)", async ({ resume, answered, ahead }) => {
  const world = await makeWorld({ descriptors: { resolve: id => id === personLookupDescriptor.id ? personLookupDescriptor : undefined } });
  queuedEventOf(world, { seed: 1, descriptor: personLookupDescriptor });
  if (ahead) claimRunOf(world, 1);
  const { hub, opening, selected, complete, push } = saveStream(world.projection);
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
  try {
    if (resume) { await day.promise; subscription.select(run); }
    assert.equal(await connected.promise, resume);
    push(1, saveBody(1, !answered));
    push(2, saveBody(2, answered));
    opening.resolve();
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
    const decisions = shown.map(panel => {
      assert.ok(panel?.state === "available");
      const view = streamedRunState({ client, authority: { epoch: undefined, actorId: undefined }, row, panel, candidate: panel,
        behind: rows.deliveredBehindRow(panel), confirmed: true, refusedAgain: false });
      assert.equal(view.state, "loaded");
      return view.projection?.steps.flatMap(step => step.entries.flatMap(entry => entry.kind === "decision" ? [entry.decision.state] : []));
    });
    assert.deepEqual(decisions, [[answered ? "resolved" : "held"], [answered ? "held" : "resolved"]]);
  } finally {
    opening.resolve();
    complete.resolve();
    stop();
    subscription.close();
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
