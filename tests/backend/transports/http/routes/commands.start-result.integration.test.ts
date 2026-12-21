import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, it } from "vitest";
import { StartCommandResultWireSchema, startCommandFingerprint } from "../../../../../src/models/dashboard/start-command-result.js";
import { StartPlanWireSchema } from "../../../../../src/models/dashboard/start-plan.js";
import { RunRecordSchema } from "../../../../../src/models/run/record.js";
import { CommandResultSchema, StartCommandRequestSchema } from "../../../../../src/rules/commands/commands.js";
import { lifecycleCommandId } from "../../../../../src/rules/identity/identifiers.js";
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
  const command = StartCommandRequestSchema.parse({ ...await startRequest(h), source: "dashboard" });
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
    const command = StartCommandRequestSchema.parse({ ...await startRequest(h), source: "dashboard" });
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

it.each(["inflated creation revision", "missing creation audit", "different creation slot", "extra root posing as Retry"] as const)(
  "refuses corrupt historical Start evidence after cancellation: %s", async fault => {
    const h = await harness();
    const command = await startRequest(h);
    const submitted = await post(h, "/api/v1/commands", command);
    assert.equal(submitted.status, 200, await submitted.clone().text());
    const result = CommandResultSchema.parse(await submitted.json());
    assert.ok(result.state === "applied");
    const [target] = result.affectedTargets.filter(row => row.family === "run");
    assert.ok(target);
    const authority = h.database.authority;
    const root = authority.runs.get(target.runId);
    assert.ok(root?.sessionId);
    const cancel = await post(h, "/api/v1/commands", { family: "run", type: "cancel", source: "run-detail",
      requestedBy: LOCAL_OPERATOR_ACTOR_ID, requestedAt: h.clock.now().toISOString(), commandId: randomUUID(),
      target: { runId: target.runId, expectedVersion: root.version } });
    assert.equal(cancel.status, 200, await cancel.clone().text());
    assert.equal(CommandResultSchema.parse(await cancel.json()).state, "applied");
    const current = authority.runs.get(target.runId);
    assert.ok(current?.lifecycle.state === "terminal" && current.lifecycle.outcome === "cancelled");
    assert.ok(current.version > root.version);
    const position = h.database.changes.capturedChangeKey();
    const response = await h.app.request(resultPath(command));
    assert.equal(response.status, 200);
    assert.deepEqual(StartCommandResultWireSchema.parse(await response.json()),
      { state: "recorded", commandFingerprint: startCommandFingerprint(command), dryRun: false, result });
    const createId = lifecycleCommandId("operator-create", { commandId: command.commandId, entry: 0 });
    const otherCreateId = lifecycleCommandId("operator-create", { commandId: command.commandId, entry: 1 });
    const extra = RunRecordSchema.parse({ ...root, envelope: { ...root.envelope, runId: randomUUID(),
      retryOf: root.envelope.runId, attempt: root.envelope.attempt + 1 } });
    Object.defineProperty(h.database, "authority", { value: { ...authority,
      commandAudits: { ...authority.commandAudits, findByCommand: id => {
        const audit = authority.commandAudits.findByCommand(id);
        if (id !== command.commandId || audit === undefined || fault !== "inflated creation revision") return audit;
        return { ...audit, versionChanges: audit.versionChanges.map(change => change.target.family === "run"
          && change.target.runId === target.runId ? { ...change, after: current.version } : change) };
      } },
      lifecycleJournal: { ...authority.lifecycleJournal, findAuditByCommand: id => {
        if (id !== createId) return authority.lifecycleJournal.findAuditByCommand(id);
        if (fault === "missing creation audit") return undefined;
        return authority.lifecycleJournal.findAuditByCommand(fault === "different creation slot" ? otherCreateId : id);
      } },
      runs: { ...authority.runs, listBySession: id => {
        const members = authority.runs.listBySession(id);
        return fault === "extra root posing as Retry" ? [...members, extra] : members;
      } },
    } satisfies Harness["database"]["authority"] });
    try {
      await unavailable(h, command);
      assert.deepEqual(h.database.changes.capturedChangeKey(), position);
    } finally {
      Object.defineProperty(h.database, "authority", { value: authority });
    }
  });
