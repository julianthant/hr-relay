import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, it } from "vitest";
import { StartCommandResultWireSchema, startCommandFingerprint } from "../../../../../src/models/dashboard/start-command-result.js";
import { StartPlanWireSchema } from "../../../../../src/models/dashboard/start-plan.js";
import { CommandResultSchema, StartCommandRequestSchema } from "../../../../../src/rules/commands/commands.js";
import { ActorIdSchema, LOCAL_OPERATOR_ACTOR_ID } from "../../../../../src/rules/identity/ids.js";
import { OPERATOR_JSON_HEADERS, disposeHttpRouteHarness, harness } from "../../../../support/helpers/backend/http-route-harness.js";

afterEach(disposeHttpRouteHarness);

type Harness = Awaited<ReturnType<typeof harness>>;
type Start = ReturnType<typeof StartCommandRequestSchema.parse>;

function post(h: Harness, path: string, body: unknown) {
  return h.app.request(path, { method: "POST", headers: OPERATOR_JSON_HEADERS, body: JSON.stringify(body) });
}

async function startRequest(h: Harness) {
  const response = await post(h, "/api/v1/start-plans", { workflowId: "fixture-graph", dryRun: false,
    submissions: [{ eid: "10800000", mode: "read-only" }, { eid: "10800001", mode: "read-only" }] });
  assert.equal(response.status, 200, await response.clone().text());
  const plan = StartPlanWireSchema.parse(await response.json());
  assert.equal(plan.planned.length, 2);
  return StartCommandRequestSchema.parse({
    commandId: randomUUID(), requestedAt: "2026-01-01T00:00:00.000Z", requestedBy: LOCAL_OPERATOR_ACTOR_ID,
    source: "run-start", family: "start", type: "start-run", reason: "Synthetic Start receipt test",
    target: { workflowId: plan.workflowId, startPlanId: plan.startPlanId, expectedVersion: plan.expectedVersion },
    payload: plan.fingerprints,
  });
}

function resultPath(command: Start, dryRun = false) {
  return `/api/v1/run-commands/${command.commandId}/start-result?commandFingerprint=${startCommandFingerprint(command)}&dryRun=${String(dryRun)}`;
}

async function unavailable(h: Harness, command: Start, dryRun = false) {
  const response = await h.app.request(resultPath(command, dryRun));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { state: "unavailable" });
}

it("reads the exact accepted Start after one POST and leaves the command and authority untouched", async () => {
  let actorId = LOCAL_OPERATOR_ACTOR_ID;
  const h = await harness({ requestIdentity: { identify: () => actorId } });
  const command = await startRequest(h);
  await unavailable(h, command);
  assert.equal(h.database.authority.commands.get(command.commandId), undefined);
  const submitted = await post(h, "/api/v1/commands", command);
  assert.equal(submitted.status, 200, await submitted.clone().text());
  const accepted = CommandResultSchema.parse(await submitted.json());
  assert.ok(accepted.state === "applied");
  assert.equal(accepted.affectedTargets.filter(target => target.family === "run").length, 2);
  const position = h.database.changes.capturedChangeKey();

  const response = await h.app.request(resultPath(command));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const receipt = StartCommandResultWireSchema.parse(await response.json());
  assert.deepEqual(receipt, { state: "recorded", commandFingerprint: startCommandFingerprint(command), dryRun: false,
    result: { state: "applied", commandId: command.commandId, affectedTargets: accepted.affectedTargets } });
  await unavailable(h, command, true);
  await unavailable(h, { ...command, reason: "Different intent" });
  actorId = ActorIdSchema.parse("other-operator");
  await unavailable(h, command);
  assert.deepEqual(h.database.changes.capturedChangeKey(), position);
});

it("keeps a journaled but unsettled or refused Start inconclusive", async () => {
  const h = await harness();
  const command = { ...await startRequest(h), source: "dashboard" };
  h.database.authority.commands.insert(command);
  await unavailable(h, command);
  h.database.authority.commandAudits.insert({ auditId: randomUUID(), request: command,
    result: { state: "rejected", commandId: command.commandId, code: "policy-refused", message: "Synthetic refusal" },
    completedAt: h.clock.now().toISOString(), versionChanges: [], affectedDependencyIds: [] });
  await unavailable(h, command);
});

it.each(["unbacked run", "different audit target", "duplicate run"])(
  "keeps misleading affected targets inconclusive with a consumed plan and accepted audit: %s", async mismatch => {
    const h = await harness();
    const command = { ...await startRequest(h), source: "dashboard" };
    const now = h.clock.now().toISOString();
    const planTarget = { family: "start", ...command.target };
    const runTarget = { family: "run", runId: randomUUID() };
    const changedRunTarget = mismatch === "different audit target" ? { ...runTarget, runId: randomUUID() } : runTarget;
    const runChange = { target: changedRunTarget, before: 0, after: 1 };
    const repeated = mismatch === "duplicate run";
    h.database.withAuthorityTransaction(authority => {
      authority.commands.insert(command);
      const consumed = authority.startPlans.consume({ startPlanId: command.target.startPlanId, expectedVersion: command.target.expectedVersion,
        ...command.payload, commandId: command.commandId, now });
      assert.equal(consumed.state, "consumed");
      authority.commandAudits.insert({ auditId: randomUUID(), request: command,
        result: { state: "applied", commandId: command.commandId, affectedTargets: [planTarget, runTarget, ...(repeated ? [runTarget] : [])] },
        completedAt: now, versionChanges: [{ target: planTarget, before: command.target.expectedVersion, after: command.target.expectedVersion + 1 },
          runChange, ...(repeated ? [runChange] : [])], affectedDependencyIds: [] });
    });
    await unavailable(h, command);
  });

it("rejects missing, duplicate and malformed receipt lookup fields", async () => {
  const h = await harness();
  const command = await startRequest(h);
  const valid = resultPath(command);
  for (const path of [valid.split("?")[0], `${valid}&dryRun=true`, valid.replace("dryRun=false", "dryRun=0"),
    valid.replace(command.commandId, "malformed"), `${valid}&actorId=local-operator`]) {
    const response = await h.app.request(path);
    assert.equal(response.status, 400, path);
  }
});
