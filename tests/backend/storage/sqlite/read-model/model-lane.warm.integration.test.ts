import { once } from "node:events";
import { setImmediate as nextTurn } from "node:timers/promises";
import { MessageChannel } from "node:worker_threads";
import { afterEach, expect, it, vi } from "vitest";
import { createLaneActivity } from "../../../../../src/backend/storage/sqlite/dashboard-read-lane-close.js";
import { ReplySchema } from "../../../../../src/backend/storage/sqlite/dashboard-read-protocol.js";
import { runModelLane } from "../../../../../src/backend/storage/sqlite/read-model/model-lane.js";
import type { ModelFrame } from "../../../../../src/backend/storage/sqlite/read-model/model-protocol.js";
import { registerRunView } from "../../../../../src/backend/storage/sqlite/read-model/run-views.js";
import { prepareReadLaneStart, ReadLaneNameSchema } from "../../../../../src/backend/storage/sqlite/read-lane-admission.js";
import { CONFIG_SNAPSHOT } from "../../../../support/fixtures/phase1c-contract-fixtures.js";
import { openBoundDatabaseFixture } from "../../../../support/helpers/admission-fixture.js";
import { runRecordOf } from "../../../../support/helpers/backend/dashboard-harness.js";

type Factory = Awaited<ReturnType<Parameters<typeof registerRunView>[0]>>;
const factory: Factory = () => ({ highWaterMark: () => undefined, render: () => ({ served: true }) });
const key = "run-detail:warm-fixture";

const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function startLane(load: () => Promise<Factory>, order: string[]) {
  registerRunView(load);
  const fixture = await openBoundDatabaseFixture("model-lane-warm");
  cleanups.push(() => fixture.close());
  fixture.database.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
  const { port1, port2 } = new MessageChannel();
  const frames: ModelFrame[] = [];
  port1.on("message", (message: unknown) => {
    const reply = ReplySchema.parse(message);
    if (reply.kind === "model") frames.push(reply.frame);
  });
  const post = port2.postMessage.bind(port2);
  vi.spyOn(port2, "postMessage").mockImplementation((message: unknown) => {
    const reply = ReplySchema.parse(message);
    if (reply.kind === "model") order.push(reply.frame.state);
    post(message);
  });
  cleanups.push(async () => {
    const closed = once(port1, "close");
    port1.postMessage({ kind: "close" });
    await closed;
  });
  const gate = new Int32Array(new SharedArrayBuffer((1 + ReadLaneNameSchema.options.length) * Int32Array.BYTES_PER_ELEMENT));
  const start = prepareReadLaneStart(fixture.profile.admission, fixture.database, "model");
  await runModelLane(port2, { start, activity: createLaneActivity(), gate, clock: "system" });
  return { database: fixture.database, port1, port2, frames };
}

const views = (frames: readonly ModelFrame[]) => frames.flatMap(frame => frame.state === "live" ? frame.views : []);

async function live(order: readonly string[]) {
  await vi.waitFor(() => expect(order).toContain("live"));
}

it("imports the run renderer once, on the warm message, with no run open", async () => {
  const order: string[] = [];
  const load = vi.fn(async () => {
    order.push("import");
    return factory;
  });
  const { database, port1 } = await startLane(load, order);
  await live(order);
  expect(load).not.toHaveBeenCalled();
  port1.postMessage({ kind: "model-warm" });
  port1.postMessage({ kind: "model-warm" });
  await vi.waitFor(() => expect(order).toEqual(["live", "import"]));
  database.authority.runs.enqueue(runRecordOf({ seed: 1 }));
  port1.postMessage({ kind: "model-tick", request: 1 });
  await vi.waitFor(() => expect(order).toEqual(["live", "import", "live"]));
  expect(load).toHaveBeenCalledTimes(1);
});

const warm = { kind: "model-warm" };
const open = { kind: "model-open", key, request: 1 };

it.each([
  { label: "the warm message first", messages: [warm, open] },
  { label: "a run open first", messages: [open, warm] },
])("shares one import with $label and serves the open", async ({ messages }) => {
  const pending = Promise.withResolvers<Factory>();
  const load = vi.fn(() => pending.promise);
  const order: string[] = [];
  const { port1, port2, frames } = await startLane(load, order);
  await live(order);
  for (const message of messages) {
    const received = once(port2, "message");
    port1.postMessage(message);
    await received;
    await nextTurn();
  }
  expect(views(frames).map(view => view.key)).not.toContain(key);
  expect(load).toHaveBeenCalledTimes(1);
  pending.resolve(factory);
  await vi.waitFor(() => expect(views(frames)).toContainEqual(expect.objectContaining({ key, body: '{"served":true}' })));
  expect(load).toHaveBeenCalledTimes(1);
});

it("changes nothing on a failed early import until a run is opened, then reports the load cause", async () => {
  const cause = Object.assign(new TypeError("fixture import failed"), { code: "ERR_FIXTURE_IMPORT" });
  const load = vi.fn(async (): Promise<Factory> => { throw cause; });
  const order: string[] = [];
  const { database, port1, frames } = await startLane(load, order);
  await live(order);
  port1.postMessage({ kind: "model-warm" });
  await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(1));
  await nextTurn();
  database.authority.runs.enqueue(runRecordOf({ seed: 1 }));
  port1.postMessage({ kind: "model-tick", request: 1 });
  await vi.waitFor(() => expect(order).toEqual(["live", "live"]));
  expect(views(frames).map(view => view.key)).toContain("lifecycle");
  port1.postMessage({ kind: "model-open", key, request: 2 });
  await vi.waitFor(() => expect(order).toEqual(["live", "live", "rebuilding", "degraded"]));
  const last = frames.at(-1);
  expect(last?.state === "degraded" ? last.cause?.detail : undefined).toContain("caused by TypeError ERR_FIXTURE_IMPORT");
  expect(load).toHaveBeenCalledTimes(1);
});
