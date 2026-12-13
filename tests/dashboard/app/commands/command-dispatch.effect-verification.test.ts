import { type DashboardClient, createDashboardClient } from "../../../../src/dashboard/client/index.js";
import { verifyShellCommandEffect } from "../../../../src/dashboard/app/commands/command-dispatch.js";
import { RunDetailWireSchema } from "../../../../src/models/dashboard/run-detail.js";
import { lifecycleCommandId } from "../../../../src/rules/commands/lifecycle-command-id.js";
import { CommandRequestSchema, CommandResultSchema, DashboardCommandRequestSchema } from "../../../../src/rules/commands/commands.js";
import { createDashboardModelFixtures } from "../../../support/helpers/dashboard-model-fixtures.js";
import assert from "node:assert/strict";
import { it } from "vitest";

const NOW = "2026-08-14T17:00:00.000Z";

const runId = (n: number): string =>
  `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`;

const CONTEXT = { actorId: "local-operator", source: "run-detail" } as const;

it("verifies child retry through the exact replacement and immutable source, including hidden page children", async () => {
  const f = createDashboardModelFixtures();
  const source = RunDetailWireSchema.parse({ ...f.DETAIL, header: { ...f.DETAIL.header, parentRunId: runId(8), status: "failed" } });
  const next = RunDetailWireSchema.parse({ ...source, runId: runId(9), rowRevision: 1,
    header: { ...source.header, runId: runId(9), retryOf: source.runId, attempt: source.header.attempt + 1, status: "running" } });
  let observed = next;
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async input => {
    const path = new URL(String(input)).pathname;
    assert.match(path, /\/runs\//u);
    return Response.json(path.endsWith(source.runId) ? source : observed);
  } });
  const command = CommandRequestSchema.parse({ commandId: runId(7), requestedAt: NOW, requestedBy: CONTEXT.actorId, source: CONTEXT.source,
    family: "run", type: "retry", target: { runId: source.runId, expectedVersion: source.rowRevision } });
  const reply = CommandResultSchema.parse({ state: "applied", commandId: command.commandId,
    affectedTargets: [{ family: "run", runId: source.runId }, { family: "run", runId: next.runId }] });
  assert.ok(reply.state === "applied");
  assert.equal((await verifyShellCommandEffect(client, f.DAY.day, command, reply)).state, "matched");
  const parent = RunDetailWireSchema.parse({ ...f.DETAIL, runId: runId(8), rowRevision: 8,
    header: { ...f.DETAIL.header, runId: runId(8), status: "running" } });
  const parentClient = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async input => {
    const path = new URL(String(input)).pathname;
    const foreign = RunDetailWireSchema.parse({ ...f.DETAIL, runId: runId(6), header: { ...f.DETAIL.header, runId: runId(6) } });
    return Response.json(path.endsWith(parent.runId) ? parent : path.endsWith(source.runId) ? source : path.endsWith(observed.runId) ? observed : foreign);
  } });
  const refreshReply = CommandResultSchema.parse({ ...reply, affectedTargets: [...reply.affectedTargets, { family: "run", runId: parent.runId }] });
  assert.equal((await verifyShellCommandEffect(parentClient, f.DAY.day, command, refreshReply)).state, "matched");
  for (const targets of [
    [...reply.affectedTargets, { family: "run", runId: runId(6) }],
    [...reply.affectedTargets, { family: "run", runId: next.runId }],
    [{ family: "run", runId: parent.runId }, { family: "run", runId: next.runId }],
  ]) {
    const malformed = CommandResultSchema.parse({ ...reply, affectedTargets: targets });
    assert.equal((await verifyShellCommandEffect(parentClient, f.DAY.day, command, malformed)).state, "mismatch");
  }
  for (const header of [{ ...next.header, retryOf: runId(6) }, { ...next.header, parentRunId: runId(6) },
    { ...next.header, attempt: source.header.attempt }, { ...next.header, workflowId: "other-workflow" }]) {
    observed = RunDetailWireSchema.parse({ ...next, header });
    assert.equal((await verifyShellCommandEffect(client, f.DAY.day, command, reply)).state, "mismatch");
  }
});

it("verifies a gate-arm answer only against the gate resolved approved by the same requester at a newer revision", async () => {
  const request = DashboardCommandRequestSchema.parse({ family: "gate", type: "answer-gate-arm", commandId: runId(7), requestedAt: NOW, requestedBy: CONTEXT.actorId,
    source: CONTEXT.source, target: { runId: runId(1), gateId: "hire-review", expectedVersion: 3 }, payload: { arm: "new-hire" } });
  const reply = CommandResultSchema.parse({ state: "applied", commandId: request.commandId, affectedTargets: [{ family: "run", runId: runId(1) }] });
  const gate = { state: "resolved", nodeId: "hire-review", resolution: "approved", resolvedBy: CONTEXT.actorId };
  for (const [detail, expected] of [[{ rowRevision: 4, gate }, "matched"], [{ rowRevision: 3, gate }, "mismatch"],
    [{ rowRevision: 4, gate: { ...gate, resolvedBy: "someone-else" } }, "mismatch"], [{ rowRevision: 4, gate: { ...gate, resolution: "rejected" } }, "mismatch"],
    [{ rowRevision: 4, gate: { state: "open", nodeId: "hire-review" } }, "mismatch"]] as const) {
    const client = { runDetail: async () => detail } as unknown as DashboardClient;
    assert.equal((await verifyShellCommandEffect(client, "2026-08-14", request, reply)).state, expected);
  }
});

it("confirms cascade deletion only through the exact lifecycle tombstone provenance", async () => {
  const runId = "11111111-1111-4111-8111-111111111111";
  const childId = "22222222-2222-4222-8222-222222222222";
  const command = CommandRequestSchema.parse({ family: "run", type: "delete", commandId: "33333333-3333-4333-8333-333333333333",
    requestedBy: "local-operator", requestedAt: "2026-08-03T12:00:00.000Z", source: "queue", target: { runId, expectedVersion: 2 } });
  const expected = lifecycleCommandId("operator-delete", command.commandId);
  let childCommandId = expected;
  let absent = false;
  const reads: string[] = [];
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async url => {
    const target = url.includes(childId) ? childId : runId;
    reads.push(target);
    const selected = absent ? { state: "absent", disposition: "absent", runId: target }
      : { state: "deleted", disposition: "deleted", runId: target, commandId: target === childId ? childCommandId : expected,
        workflowId: "person-lookup", itemId: "44444444-4444-4444-8444-444444444444", attempt: 1, deletedAt: "2026-08-03T12:00:00.000Z" };
    return Response.json({ schemaVersion: 1, state: "unavailable", selected, reason: "item-identity-unknown" });
  } });
  const reply = CommandResultSchema.parse({ state: "applied", commandId: command.commandId,
    affectedTargets: [{ family: "run", runId }, { family: "run", runId: childId }] });
  assert.equal((await verifyShellCommandEffect(client, "2026-08-03", command, reply)).state, "matched");
  assert.deepEqual(reads, [runId, childId]);
  childCommandId = lifecycleCommandId("operator-delete", "55555555-5555-4555-8555-555555555555");
  assert.equal((await verifyShellCommandEffect(client, "2026-08-03", command, reply)).state, "mismatch");
  absent = true;
  assert.equal((await verifyShellCommandEffect(client, "2026-08-03", command, reply)).state, "mismatch", "absence alone cannot prove deletion");
});

it("reads a rename back from the served name and treats an empty name as the default", async () => {
  const { FIXTURE_DAY_WIRE } = await import("../../../support/fixtures/dashboard/fixture-queue.js");
  const root = FIXTURE_DAY_WIRE.queueSurfaces.find((row) => row.parent === null);
  assert.ok(root);
  let displayName: typeof root.displayName = { state: "present", value: "April contacts" };
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async () => Response.json({
    ...FIXTURE_DAY_WIRE,
    queueSurfaces: FIXTURE_DAY_WIRE.queueSurfaces.map((candidate) => candidate.runId === root.runId
      ? { ...root, rowRevision: root.rowRevision + 1, displayName, actions: [] } : candidate),
  }) });
  const commandFor = (displayName: string) => CommandRequestSchema.parse({
    family: "run", type: "rename", commandId: "77777777-7777-4777-8777-777777777777", source: "queue",
    requestedBy: "local-operator", requestedAt: "2026-08-03T12:00:00.000Z",
    target: { runId: root.runId, expectedVersion: root.rowRevision }, payload: { displayName },
  });
  const reply = CommandResultSchema.parse({ state: "applied", commandId: "77777777-7777-4777-8777-777777777777",
    affectedTargets: [{ family: "run", runId: root.runId }] });
  assert.equal((await verifyShellCommandEffect(client, FIXTURE_DAY_WIRE.day, commandFor("April contacts"), reply)).state, "matched");
  displayName = { state: "absent", reason: "the operator has not renamed this run" };
  assert.equal((await verifyShellCommandEffect(client, FIXTURE_DAY_WIRE.day, commandFor("April contacts"), reply)).state, "mismatch");
  assert.equal((await verifyShellCommandEffect(client, FIXTURE_DAY_WIRE.day, commandFor(""), reply)).state, "matched");
  assert.equal((await verifyShellCommandEffect(client, FIXTURE_DAY_WIRE.day, commandFor("   "), reply)).state, "matched");
  displayName = { state: "present", value: "April contacts" };
  assert.equal((await verifyShellCommandEffect(client, FIXTURE_DAY_WIRE.day, commandFor(""), reply)).state, "mismatch");
});

it("checks cancellation effect and rejects an unrelated acknowledged run", async () => {
  const { FIXTURE_DAY_WIRE } = await import("../../../support/fixtures/dashboard/fixture-queue.js");
  const roots = FIXTURE_DAY_WIRE.queueSurfaces.filter(row => row.parent === null);
  const root = roots.find(row => row.actions.some(action => action.kind === "command" && action.command === "cancel"));
  assert.ok(root); const other = roots.find(row => row.runId !== root.runId); assert.ok(other);
  let cancelled = true;
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async () => Response.json({ ...FIXTURE_DAY_WIRE,
    queueSurfaces: FIXTURE_DAY_WIRE.queueSurfaces.map(row => row.runId === root.runId || row.runId === other.runId
      ? { ...row, status: cancelled ? "cancelled" : row.status, rowRevision: row.rowRevision + 1, actions: [],
        endedAt: cancelled ? { state: "present", value: row.updatedAt } : row.endedAt,
        gateOpenedAt: { state: "absent", reason: "No open gate after cancellation" } } : row),
  }) });
  const command = CommandRequestSchema.parse({ family: "run", type: "cancel", commandId: "77777777-7777-4777-8777-777777777777", source: "queue",
    requestedBy: "local-operator", requestedAt: "2026-08-03T12:00:00.000Z", target: { runId: root.runId, expectedVersion: root.rowRevision } });
  const reply = { state: "applied" as const, commandId: command.commandId, affectedTargets: [{ family: "run" as const, runId: root.runId }] };
  assert.equal((await verifyShellCommandEffect(client, FIXTURE_DAY_WIRE.day, command, reply)).state, "matched");
  assert.equal((await verifyShellCommandEffect(client, FIXTURE_DAY_WIRE.day, command, { ...reply, affectedTargets: [...reply.affectedTargets, { family: "run", runId: other.runId }] })).state, "mismatch");
  cancelled = false;
  assert.equal((await verifyShellCommandEffect(client, FIXTURE_DAY_WIRE.day, command, reply)).state, "mismatch", "acknowledgment cannot replace effect readback");
});
