import assert from "node:assert/strict";
import { it } from "vitest";
import { startupDeadlineClient } from "../../../../src/dashboard/app/startup/first-screen.js";
import { createDashboardClient, type DashboardClient } from "../../../../src/dashboard/client/index.js";
import { EMPTY_DAY } from "../../../support/fixtures/dashboard/fixture-empty-day.js";

const pending = () => new Promise<never>(() => {});
const settledWithin = (promise: Promise<unknown>) => Promise.race([promise.then(() => "resolved", () => "rejected"), new Promise(resolve => setTimeout(() => resolve("pending"), 20))]);

it("expires a pending first-screen read but leaves a pending write to settle on its own", async () => {
  let finishWrite: ((value: unknown) => void) | undefined;
  const client = { assistantHistory: pending, assistantHistoryWrite: () => new Promise(resolve => { finishWrite = resolve; }) } as unknown as DashboardClient;
  const startup = startupDeadlineClient(client);
  assert.ok(typeof startup.client.assistantHistory === "function");
  assert.ok(typeof startup.client.assistantHistoryWrite === "function");
  const read = startup.client.assistantHistory();
  const write = startup.client.assistantHistoryWrite({ operation: "create", conversationId: "00000000-0000-4000-8000-0000000000c1", title: "New chat" });
  startup.expire();
  assert.equal(await settledWithin(read), "rejected");
  assert.equal(await settledWithin(write), "pending");
  finishWrite?.({ state: "saved" });
  assert.deepEqual(await write, { state: "saved" });
});

it("expires a pending account check with the first screen that waits for it", async () => {
  const startup = startupDeadlineClient({ checkChatGptAccount: pending } as unknown as DashboardClient);
  assert.ok(typeof startup.client.checkChatGptAccount === "function");
  const check = startup.client.checkChatGptAccount();
  startup.expire();
  assert.equal(await settledWithin(check), "rejected");
});

it("passes reads through untouched once the first screen is shown", async () => {
  const client = { assistantHistory: pending } as unknown as DashboardClient;
  const startup = startupDeadlineClient(client);
  startup.end();
  assert.ok(typeof startup.client.assistantHistory === "function");
  const read = startup.client.assistantHistory();
  startup.expire();
  assert.equal(await settledWithin(read), "pending");
});

it("expires an inherited notification read without changing the frozen client or expiring writes", async () => {
  const client = Object.freeze({ notificationSnapshot: pending, assistantHistoryWrite: pending });
  const first = startupDeadlineClient(client as unknown as DashboardClient);
  const read = first.client.notificationSnapshot();
  assert.ok(typeof first.client.assistantHistoryWrite === "function");
  const write = first.client.assistantHistoryWrite({ operation: "create", conversationId: "00000000-0000-4000-8000-0000000000c2", title: "New chat" });
  first.end();
  const next = startupDeadlineClient(client as unknown as DashboardClient, first);
  next.expire();
  assert.equal(await settledWithin(read), "rejected");
  assert.equal(await settledWithin(write), "pending");
  assert.equal(client.notificationSnapshot, pending);
});

it.each(["expire", "end"] as const)("forwards every month-count state of a startup day stream before and after %s", finish => {
  type DayInput = Parameters<DashboardClient["subscribeDay"]>[0];
  const inputs: DayInput[] = [], delivered: Parameters<DayInput["onDay"]>[] = [], states: Parameters<DayInput["onState"]>[0][] = [];
  let closes = 0;
  const client: DashboardClient = { ...createDashboardClient({ baseUrl: "http://fixture.test" }), subscribeDay: input => {
    inputs.push(input);
    return { select: () => undefined, close: () => { closes += 1; } };
  } };
  const startup = startupDeadlineClient(client);
  startup.client.subscribeDay({ day: EMPTY_DAY.day, onDay: (...delivery) => { delivered.push(delivery); }, onState: state => { states.push(state); } });
  const uncounted = { ...EMPTY_DAY, monthCounts: [] };
  inputs[0].onDay(uncounted, "pc:1", "pending");
  startup[finish]();
  inputs[0].onDay(uncounted, "pc:2", "unavailable");
  inputs[0].onDay(EMPTY_DAY, "pc:3", "ready");
  assert.deepEqual(delivered, [[uncounted, "pc:1", "pending"], [uncounted, "pc:2", "unavailable"], [EMPTY_DAY, "pc:3", "ready"]]);
  assert.equal(closes, 0);
  assert.deepEqual(states, []);
});
