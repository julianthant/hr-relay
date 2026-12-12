import assert from "node:assert/strict";
import { CommandExecutor, type CommandExecutionOptions, type CommandExecutionScope, type CommandOutcome } from "../../../../src/dashboard/app/commands/command-executor.js";
import { createSharedCommands } from "../../../../src/dashboard/client/commands/shared-commands.js";
import { createDashboardTransport } from "../../../../src/dashboard/client/transport.js";
import { CommandRequestSchema, BulkRunCommandRequestSchema, type CommandRequest, type BulkRunCommandRequest } from "../../../../src/rules/commands/commands.js";
import { deriveBulkChildCommandId } from "../../../../src/rules/commands/command-groups.js";

export const id = (n: number) => `${String(n).padStart(8, "0")}-1111-4111-8111-111111111111`;
export const RUN = id(1);
export const OTHER = id(2);
export function command(n = 10, runId = RUN, expectedVersion = 1) {
  return CommandRequestSchema.parse({ commandId: id(n), requestedAt: "2026-08-03T12:00:00.000Z", requestedBy: "local-operator",
    source: "dashboard", family: "run", type: "cancel", target: { runId, expectedVersion } });
}
export function bulk(n = 20, runIds = [RUN, OTHER]) {
  const { target: _target, ...envelope } = command(n);
  return BulkRunCommandRequestSchema.parse({ ...envelope, bulkCommandId: id(n),
    targets: runIds.map(runId => ({ runId, expectedVersion: 1 })), mode: "best-effort" });
}
export function deferred<Value>() {
  let resolve!: (value: Value) => void;
  let reject!: (cause: unknown) => void;
  const promise = new Promise<Value>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
export function landing(request: CommandRequest) {
  assert.equal(request.family, "run");
  if (request.family !== "run") assert.fail("expected run");
  return { state: "applied", commandId: request.commandId, affectedTargets: [{ family: "run", runId: request.target.runId }] };
}
export function vector(request: BulkRunCommandRequest) {
  return { state: "vector", bulkCommandId: request.bulkCommandId, type: request.type, requestedCount: request.targets.length,
    results: request.targets.map(target => ({ outcome: "applied", runId: target.runId,
      commandId: deriveBulkChildCommandId(request.bulkCommandId, target.runId), replayed: false, detail: "private server prose" })) };
}
export function harness() {
  const sent: string[] = [];
  const state = new Map<string, { version: number; cancelled: boolean }>();
  let reply: ((request: CommandRequest | BulkRunCommandRequest) => unknown) | undefined;
  const client = createSharedCommands(createDashboardTransport({ baseUrl: "http://fixture.test", fetchImpl: async (_url, init) => {
    if (typeof init?.body !== "string") assert.fail("JSON command body missing");
    const body = init.body; sent.push(body);
    const input: unknown = JSON.parse(body);
    const request = typeof input === "object" && input !== null && "targets" in input
      ? BulkRunCommandRequestSchema.parse(input) : CommandRequestSchema.parse(input);
    if (reply) { const response = await reply(request); return response instanceof Response ? response : Response.json(response); }
    const targets = "targets" in request ? request.targets : request.family === "run" ? [request.target] : [];
    for (const target of targets) state.set(target.runId, { version: target.expectedVersion + 1, cancelled: true });
    return Response.json("targets" in request ? vector(request) : landing(request));
  } }));
  let scope: CommandExecutionScope | undefined = { actorId: "local-operator", client, authority: {}, dayRequest: {} };
  const executor = new CommandExecutor(() => scope);
  const published: CommandOutcome[] = [];
  const options = (): CommandExecutionOptions => {
    assert.ok(scope);
    return { scope, publish: value => published.push(value), readback: async (request, result) => {
      if (request.family !== "run") return { state: "mismatch", evidence: state };
      const observed = state.get(request.target.runId);
      const legal = "affectedTargets" in result ? result.affectedTargets.every(target => target.family === "run" && target.runId === request.target.runId) : true;
      return observed?.version === request.target.expectedVersion + 1 && observed.cancelled && legal
        ? { state: "matched", evidence: { runId: request.target.runId, ...observed } }
        : { state: "mismatch", evidence: observed };
    } };
  };
  return { executor, sent, state, client, published, options,
    setReply(value: typeof reply) { reply = value; },
    scope: () => scope,
    replaceScope(value: CommandExecutionScope | undefined) { scope = value; } };
}
