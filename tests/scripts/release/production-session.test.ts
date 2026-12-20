import assert from "node:assert/strict";
import { afterEach, expect, it, vi } from "vitest";
import { ApplicationCommandRequestSchema } from "../../../src/rules/commands/commands.js";
import { openProductionSession, quitIdleDashboard } from "../../../scripts/release/production-session.js";

const pause = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("node:timers/promises", async importOriginal => ({
  ...await importOriginal<typeof import("node:timers/promises")>(), setTimeout: pause,
}));

const origin = "http://127.0.0.1:3938";
const installed = { kind: "installed", profile: "production" };
const active = { state: "active", profileId: "11111111-1111-4111-8111-111111111111", epoch: 3, duoState: "ready" };
const idle = { runtimeGeneration: 4, state: "ready", pause: "running", targets: [], update: "idle" };
const session = "active." + "b".repeat(64);
const headers = { "x-relay-session": session };
const opened = () => Response.json(active, { headers });

afterEach(() => {
  vi.unstubAllGlobals();
  pause.mockClear();
});

function transport(...responses: Response[]) {
  const send = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async () => {
    const response = responses.shift();
    if (response === undefined) throw new Error("Interrupted read");
    return response;
  });
  vi.stubGlobal("fetch", send);
  return send;
}

it("quits only through the issued production session after a fresh empty lifecycle and matching receipt", async () => {
  const busy = { ...idle, targets: [{ runId: active.profileId, expectedVersion: 1 }] };
  const send = transport();
  const replies = [Response.json(installed), opened(), Response.json(active), Response.json(busy), Response.json(idle)];
  send.mockImplementation(async (_url, init) => {
    const reply = replies.shift();
    if (reply) return reply;
    assert(typeof init.body === "string");
    const command = ApplicationCommandRequestSchema.parse(JSON.parse(init.body));
    expect(command).toMatchObject({ type: "pause-all-and-quit", target: { runtimeGeneration: 4 }, payload: { confirmed: true, targets: [] } });
    return Response.json({ state: "applied", commandId: command.commandId, affectedTargets: [{ family: "application", runtimeGeneration: 4 }] });
  });
  const report = vi.fn();
  const verify = vi.fn(async (_requestedAt: string) => {});
  const beforeQuit = vi.fn(() => verify);
  const confirm = await quitIdleDashboard(vi.fn(), report, beforeQuit);
  expect(beforeQuit).toHaveBeenCalledWith(active.profileId);
  expect(verify).not.toHaveBeenCalled();
  await confirm();
  const body = send.mock.calls[5][1].body;
  assert(typeof body === "string");
  expect(verify).toHaveBeenCalledWith(ApplicationCommandRequestSchema.parse(JSON.parse(body)).requestedAt);
  expect(report).toHaveBeenCalledOnce();
  expect(pause).toHaveBeenCalledExactlyOnceWith(1000);
  expect(send.mock.calls.map(([url]) => url)).toEqual([
    "environment", "profile/state", "profile/state", "application-lifecycle", "application-lifecycle", "commands",
  ].map(path => origin + "/api/v1/" + path));
  for (const [index, [, init]] of send.mock.calls.entries()) {
    expect(init.redirect).toBe("error");
    expect(init.method).toBe(index === 5 ? "POST" : "GET");
    expect(init.headers).toEqual({ origin, ...(index >= 2 ? headers : {}), ...(index === 5 ? { "content-type": "application/json" } : {}) });
  }
});

it.each([
  ["a different environment", () => [Response.json({ kind: "installed", profile: "staging" })]],
  ["a sample", () => [Response.json({ ...installed, scenario: "empty" })]],
  ["a failed environment read", () => [Response.json(installed, { status: 503 })]],
  ["an ambiguous workspace", () => [Response.json(installed), Response.json({ state: "refused", code: "PROFILE_MULTIPLE_PEOPLE" }, { headers })]],
  ["unknown fields", () => [Response.json(installed), Response.json({ ...active, extra: true }, { headers })]],
  ["no credential", () => [Response.json(installed), Response.json(active)]],
  ["a draft", () => [Response.json(installed), Response.json(active, { headers: { "x-relay-session": "draft." + "b".repeat(64) } })]],
  ["a duplicate credential", () => [Response.json(installed), Response.json(active, { headers: { "x-relay-session": session + ", " + session } })]],
  ["an interrupted confirmation", () => [Response.json(installed), opened(), Response.error()]],
  ["a refused confirmation", () => [Response.json(installed), opened(), Response.json(active, { status: 403 })]],
  ["a changed epoch", () => [Response.json(installed), opened(), Response.json({ ...active, epoch: 4 })]],
  ["a changed workspace", () => [Response.json(installed), opened(), Response.json({ ...active, profileId: "22222222-2222-4222-8222-222222222222" })]],
  ["a replacement credential", () => [Response.json(installed), opened(), opened()]],
  ["a stale session", () => [Response.json(installed), opened(), Response.json({ state: "signed-out" })]],
  ["malformed state", () => [Response.json(installed), new Response("{")]],
] as const)("stops before lifecycle on %s", async (_problem, replies) => {
  const responses = replies();
  const send = transport(...responses);
  await expect(quitIdleDashboard(vi.fn(), vi.fn(), () => vi.fn())).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(responses.length);
  expect(send.mock.calls.every(([url]) => url.endsWith("/environment") || url.endsWith("/profile/state"))).toBe(true);
});

it.each([
  { state: "quitting" }, { quitUnavailable: true }, { targets: null }, { runtimeGeneration: 0 },
])("requires available idle evidence before quit with %j", async change => {
  const send = transport(Response.json(installed), opened(), Response.json(active), Response.json({ ...idle, ...change }));
  await expect(quitIdleDashboard(vi.fn(), vi.fn(), () => vi.fn())).rejects.toThrow("quit is unavailable");
  expect(send).toHaveBeenCalledTimes(4);
});

it.each(["lost", "wrong command", "wrong generation", "pending", "failed status"])("never repeats a quit with %s evidence", async problem => {
  const replies = [Response.json(installed), opened(), Response.json(active), Response.json(idle)];
  const send = transport();
  send.mockImplementation(async (_url, init) => {
    const reply = replies.shift();
    if (reply) return reply;
    if (problem === "lost") throw new Error("Lost response");
    assert(typeof init.body === "string");
    const command = ApplicationCommandRequestSchema.parse(JSON.parse(init.body));
    const commandId = problem === "wrong command" ? active.profileId : command.commandId;
    if (problem === "pending") return Response.json({ commandId, state: "pending" });
    const runtimeGeneration = problem === "wrong generation" ? 5 : 4;
    return Response.json({ commandId, state: "applied", affectedTargets: [{ family: "application", runtimeGeneration }] },
      { status: problem === "failed status" ? 500 : 200 });
  });
  await expect(quitIdleDashboard(vi.fn(), vi.fn(), () => vi.fn())).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(5);
});

it("checks listener ownership again before sending a bound lookup request", async () => {
  const send = transport(Response.json(installed), opened(), Response.json(active));
  const owner = vi.fn();
  const client = await openProductionSession(owner);
  owner.mockImplementation(() => { throw new Error("Listener changed"); });
  await expect(client.query("/api/v1/start-plans", "{}")).rejects.toThrow("Listener changed");
  expect(send).toHaveBeenCalledTimes(3);
});
