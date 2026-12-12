import assert from "node:assert/strict";
import { it, vi } from "vitest";
import { RETRIED_READ_DEADLINE_MS, readBack, readbackClient } from "../../../../src/dashboard/app/commands/command-readback.js";
import { createDashboardClient } from "../../../../src/dashboard/client/index.js";
import { DashboardClientError } from "../../../../src/dashboard/client/errors.js";
import { FIXTURE_DAY_WIRE } from "../../../support/fixtures/dashboard/fixture-queue.js";

const NO_WAITS = [0, 0, 0, 0];
const superseded = new DashboardClientError({ kind: "http", status: 409, code: "READ_SUPERSEDED", message: "superseded" });
const lost = {
  overtaken: new DashboardClientError({ kind: "http", status: 500, code: "PROJECTION_DEGRADED", message: "queue-day-lane-read-overtaken", retryable: true }),
  disconnected: new DashboardClientError({ kind: "network", message: "GET /api/v1/dashboard" }),
};

function stubbedDay(...answers: readonly unknown[]) {
  const dashboardDay = vi.fn(async () => {
    const answer = answers[Math.min(dashboardDay.mock.calls.length - 1, answers.length - 1)];
    if (answer instanceof Error) throw answer;
    return FIXTURE_DAY_WIRE;
  });
  return { client: readbackClient({ ...createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async () => Response.json({}) }), dashboardDay }, NO_WAITS), dashboardDay };
}

it.each(Object.entries(lost))("reads the served state again after a %s read", async (_name, error) => {
  const { client, dashboardDay } = stubbedDay(error, "served");
  assert.equal(await client.dashboardDay(FIXTURE_DAY_WIRE.day), FIXTURE_DAY_WIRE);
  assert.equal(dashboardDay.mock.calls.length, 2);
});

it.each([
  { failure: "refused", error: new DashboardClientError({ kind: "http", status: 404, code: "TARGET_NOT_FOUND", message: "missing" }) },
  { failure: "superseded by a newer read from this tab", error: superseded },
])("rejects a $failure read at once without asking again", async ({ error }) => {
  const { client, dashboardDay } = stubbedDay(error, "served");
  await assert.rejects(client.dashboardDay(FIXTURE_DAY_WIRE.day), error);
  assert.equal(dashboardDay.mock.calls.length, 1);
});

it("rejects at the read deadline when a read after a lost one never answers", async () => {
  vi.useFakeTimers();
  try {
    const dashboardDay = vi.fn(async () => dashboardDay.mock.calls.length === 1 ? Promise.reject(lost.overtaken) : new Promise<never>(() => undefined));
    const client = readbackClient({ ...createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async () => Response.json({}) }), dashboardDay }, NO_WAITS);
    const read = assert.rejects(client.dashboardDay(FIXTURE_DAY_WIRE.day), /READBACK_DEADLINE/u);
    await vi.advanceTimersByTimeAsync(RETRIED_READ_DEADLINE_MS);
    await read;
    assert.equal(dashboardDay.mock.calls.length, 2);
  } finally { vi.useRealTimers(); }
});

it("aborts an unslotted read that has not answered by the read deadline", async () => {
  vi.useFakeTimers();
  try {
    const signals: (AbortSignal | null | undefined)[] = [];
    const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: (_url, init) => { signals.push(init?.signal); return new Promise<Response>(() => undefined); } });
    const read = assert.rejects(readbackClient(client, NO_WAITS).dashboardDay(FIXTURE_DAY_WIRE.day), /READBACK_DEADLINE/u);
    await vi.advanceTimersByTimeAsync(RETRIED_READ_DEADLINE_MS - 1);
    assert.deepEqual(signals.map(signal => signal?.aborted), [false]);
    await vi.advanceTimersByTimeAsync(1);
    await read;
    assert.deepEqual(signals.map(signal => signal?.aborted), [true]);
  } finally { vi.useRealTimers(); }
});

it("rejects with the last lost read once every wait is spent", async () => {
  const { client, dashboardDay } = stubbedDay(lost.disconnected, lost.overtaken);
  await assert.rejects(client.dashboardDay(FIXTURE_DAY_WIRE.day), lost.overtaken);
  assert.equal(dashboardDay.mock.calls.length, NO_WAITS.length);
});

it("aborts a stalled attempt at its deadline and returns the last served value", async () => {
  vi.useFakeTimers();
  try {
    let requests = 0, aborts = 0;
    const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (_url, init) => {
      requests++;
      if (requests === 1) return Response.json({ state: "unavailable" });
      init?.signal?.addEventListener("abort", () => { aborts++; }, { once: true });
      return new Promise<Response>(() => undefined);
    } });
    const result = readBack((signal?: AbortSignal) => client.workerCommandResult("command", signal)
      .then(() => null), () => false, [0, 0]);
    await vi.advanceTimersByTimeAsync(3100);
    assert.equal(aborts, 1);
    assert.equal(requests, 2);
    assert.equal(await result, null);
  } finally { vi.useRealTimers(); }
});

it("keeps the last good read when the state never settles and none when every read failed", async () => {
  let reads = 0;
  assert.equal(await readBack(async () => ++reads, () => false, NO_WAITS), NO_WAITS.length);
  assert.equal(await readBack(async () => { throw new Error("lost"); }, () => true, NO_WAITS), undefined);
});

it("reads back without the tab header that lets a newer read from the same tab replace an older one", async () => {
  const tabs: (string | null)[] = [];
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (_url, init) => {
    tabs.push(new Headers(init?.headers).get("x-relay-tab"));
    return Response.json(FIXTURE_DAY_WIRE);
  } });
  await readbackClient(client, NO_WAITS).dashboardDay(FIXTURE_DAY_WIRE.day);
  await client.dashboardDay(FIXTURE_DAY_WIRE.day);
  assert.deepEqual(tabs.map(tab => tab !== null), [false, true]);
});

it.each(["foreground", "readback"])("keeps the current day when the %s response arrives first", async first => {
  const readback = Promise.withResolvers<Response>();
  const foreground = Promise.withResolvers<Response>();
  const slots: boolean[] = [];
  const publications: string[] = [];
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: (url, init) => {
    assert.equal(new URL(url).searchParams.get("day"), FIXTURE_DAY_WIRE.day);
    slots.push(new Headers(init?.headers).has("x-relay-tab"));
    return slots.length === 1 ? readback.promise : foreground.promise;
  } });
  const publish = (value: typeof FIXTURE_DAY_WIRE) => {
    assert.deepEqual(value, FIXTURE_DAY_WIRE);
    publications.push(value.day);
  };
  const older = assert.rejects(readbackClient(client, NO_WAITS).dashboardDay(FIXTURE_DAY_WIRE.day).then(publish), {
    code: "READ_SUPERSEDED", status: 409,
  });
  const current = client.dashboardDay(FIXTURE_DAY_WIRE.day).then(publish);
  assert.deepEqual(slots, [false, true]);
  const refuse = async () => {
    readback.resolve(Response.json({ state: "error", code: "READ_SUPERSEDED", message: "superseded", retryable: false }, { status: 409 }));
    await older;
  };
  const serve = async () => {
    foreground.resolve(Response.json(FIXTURE_DAY_WIRE));
    await current;
  };
  if (first === "foreground") await serve();
  else await refuse();
  assert.deepEqual(publications, first === "foreground" ? [FIXTURE_DAY_WIRE.day] : []);
  if (first === "foreground") await refuse();
  else await serve();
  assert.deepEqual(publications, [FIXTURE_DAY_WIRE.day]);
  assert.deepEqual(slots, [false, true]);
});
