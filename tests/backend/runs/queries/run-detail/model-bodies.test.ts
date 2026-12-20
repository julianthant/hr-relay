import { afterEach, expect, it, vi } from "vitest";
import { openRunBodies } from "../../../../../src/backend/runs/queries/run-detail/model-bodies.js";
import type { ModelRequest, ViewKey } from "../../../../../src/backend/storage/sqlite/read-model/model-protocol.js";
import { createModelReplica } from "../../../../../src/backend/storage/sqlite/read-model/model-replica.js";
import { createReadModel } from "../../../../../src/backend/storage/sqlite/read-model/read-model.js";
import { RunDetailWireSchema } from "../../../../../src/models/dashboard/run-detail.js";
import { detail, selection } from "../../../../support/fixtures/dashboard/run-wiring-logs-fixtures.js";
import { runRecordOf } from "../../../../support/helpers/backend/dashboard-harness.js";
import { runViewSource } from "../../../../support/helpers/backend/run-view-source.js";

afterEach(() => { vi.restoreAllMocks(); });

const ids: string[] = [41, 42].map(seed => runRecordOf({ seed }).envelope.runId);
const [first = "", second = ""] = ids;
const captures = { state: "absent", reason: "no-captures" } as const;
const nextTurn = () => new Promise<void>(resolve => { setImmediate(resolve); });
const panelOf = (value: unknown) => ({ detail: RunDetailWireSchema.parse(value) });
const bodyOf = (runId: string, rowRevision: number) => JSON.stringify({ ...detail(selection(runId)), rowRevision });

function trackPins() {
  const pins = new Map<ViewKey, number>();
  let peak = 0;
  return { peak: () => peak, held: () => [...pins.values()].reduce((sum, count) => sum + count, 0), note(request: ModelRequest) {
    if (request.kind !== "model-open" && request.kind !== "model-release") return;
    pins.set(request.key, (pins.get(request.key) ?? 0) + (request.kind === "model-open" ? 1 : -1));
    peak = Math.max(peak, ...pins.values());
  } };
}

function openBatch(model: Parameters<typeof openRunBodies>[0], order: readonly string[], signal?: AbortSignal) {
  const opened = openRunBodies(model, { kind: "panels", targets: order.map(runId => ({ runId, captures })) }, "{}",
    { signal, unwrap: body => body, panel: panelOf });
  const state = { settled: false };
  const settle = () => { state.settled = true; };
  void opened.then(settle, settle);
  return { opened, state };
}

function movingWorld(moves: number) {
  const { database, entries } = runViewSource(ids.map((_, index) => runRecordOf({ seed: 41 + index })));
  const pins = trackPins();
  const versions = new Map(ids.map(id => [id, 1]));
  let remaining = moves;
  const host = createReadModel(request => {
    pins.note(request);
    replica.request(request);
  });
  const replica = createModelReplica({ database, history: database, emit: host.publish, runView: {
    highWaterMark: () => 0,
    render({ id }) {
      const version = versions.get(id) ?? 1;
      if (remaining > 0) {
        remaining--;
        versions.set(id, version + 1);
        entries.push({ seq: entries.length + 1, table: "runs", op: "update", keys: [`run:${id}`], rowKey: ["fixture"] });
      }
      return JSON.parse(bodyOf(id, version)) as unknown;
    },
  } });
  const run = async (state: { settled: boolean }, turns: number) => {
    for (let turn = 0; turn < turns && !state.settled; turn++) {
      replica.step();
      await nextTurn();
    }
  };
  for (let index = 0; index < 5; index++) replica.step();
  return { model: host.readModel, pins, versions, run };
}

it("validates the model detail once when capture verification leaves sections unchanged", async () => {
  const projected = detail(selection(first));
  delete projected.captures;
  const body = JSON.stringify(projected);
  const expected = JSON.stringify(RunDetailWireSchema.parse({ ...projected, captures }));
  const { host } = answeringHost((key, acknowledged, { publish }) => {
    publish({ state: "live", acknowledged, seq: 1, removed: [], views: [{ key, pinned: true, body }] });
  });
  const parse = vi.spyOn(RunDetailWireSchema, "parse");
  const opened = openRunBodies(host.readModel, { kind: "detail", runId: first, captures }, "{}",
    { signal: undefined, unwrap: body => body, panel: panelOf });
  expect(await opened).toBe(expected);
  expect(JSON.parse(await opened)).toMatchObject({ runId: first, captures, availableSections: ["logs"] });
  expect(parse).toHaveBeenCalledTimes(1);
});

function heldDeadline() {
  const deadline = new AbortController();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
  return { deadline, timeout };
}

it.each([["the first", [first, second]], ["the second", [second, first]]] as const)(
  "returns both panels when a commit changes %s opened run while the other still retries", async (_name, order) => {
    const { model, pins, versions, run } = movingWorld(1);
    const { opened, state } = openBatch(model, order);
    await run(state, 20);
    const panels = JSON.parse(await opened) as { detail: { runId: string; rowRevision: number } }[];
    expect(panels.map(panel => panel.detail.runId)).toEqual(order);
    expect(panels.map(panel => panel.detail.rowRevision)).toEqual(order.map(id => versions.get(id)));
    expect(versions.get(order[0])).toBe(2);
    expect(pins.held()).toBe(0);
  });

it("returns both panels after commits alternate between the two runs and then stop", async () => {
  const { model, pins, versions, run } = movingWorld(6);
  const { opened, state } = openBatch(model, ids);
  await run(state, 40);
  const panels = JSON.parse(await opened) as { detail: { rowRevision: number } }[];
  expect(panels.map(panel => panel.detail.rowRevision)).toEqual(ids.map(id => versions.get(id)));
  expect([...versions.values()].reduce((sum, version) => sum + version, 0)).toBe(8);
  expect(pins.held()).toBe(0);
});

it("refuses with the model error at one shared deadline while commits never stop", async () => {
  const { deadline, timeout } = heldDeadline();
  const { model, pins, run } = movingWorld(Infinity);
  const { opened, state } = openBatch(model, ids);
  await run(state, 30);
  expect(state.settled).toBe(false);
  deadline.abort();
  await expect(opened).rejects.toMatchObject({ code: "DASHBOARD_READ_MODEL_UNAVAILABLE" });
  expect(timeout.mock.calls).toEqual([[5_000]]);
  expect(pins.peak()).toBeLessThanOrEqual(2);
  expect(pins.held()).toBe(0);
});

it("stops and releases every pin when the caller cancels between retries", async () => {
  const caller = new AbortController();
  const { model, pins, run } = movingWorld(Infinity);
  const { opened, state } = openBatch(model, ids, caller.signal);
  await run(state, 5);
  caller.abort();
  await expect(opened).rejects.toMatchObject({ code: "DASHBOARD_READ_MODEL_UNAVAILABLE" });
  expect(pins.held()).toBe(0);
});

function answeringHost(answer: (key: ViewKey, acknowledged: number, host: ReturnType<typeof createReadModel>) => void) {
  const pins = trackPins();
  const host = createReadModel(request => {
    pins.note(request);
    if (request.kind === "model-open") answer(request.key, request.request, host);
  });
  return { host, pins };
}

const live = (seq: number, acknowledged: number, views: readonly ViewKey[], removed: readonly ViewKey[] = []) => ({
  state: "live" as const, seq, acknowledged, removed: [...removed],
  views: views.map(key => ({ key, pinned: true, body: bodyOf(key.slice("run-panel:".length), seq) })),
});

it("lets the deadline fire when every answer immediately drops the other panel", async () => {
  const { deadline } = heldDeadline();
  let seq = 0;
  const keys = ids.map((id): ViewKey => `run-panel:${id}`);
  const { host, pins } = answeringHost((key, request, { publish }) => { publish(live(++seq, request, [key], keys.filter(other => other !== key))); });
  const { opened } = openBatch(host.readModel, ids);
  setTimeout(() => { deadline.abort(); }, 5);
  await expect(opened).rejects.toMatchObject({ code: "DASHBOARD_READ_MODEL_UNAVAILABLE" });
  expect(pins.held()).toBe(0);
});

it.each(["caller", "deadline"] as const)("refuses when the %s aborts between retries and the missing panel returns", async source => {
  const { deadline } = heldDeadline();
  const caller = new AbortController();
  const [a, b] = ids.map((id): ViewKey => `run-panel:${id}`);
  if (a === undefined || b === undefined) throw new Error("fixture panels missing");
  let request = 0;
  const { host, pins } = answeringHost((_key, acknowledged) => { request = acknowledged; });
  const { opened, state } = openBatch(host.readModel, ids, caller.signal);
  host.publish(live(1, request, [a]));
  host.publish(live(2, request, [b], [a]));
  for (let microtask = 0; microtask < 20; microtask++) await Promise.resolve();
  expect(state.settled).toBe(false);
  (source === "caller" ? caller : deadline).abort();
  host.publish(live(3, request, [a]));
  expect([a, b].map(key => host.readModel.body(key)?.seq)).toEqual([3, 2]);
  await expect(opened).rejects.toMatchObject({ code: "DASHBOARD_READ_MODEL_UNAVAILABLE" });
  expect(pins.held()).toBe(0);
});

it("returns only bodies of the generation that is live after a rebuild", async () => {
  const keys = ids.map((id): ViewKey => `run-panel:${id}`);
  const [a, b] = keys;
  if (a === undefined || b === undefined) throw new Error("fixture panels missing");
  let request = 0;
  const { host } = answeringHost((_key, acknowledged) => { request = acknowledged; });
  const { opened, state } = openBatch(host.readModel, ids);
  host.publish(live(1, request, [a]));
  host.publish(live(2, request, [b], [a]));
  for (let turn = 0; turn < 3; turn++) await nextTurn();
  expect(state.settled).toBe(false);
  host.publish({ state: "rebuilding" });
  host.reopen();
  await nextTurn();
  host.publish(live(3, request, [a, b]));
  const panels = JSON.parse(await opened) as { detail: { rowRevision: number } }[];
  expect(panels.map(panel => panel.detail.rowRevision)).toEqual([3, 3]);
});
