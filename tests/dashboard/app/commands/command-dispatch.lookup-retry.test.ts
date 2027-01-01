import assert from "node:assert/strict";
import { it } from "vitest";
import { createDashboardClient } from "../../../../src/dashboard/client/index.js";
import { batchMemberRetryAction, composeCommandRequest, verifyShellCommandEffect } from "../../../../src/dashboard/app/commands/command-dispatch.js";
import { DashboardDayWireSchema, QueueSurfaceWireSchema } from "../../../../src/models/dashboard/projection.js";
import { RunDetailWireSchema } from "../../../../src/models/dashboard/run-detail.js";
import { CommandRequestSchema, CommandResultSchema } from "../../../../src/rules/commands/commands.js";
import { createDashboardModelFixtures } from "../../../support/helpers/dashboard-model-fixtures.js";
import { queueParentFixture } from "../../../support/helpers/dashboard/queue-parent-fixture.js";

const f = createDashboardModelFixtures();
const row = QueueSurfaceWireSchema.parse({ ...f.QUEUE, workflowId: "person-lookup", parent: null, status: "failed", rowRevision: 3,
  session: { state: "present", itemScope: "session", sessionId: f.RUN_2, origin: { kind: "start-plan", startPlanId: f.RUN_2, actorId: "local-operator" },
    presentation: { layout: "batch", groupInQueue: true, version: 1, startedAt: f.QUEUE.startedAt } },
  actions: [{ key: "retry-batch-member", kind: "command", command: "retry", label: "Retry", expectedVersion: 3, icon: "retry", intent: "neutral", placement: ["banner"] }] });
const context = { actorId: "local-operator", source: "run-detail", batchMemberRetry: row } as const;
const ordinarySession = { ...row.session, itemScope: "workflow",
  presentation: { layout: "items", groupInQueue: true, version: 1, startedAt: row.startedAt } };

it("composes only the exact served failed Lookup batch root and leaves child Retry separate", () => {
  const action = batchMemberRetryAction(row); assert.ok(action);
  const target = { runId: row.runId, expectedVersion: row.rowRevision };
  const composed = composeCommandRequest(action, target, context); assert.ok(composed.state === "ready");
  const command = CommandRequestSchema.parse(composed.request); assert.equal(command.type, "retry"); assert.deepEqual(command.target, target);
  assert.equal(composeCommandRequest(action, target, { ...context, batchMemberRetry: undefined }).state, "refused");
  assert.equal(composeCommandRequest(action, target, { ...context, source: "queue" }).state, "refused");
  assert.equal(composeCommandRequest(action, { ...target, expectedVersion: 4 }, context).state, "refused");
  assert.equal(composeCommandRequest({ ...action, key: "retry-child" }, target, context).state, "refused");
  for (const changed of [
    { workflowId: "separations", session: ordinarySession }, { status: "done" }, { parent: queueParentFixture(f.RUN_2), session: ordinarySession },
    { actions: [] }, { session: { state: "absent", reason: "standalone" } },
    { session: { ...row.session, presentation: { layout: "items", groupInQueue: false, version: 1, startedAt: row.startedAt } } },
  ]) assert.equal(composeCommandRequest(action, target, { ...context, batchMemberRetry: QueueSurfaceWireSchema.parse({ ...row, ...changed }) }).state, "refused");
});

for (const detailWorkflowMatches of [true, false]) it(detailWorkflowMatches
  ? "confirms only the exact native root replacement with the same person and batch"
  : "refuses matching foreign-workflow detail headers when Lookup row facts stay unchanged", async () => {
  const source = RunDetailWireSchema.parse({ ...f.DETAIL, runId: row.runId, rowRevision: 3,
    header: { ...f.DETAIL.header, runId: row.runId, workflowId: detailWorkflowMatches ? row.workflowId : "separations", parentRunId: undefined, status: "failed", attempt: 1 } });
  const next = RunDetailWireSchema.parse({ ...source, runId: f.RUN_2, rowRevision: 1,
    header: { ...source.header, runId: f.RUN_2, retryOf: row.runId, status: "queued", attempt: 2 } });
  const replacement = QueueSurfaceWireSchema.parse({ ...row, runId: f.RUN_2, rowRevision: 1, attempt: 2, status: "queued", endedAt: { state: "absent", reason: "queued" }, actions: [] });
  let observedRow = replacement, observedDetail = next;
  const client = { ...createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async () => { throw new Error("unexpected read"); } }),
    runDetail: async (id: string) => id === row.runId ? source : observedDetail,
    dashboardDay: async () => DashboardDayWireSchema.parse({ ...f.DAY, queueSurfaces: [{ ...row, actions: [] }, observedRow] }),
  };
  const command = CommandRequestSchema.parse({ family: "run", type: "retry", commandId: f.RUN_2, source: "run-detail", requestedBy: "local-operator",
    requestedAt: row.startedAt, target: { runId: row.runId, expectedVersion: 3 } });
  const reply = CommandResultSchema.parse({ state: "applied", commandId: command.commandId,
    affectedTargets: [row, replacement].map(value => ({ family: "run", runId: value.runId })) });
  if (!detailWorkflowMatches) {
    assert.equal((await verifyShellCommandEffect(client, f.DAY.day, command, reply)).state, "mismatch");
    return;
  }
  assert.equal((await verifyShellCommandEffect(client, f.DAY.day, command, reply)).state, "matched");
  for (const changed of [{ itemId: f.RUN_2 }, { workflowId: "separations" }, { parent: queueParentFixture(f.RUN_2) },
    { session: { state: "absent", reason: "lost batch" } }, { session: { ...replacement.session, sessionId: row.runId } }]) {
    observedRow = QueueSurfaceWireSchema.parse({ ...replacement, ...changed });
    assert.equal((await verifyShellCommandEffect(client, f.DAY.day, command, reply)).state, "mismatch");
  }
  observedRow = replacement;
  for (const header of [{ ...next.header, retryOf: row.itemId }, { ...next.header, attempt: 1 }, { ...next.header, parentRunId: row.itemId }]) {
    observedDetail = RunDetailWireSchema.parse({ ...next, header });
    assert.equal((await verifyShellCommandEffect(client, f.DAY.day, command, reply)).state, "mismatch");
  }
  assert.equal((await verifyShellCommandEffect(client, f.DAY.day, command, CommandResultSchema.parse({ ...reply,
    affectedTargets: [{ family: "run", runId: row.runId }, { family: "run", runId: f.RUN_2 }, { family: "run", runId: row.itemId }] }))).state, "mismatch");
});

it("permits only a served Retry for a never-started root and checks the successor after the action disappears", async () => {
  const root = QueueSurfaceWireSchema.parse({ ...row, status: "interrupted", failedLaunch: true, session: ordinarySession,
    actions: [{ key: "retry-launch", kind: "command", command: "retry", label: "Retry", expectedVersion: 3,
      icon: "retry", intent: "primary", placement: ["footer", "menu"] }] });
  const action = root.actions[0];
  assert.ok(action?.kind === "command");
  const target = { runId: root.runId, expectedVersion: root.rowRevision };
  const scope = { actorId: "local-operator", source: "run-detail", retryRow: root } as const;
  const composed = composeCommandRequest(action, target, scope);
  assert.ok(composed.state === "ready");
  const command = CommandRequestSchema.parse(composed.request);
  assert.equal(command.type, "retry");
  for (const change of [{ failedLaunch: undefined }, { actions: [] },
    { rowRevision: 4, actions: [{ ...action, expectedVersion: 4 }] }, { workflowUnavailable: true }]) {
    const retryRow = QueueSurfaceWireSchema.parse({ ...root, ...change });
    assert.equal(composeCommandRequest(action, target, { ...scope, retryRow }).state, "refused");
  }
  assert.equal(composeCommandRequest({ ...action, label: "Again" }, target, scope).state, "refused");
  const original = RunDetailWireSchema.parse({ ...f.DETAIL, runId: root.runId, rowRevision: 3,
    header: { ...f.DETAIL.header, runId: root.runId, workflowId: root.workflowId, parentRunId: undefined, status: "interrupted", attempt: 1 } });
  const next = RunDetailWireSchema.parse({ ...original, runId: f.RUN_2, rowRevision: 1,
    header: { ...original.header, runId: f.RUN_2, retryOf: root.runId, status: "queued", attempt: 2 } });
  const replacement = QueueSurfaceWireSchema.parse({ ...row, session: ordinarySession, runId: f.RUN_2, rowRevision: 1, attempt: 2,
    status: "queued", endedAt: { state: "absent", reason: "queued" }, actions: [] });
  const reply = CommandResultSchema.parse({ state: "applied", commandId: command.commandId,
    affectedTargets: [root, replacement].map(value => ({ family: "run", runId: value.runId })) });
  const verify = async (source: typeof root, successor: typeof replacement) => {
    const client = { ...createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async () => { throw new Error("unexpected read"); } }),
      runDetail: async (id: string) => id === root.runId ? original : next,
      dashboardDay: async () => DashboardDayWireSchema.parse({ ...f.DAY, queueSurfaces: [{ ...source, actions: [] }, successor] }) };
    return (await verifyShellCommandEffect(client, f.DAY.day, command, reply)).state;
  };
  assert.equal(await verify(root, replacement), "matched");
  assert.equal(await verify(QueueSurfaceWireSchema.parse({ ...root, failedLaunch: undefined }), replacement), "mismatch");
  assert.equal(await verify(root, QueueSurfaceWireSchema.parse({ ...replacement, itemId: f.RUN_2 })), "mismatch");
});
