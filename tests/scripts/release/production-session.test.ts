import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApplicationCommandRequestSchema } from "../../../src/rules/commands/commands.js";
import { openProductionSession, quitIdleDashboard } from "../../../scripts/release/production-session.js";
import { assertNoOutstandingShutdownQuit } from "../../../scripts/release/production-backup.js";
import { applicationDataWorkspace } from "../../../src/backend/app/config/runtime-isolation.js";

const pause = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("node:timers/promises", async importOriginal => ({
  ...await importOriginal<typeof import("node:timers/promises")>(), setTimeout: pause,
}));
vi.mock("../../../src/backend/app/config/runtime-isolation.js", async original => ({
  ...await original<typeof import("../../../src/backend/app/config/runtime-isolation.js")>(), applicationDataWorkspace: vi.fn(),
}));

const origin = "http://127.0.0.1:3938";
const installed = { kind: "installed", profile: "production" };
const active = { state: "active", profileId: "11111111-1111-4111-8111-111111111111", epoch: 3, duoState: "ready" };
const idle = { runtimeGeneration: 4, state: "ready", pause: "running", targets: [], update: "idle" };
const session = "active." + "b".repeat(64);
const headers = { "x-relay-session": session };
const opened = () => Response.json(active, { headers });
const installationId = "22222222-2222-4222-8222-222222222222";
let workspace: string;

beforeEach(() => {
  workspace = mkdtempSync(join(realpathSync(tmpdir()), "release-session-"));
  vi.mocked(applicationDataWorkspace).mockReturnValue(workspace);
  const control = join(workspace, ".tracker", "control");
  mkdirSync(control, { recursive: true, mode: 0o700 });
  writeFileSync(join(control, "installation.json"), JSON.stringify({ schemaVersion: 1, installationId, workspace }), { mode: 0o600 });
});

afterEach(() => {
  rmSync(workspace, { recursive: true, force: true });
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
  const replies = [Response.json(installed), opened(), Response.json(active), Response.json(busy), Response.json(idle), Response.json(active)];
  send.mockImplementation(async (_url, init) => {
    const reply = replies.shift();
    if (reply) return reply;
    assert(typeof init.body === "string");
    const command = ApplicationCommandRequestSchema.parse(JSON.parse(init.body));
    expect(command).toMatchObject({ type: "pause-all-and-quit", target: { runtimeGeneration: 4 }, payload: { confirmed: true, targets: [] } });
    const intent: unknown = JSON.parse(readFileSync(join(workspace, ".tracker", "control", "release-quit-hold", "intent.json"), "utf8"));
    expect(intent).toEqual({ schemaVersion: 1, workspace, installationId, profileId: active.profileId, epoch: active.epoch,
      runtimeGeneration: idle.runtimeGeneration, commandId: command.commandId, requestedAt: command.requestedAt, prior: [] });
    return Response.json({ state: "applied", commandId: command.commandId, affectedTargets: [{ family: "application", runtimeGeneration: 4 }] });
  });
  const report = vi.fn();
  const confirm = await quitIdleDashboard(vi.fn(), report);
  expect(assertNoOutstandingShutdownQuit).toThrow("outstanding release quit");
  await expect(confirm(vi.fn())).rejects.toThrow("Could not verify the shutdown backup");
  expect(report).toHaveBeenCalledOnce();
  expect(pause).toHaveBeenCalledExactlyOnceWith(1000);
  expect(send.mock.calls.map(([url]) => url)).toEqual([
    "environment", "profile/state", "profile/state", "application-lifecycle", "application-lifecycle", "profile/state", "commands",
  ].map(path => origin + "/api/v1/" + path));
  for (const [index, [, init]] of send.mock.calls.entries()) {
    expect(init.redirect).toBe("error");
    expect(init.method).toBe(index === 6 ? "POST" : "GET");
    expect(init.headers).toEqual({ origin, ...(index >= 2 ? headers : {}), ...(index === 6 ? { "content-type": "application/json" } : {}) });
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
  await expect(quitIdleDashboard(vi.fn(), vi.fn())).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(responses.length);
  expect(send.mock.calls.every(([url]) => url.endsWith("/environment") || url.endsWith("/profile/state"))).toBe(true);
});

it.each([
  { state: "quitting" }, { quitUnavailable: true }, { targets: null }, { runtimeGeneration: 0 },
])("requires available idle evidence before quit with %j", async change => {
  const send = transport(Response.json(installed), opened(), Response.json(active), Response.json({ ...idle, ...change }));
  await expect(quitIdleDashboard(vi.fn(), vi.fn())).rejects.toThrow("quit is unavailable");
  expect(send).toHaveBeenCalledTimes(4);
});

it.each([
  "lost", "wrong command", "wrong generation", "pending", "failed status", "replayed", "replacement credential",
])("never repeats a quit with %s evidence", async problem => {
  const replies = [Response.json(installed), opened(), Response.json(active), Response.json(idle), Response.json(active)];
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
    return Response.json({ commandId, state: problem === "replayed" ? "already-applied" : "applied",
      affectedTargets: [{ family: "application", runtimeGeneration }] },
    { status: problem === "failed status" ? 500 : 200, ...(problem === "replacement credential" ? { headers } : {}) });
  });
  await expect(quitIdleDashboard(vi.fn(), vi.fn())).rejects.toThrow("lacks a proved outcome");
  expect(assertNoOutstandingShutdownQuit).toThrow("outstanding release quit");
  await expect(quitIdleDashboard(vi.fn(), vi.fn())).rejects.toThrow("outstanding release quit");
  expect(send).toHaveBeenCalledTimes(6);
});

it.each(["confirmed", "changed generation", "different rejection"])("handles a %s quit precondition rejection", async problem => {
  const initial = [Response.json(installed), opened(), Response.json(active), Response.json(idle), Response.json(active)];
  const busy = { ...idle, runtimeGeneration: problem === "changed generation" ? 5 : 4,
    targets: [{ runId: active.profileId, expectedVersion: 1 }] };
  const reads = [Response.json(busy), Response.json(active), Response.json(idle), Response.json(active)];
  const commands: string[] = [];
  const send = transport();
  send.mockImplementation(async (_url, init) => {
    const reply = initial.shift();
    if (reply) return reply;
    if (init.method === "GET") {
      const read = reads.shift();
      assert(read !== undefined);
      return read;
    }
    assert(typeof init.body === "string");
    const { commandId } = ApplicationCommandRequestSchema.parse(JSON.parse(init.body));
    commands.push(commandId);
    expect(assertNoOutstandingShutdownQuit).toThrow("outstanding release quit");
    if (commands.length === 2) return Response.json({ state: "applied", commandId,
      affectedTargets: [{ family: "application", runtimeGeneration: 4 }] });
    return Response.json({ state: "rejected", commandId, code: "policy-refused",
      message: problem === "different rejection" ? "Relay is pausing work to quit." : "Active run membership changed; reload before pausing all." },
    { status: 422 });
  });
  const quit = quitIdleDashboard(vi.fn(), vi.fn());
  if (problem === "confirmed") await expect(quit).resolves.toBeTypeOf("function");
  else await expect(quit).rejects.toThrow("lacks a proved outcome");
  expect(new Set(commands).size).toBe(problem === "confirmed" ? 2 : 1);
  expect(assertNoOutstandingShutdownQuit).toThrow("outstanding release quit");
});

it("checks listener ownership again before sending a bound lookup request", async () => {
  const send = transport(Response.json(installed), opened(), Response.json(active));
  const owner = vi.fn();
  const client = await openProductionSession(owner);
  owner.mockImplementation(() => { throw new Error("Listener changed"); });
  await expect(client.query("/api/v1/start-plans", "{}")).rejects.toThrow("Listener changed");
  expect(send).toHaveBeenCalledTimes(3);
});
