import assert from "node:assert/strict";
import { it, vi } from "vitest";
import { RETRIED_READ_DEADLINE_MS, readBack, readbackClient } from "../../../../src/dashboard/app/commands/command-readback.js";
import { CommandExecutor, type CommandOutcome } from "../../../../src/dashboard/app/commands/command-executor.js";
import { FIXTURE_NOW, uuidOf } from "../../../support/fixtures/dashboard/fixture-identity.js";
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

it.each(["foreground", "readback"])("publishes only the current request when the %s day arrives first", async first => {
  const { day } = FIXTURE_DAY_WIRE;
  const previous = Promise.withResolvers<Response>();
  const foreground = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  const slots: boolean[] = [];
  const posts: string[] = [];
  const cancel = (seed: number) => ({
    commandId: uuidOf(seed), requestedAt: FIXTURE_NOW, requestedBy: "local-operator", source: "dashboard",
    family: "run", type: "cancel", target: { runId: uuidOf(seed + 10), expectedVersion: 1 },
  });
  const commands = [cancel(1), cancel(2)];
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: (url, init) => {
    if (init?.method === "POST") {
      const command = commands[posts.length];
      assert.ok(typeof init.body === "string");
      assert.deepEqual(JSON.parse(init.body), command);
      posts.push(command.commandId);
      return Promise.resolve(Response.json({ state: "applied", commandId: command.commandId,
        affectedTargets: [{ family: "run", runId: command.target.runId }] }));
    }
    assert.equal(new URL(url).searchParams.get("day"), day);
    const slotted = new Headers(init?.headers).has("x-relay-tab");
    slots.push(slotted);
    started.resolve();
    return slotted ? foreground.promise : previous.promise;
  } });
  const original = { actorId: "local-operator", client, authority: {}, dayRequest: { day } };
  let scope = original;
  const executor = new CommandExecutor(() => scope);
  const publish = vi.fn<(outcome: CommandOutcome) => void>();
  const older = executor.execute(commands[0], { scope, publish, readback: async () => ({
    state: "matched", evidence: await readbackClient(client, NO_WAITS).dashboardDay(day),
  }) });
  await Promise.race([started.promise, older.then(() => assert.fail("command settled before its day read"))]);
  assert.deepEqual(slots, [false]);
  scope = { ...original, dayRequest: { day } };
  const refresh = client.dashboardDay(day);
  const current = executor.execute(commands[1], { scope, publish, readback: async () => ({ state: "matched", evidence: await refresh }) });
  assert.deepEqual(slots, [false, true]);
  const refused = await executor.execute(cancel(3), { scope: original, publish, readback: async () => assert.fail("stale dispatch") });
  assert.equal(refused.kind, "refused");
  assert.equal(refused.reason, "scope-replaced");
  const latest = { ...FIXTURE_DAY_WIRE, snapshotCursor: "pc:2" };
  const releaseOlder = async () => {
    previous.resolve(Response.json(FIXTURE_DAY_WIRE));
    const outcome = await older;
    assert.equal(outcome.kind, "confirmed");
    assert.deepEqual(outcome.readback, FIXTURE_DAY_WIRE);
  };
  const releaseCurrent = async () => {
    foreground.resolve(Response.json(latest));
    const outcome = await current;
    assert.equal(outcome.kind, "confirmed");
    assert.deepEqual(outcome.readback, latest);
    return outcome;
  };
  if (first === "readback") {
    await releaseOlder();
    assert.equal(publish.mock.calls.length, 0);
  }
  const confirmed = await releaseCurrent();
  assert.deepEqual(publish.mock.calls, [[confirmed]]);
  if (first === "foreground") await releaseOlder();
  assert.deepEqual(publish.mock.calls, [[confirmed]]);
  assert.deepEqual(posts, commands.map(command => command.commandId));
  assert.deepEqual(slots, [false, true]);
});
