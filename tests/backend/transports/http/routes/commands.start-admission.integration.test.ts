import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, it } from "vitest";
import { DashboardDayWireSchema } from "../../../../../src/models/dashboard/projection.js";
import { searchPartitionDay } from "../../../../../src/models/dashboard/search-calendar.js";
import { StartPlanWireSchema } from "../../../../../src/models/dashboard/start-plan.js";
import { CommandResultSchema, StartCommandRequestSchema } from "../../../../../src/rules/commands/commands.js";
import { ActorIdSchema, LOCAL_OPERATOR_ACTOR_ID } from "../../../../../src/rules/identity/ids.js";
import { appliedRunIds } from "../../../../support/fixtures/operator-command-fixtures.js";
import { type Harness, OPERATOR_JSON_HEADERS, disposeHttpRouteHarness, harness } from "../../../../support/helpers/backend/http-route-harness.js";

afterEach(disposeHttpRouteHarness);

async function post(h: Harness, path: string, body: unknown) {
  return h.app.request(path, { method: "POST", headers: OPERATOR_JSON_HEADERS, body: JSON.stringify(body) });
}

async function startRequest(h: Harness) {
  const response = await post(h, "/api/v1/start-plans", { workflowId: "fixture-graph", dryRun: false,
    submissions: [{ eid: "10800000", mode: "read-only" }, { eid: "10800001", mode: "read-only" }] });
  assert.equal(response.status, 200, await response.clone().text());
  const plan = StartPlanWireSchema.parse(await response.json());
  assert.equal(plan.planned.length, 2);
  return StartCommandRequestSchema.parse({
    commandId: randomUUID(), requestedAt: h.clock.now().toISOString(), requestedBy: LOCAL_OPERATOR_ACTOR_ID,
    source: "run-start", family: "start", type: "start-run", reason: "Synthetic Start admission test",
    target: { workflowId: plan.workflowId, startPlanId: plan.startPlanId, expectedVersion: plan.expectedVersion },
    payload: plan.fingerprints,
  });
}

async function queue(h: Harness) {
  const response = await h.app.request(`/api/v1/dashboard?day=${searchPartitionDay(h.clock.now())}`);
  assert.equal(response.status, 200, await response.clone().text());
  return DashboardDayWireSchema.parse(await response.json());
}

it("an explicit Start on an unused plan creates exactly one session and refresh reads its queued members", async () => {
  let actorId = LOCAL_OPERATOR_ACTOR_ID;
  const h = await harness({ requestIdentity: { identify: () => actorId } });
  const command = await startRequest(h);
  const authority = h.database.authority;
  assert.equal(authority.commands.get(command.commandId), undefined);
  assert.equal(authority.startPlans.get(command.target.startPlanId)?.consumedBy, undefined);
  assert.deepEqual((await queue(h)).queueSurfaces, []);
  actorId = ActorIdSchema.parse("other-operator");
  assert.equal((await post(h, "/api/v1/commands", command)).status, 403);
  assert.equal(authority.commands.get(command.commandId), undefined);
  assert.deepEqual(authority.runSessions.list(), []);
  actorId = LOCAL_OPERATOR_ACTOR_ID;
  const submitted = await post(h, "/api/v1/commands", command);
  assert.equal(submitted.status, 200, await submitted.clone().text());
  const accepted = CommandResultSchema.parse(await submitted.json());
  assert.ok(accepted.state === "applied");
  const ids = [...appliedRunIds(accepted)].sort();
  assert.equal(ids.length, 2);
  assert.equal(authority.startPlans.get(command.target.startPlanId)?.consumedBy?.commandId, command.commandId);
  assert.deepEqual(authority.commandAudits.findByCommand(command.commandId)?.result, accepted);
  const runs = authority.runs.listByWorkflow(command.target.workflowId);
  assert.deepEqual(runs.map(run => run.envelope.runId).sort(), ids);
  assert.ok(runs.every(run => run.lifecycle.state === "queued" && !run.envelope.dryRun));
  assert.equal(authority.runSessions.list().length, 1);
  const position = h.database.changes.capturedChangeKey();
  const day = await queue(h);
  assert.deepEqual(day.queueSurfaces.map(row => row.runId).sort(), ids);
  assert.deepEqual(day.statusCounts, [{ status: "queued", count: 2 }]);
  assert.deepEqual(h.database.changes.capturedChangeKey(), position);
});

it("returns separate recorded answers for the first Start and a second command on the same one-use plan", async () => {
  const h = await harness();
  const command = await startRequest(h);
  const authority = h.database.authority;
  const submitted = await post(h, "/api/v1/commands", command);
  assert.equal(submitted.status, 200, await submitted.clone().text());
  const accepted = CommandResultSchema.parse(await submitted.json());
  assert.equal(accepted.state, "applied");
  const runs = authority.runs.listByWorkflow(command.target.workflowId);
  assert.equal(runs.length, 2);
  assert.equal(authority.runSessions.list().length, 1);
  const second = { ...command, commandId: randomUUID() };
  const duplicate = await post(h, "/api/v1/commands", second);
  assert.equal(duplicate.status, 422);
  const rejected = CommandResultSchema.parse(await duplicate.json());
  assert.ok(rejected.state === "rejected");
  assert.equal(rejected.code, "invalid-state");
  assert.match(rejected.message, /already consumed/);
  assert.deepEqual(authority.runs.listByWorkflow(command.target.workflowId), runs);
  assert.equal(authority.runSessions.list().length, 1);
  const position = h.database.changes.capturedChangeKey();
  for (const [request, result] of [[command, accepted], [second, rejected]] as const) {
    const response = await h.app.request(`/api/v1/start-commands/${request.commandId}`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { state: "recorded", request: { ...request, source: "dashboard" }, result });
  }
  assert.deepEqual(h.database.changes.capturedChangeKey(), position);
});

it("distinguishes an admitted unsettled command from a safely refused command in the normal journal", async () => {
  const h = await harness();
  const command = StartCommandRequestSchema.parse({ ...await startRequest(h), source: "dashboard" });
  const authority = h.database.authority;
  authority.commands.insert(command);
  assert.deepEqual(authority.commands.readForNotice(command.commandId), { request: command, state: "admitted" });
  assert.deepEqual((await queue(h)).queueSurfaces, []);
  const result = CommandResultSchema.parse({ state: "rejected", commandId: command.commandId, code: "policy-refused", message: "Synthetic refusal" });
  authority.commandAudits.insert({ auditId: randomUUID(), request: command, result,
    completedAt: h.clock.now().toISOString(), versionChanges: [], affectedDependencyIds: [] });
  assert.deepEqual(authority.commands.readForNotice(command.commandId), { request: command, state: "refused", result });
  assert.equal(authority.startPlans.get(command.target.startPlanId)?.consumedBy, undefined);
  assert.deepEqual(authority.runSessions.list(), []);
  assert.deepEqual((await queue(h)).queueSurfaces, []);
});

it("concurrent explicit Starts on one plan consume it once and cancellation remains visible on refresh", async () => {
  const h = await harness();
  const command = await startRequest(h);
  const other = { ...command, commandId: randomUUID() };
  const responses = await Promise.all([command, other].map(request => post(h, "/api/v1/commands", request)));
  assert.deepEqual(responses.map(response => response.status).sort(), [200, 422]);
  const results = await Promise.all(responses.map(async response => CommandResultSchema.parse(await response.json())));
  const applied = results.find(result => result.state === "applied");
  assert.ok(applied?.state === "applied");
  const refused = results.find(result => result.state === "rejected");
  assert.ok(refused?.state === "rejected");
  assert.equal(refused.code, "invalid-state");
  const authority = h.database.authority;
  assert.equal(authority.startPlans.get(command.target.startPlanId)?.consumedBy?.commandId, applied.commandId);
  const runs = authority.runs.listByWorkflow(command.target.workflowId);
  assert.equal(runs.length, 2);
  assert.equal(authority.runSessions.list().length, 1);
  const [root] = runs;
  const cancel = await post(h, "/api/v1/commands", { family: "run", type: "cancel", source: "run-detail",
    requestedBy: LOCAL_OPERATOR_ACTOR_ID, requestedAt: h.clock.now().toISOString(), commandId: randomUUID(),
    target: { runId: root.envelope.runId, expectedVersion: root.version } });
  assert.equal(cancel.status, 200, await cancel.clone().text());
  assert.equal(CommandResultSchema.parse(await cancel.json()).state, "applied");
  const current = authority.runs.get(root.envelope.runId);
  assert.ok(current?.lifecycle.state === "terminal" && current.lifecycle.outcome === "cancelled");
  assert.ok(current.version > root.version);
  assert.deepEqual((await queue(h)).queueSurfaces.map(row => ({ id: row.runId, status: row.status })).sort((a, b) => a.id.localeCompare(b.id)),
    runs.map(run => ({ id: run.envelope.runId, status: run.envelope.runId === root.envelope.runId ? "cancelled" : "queued" })).sort((a, b) => a.id.localeCompare(b.id)));
  assert.equal(authority.runs.listByWorkflow(command.target.workflowId).length, 2);
  assert.equal(authority.runSessions.list().length, 1);
});
