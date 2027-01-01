import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { composeCommandRequest, verifyShellCommandEffect } from "../../../../src/dashboard/app/commands/command-dispatch.js";
import { CommandExecutor, type CommandExecutionScope } from "../../../../src/dashboard/app/commands/command-executor.js";
import { commandAttemptView } from "../../../../src/dashboard/app/commands/command-outcome.js";
import { ActionDescriptorWireSchema, actionsAt } from "../../../../src/models/dashboard/actions.js";
import { ParkedWriteDetailWireSchema, RunDetailWireSchema } from "../../../../src/models/dashboard/run-detail.js";
import { CommandRequestSchema, CommandResultSchema, DashboardCommandRequestSchema } from "../../../../src/rules/commands/commands.js";
import { FIXTURE_PARKED_WRITE } from "../../../support/fixtures/dashboard/run-detail/gates-park.js";
import { createDashboardClient, type DashboardClient } from "../../../../src/dashboard/client/index.js";
import { createDashboardModelFixtures } from "../../../support/helpers/dashboard-model-fixtures.js";

const parked = ParkedWriteDetailWireSchema.parse(FIXTURE_PARKED_WRITE);
const context = { actorId: "local-operator", source: "run-detail", parkedWrite: parked } as const;
const target = { runId: parked.runId, expectedVersion: 6 };
function descriptor(verb: "recheck-write" | "resolve-write-absent") {
  const action = parked.actions.find(action => action.kind === "command" && action.command === verb);
  assert.ok(action?.kind === "command"); return action;
}

describe("parked-write command composition and projection", () => {
  for (const [verb, transactionId] of [["recheck-write", undefined], ["recheck-write", " T123456 "], ["resolve-write-absent", undefined]] as const) {
    it(`composes ${verb} with transactionId=${transactionId}`, () => {
      const action = descriptor(verb);
      const composed = composeCommandRequest(action, target, { ...context, transactionId });
      assert.equal(composed.state, "ready"); if (composed.state !== "ready") return;
      const request = CommandRequestSchema.parse(composed.request);
      assert.equal(request.family, "run"); assert.equal(request.type, verb);
      const { occurrenceKeyDigest, ...writeTarget } = action.writeTarget!;
      assert.deepEqual(request.target, { ...target, ...writeTarget });
      assert.deepEqual("payload" in request && request.payload, { occurrenceKeyDigest, ...(transactionId === undefined ? {} : { transactionId: "T123456" }) });
    });
  }
  it("uses served placement and refuses an unserved parked write action or missing target", () => {
    const action = descriptor("recheck-write");
    const served = [{ ...action, placement: ["banner"] as const }, { ...descriptor("resolve-write-absent"), placement: ["menu"] as const }];
    const parsed = served.map(value => ActionDescriptorWireSchema.parse(value));
    assert.deepEqual(actionsAt(parsed, "banner"), [parsed[0]]);
    assert.deepEqual(actionsAt(parsed, "footer"), []);
    assert.equal(ActionDescriptorWireSchema.safeParse({ ...action, writeTarget: undefined }).success, false);
    assert.equal(composeCommandRequest({ ...action, key: "unserved" }, target, context).state, "refused");
  });
  it("marks only the served Saved action, so Check again never carries the answer", () => {
    const check = descriptor("recheck-write");
    const requestOf = (action: typeof check) => {
      const composed = composeCommandRequest(action, target, { ...context, parkedWrite: { ...parked, actions: [action] } });
      assert.equal(composed.state, "ready");
      if (composed.state !== "ready") return undefined;
      return DashboardCommandRequestSchema.parse(composed.request);
    };
    const plain = requestOf(check);
    const saved = requestOf({ ...check, key: "confirm-write-saved", confirmsSaved: true });
    assert.ok(plain?.type === "recheck-write");
    assert.equal(plain.payload.operatorConfirmedSaved, undefined);
    assert.ok(saved?.type === "answer-parked-write");
    assert.deepEqual(saved.payload, { occurrenceKeyDigest: plain.payload.occurrenceKeyDigest, choice: "saved" });
  });
  it("refuses stale version, generation, intent, attempt, binding and occurrence identities", () => {
    const action = descriptor("recheck-write"); assert.ok(action.writeTarget);
    for (const field of ["writeIntentId", "intentGeneration", "writeAttemptId", "bindingProofDigest", "occurrenceKeyDigest"] as const) {
      const value = field === "intentGeneration" ? 99 : field.endsWith("Digest") ? "f".repeat(64) : "90000000-0000-4000-8000-000000000001";
      const composed = composeCommandRequest({ ...action, writeTarget: { ...action.writeTarget, [field]: value } }, target, context);
      assert.equal(composed.state, "refused", field);
    }
    assert.equal(composeCommandRequest(action, { ...target, expectedVersion: 7 }, context).state, "refused");
    assert.equal(composeCommandRequest(action, { ...target, runId: "another-run" }, context).state, "refused");
    assert.equal(composeCommandRequest(action, target, { ...context, parkedWrite: { ...parked, generation: 2 } }).state, "refused");
  });
  it("refuses unsupported or malformed transaction numbers and missing authority", () => {
    const action = descriptor("recheck-write");
    for (const transactionId of ["", "123456", "T12x", " "]) assert.equal(composeCommandRequest(action, target, { ...context, transactionId }).state, "refused");
    assert.equal(composeCommandRequest(action, target, { ...context, transactionId: "T123456", parkedWrite: { ...parked, acceptsTransactionId: false } }).state, "refused");
    assert.equal(composeCommandRequest(descriptor("resolve-write-absent"), target, { ...context, transactionId: "T123456" }).state, "refused");
    assert.equal(composeCommandRequest(action, target, { actorId: context.actorId, source: context.source }).state, "refused");
    assert.equal(ParkedWriteDetailWireSchema.safeParse({ ...parked, acceptsTransactionId: undefined }).success, false);
  });
  it("settles only an exact acknowledged run with advanced version", async () => {
    const composed = composeCommandRequest(descriptor("recheck-write"), target, context); assert.ok(composed.state === "ready");
    const request = CommandRequestSchema.parse(composed.request);
    const reply = CommandResultSchema.parse({ state: "applied", commandId: request.commandId, affectedTargets: [{ family: "run", runId: parked.runId }] });
    for (const [runId, rowRevision, expected] of [[parked.runId, 6, "mismatch"], [parked.runId, 7, "matched"], ["other", 7, "mismatch"]] as const) {
      const client = { runDetail: async () => ({ runId, rowRevision }) } as unknown as DashboardClient;
      assert.equal((await verifyShellCommandEffect(client, "2026-08-03", request, reply)).state, expected);
    }
  });

  it.each(["saved", "not-saved"] as const)("requires an exact cancelled save settlement for %s", async optionId => {
    const action = optionId === "saved" ? { ...descriptor("recheck-write"), confirmsSaved: true as const } : descriptor("resolve-write-absent");
    const composed = composeCommandRequest(action, target, { ...context, parkedWrite: { ...parked, actions: [action] } });
    assert.ok(composed.state === "ready");
    const request = DashboardCommandRequestSchema.parse(composed.request);
    assert.ok(request.type === "answer-parked-write" || request.type === "resolve-write-absent");
    const { DETAIL, NOW, NOTE_1, RECORD_1, RUN_2 } = createDashboardModelFixtures();
    const { runId, writeAttemptId } = request.target;
    const settlement = { runId, writeAttemptId, commandId: request.commandId, requestedBy: request.requestedBy, optionId };
    const { header } = DETAIL;
    const cancelled = { ...DETAIL, runId, rowRevision: target.expectedVersion, header: { ...header, runId, status: "cancelled" },
      outcome: { state: "terminal", result: "cancelled", completedAt: NOW },
      cancellation: { title: "Run cancelled", at: NOW, requestedBy: "operator", outcome: "You cancelled this run." } };
    let detail = RunDetailWireSchema.parse(cancelled);
    const reply = CommandResultSchema.parse({ state: "applied", commandId: request.commandId, affectedTargets: [{ family: "run", runId }] });
    const client = {
      ...createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async () => { throw new Error("unexpected request"); } }),
      runDetail: async () => detail, executeCommand: async () => reply,
    };
    const read = (command = request) => verifyShellCommandEffect(client, "2026-08-03", command, reply);
    const scope = { client, actorId: context.actorId, authority: {}, dayRequest: {} };
    let current: CommandExecutionScope = scope;
    const executor = new CommandExecutor(() => current);
    const outcome = await executor.execute(request, { scope, readback: () => read() });
    assert.equal(commandAttemptView(outcome).view, "unknown");
    detail = RunDetailWireSchema.parse({ ...cancelled, rowRevision: target.expectedVersion + 1 });
    assert.equal((await read()).state, "mismatch", "a newer cancelled detail can still lack settlement");
    for (const change of [{ commandId: NOTE_1 }, { writeAttemptId: RECORD_1 }, { optionId: optionId === "saved" ? "not-saved" : "saved" }]) {
      detail = RunDetailWireSchema.parse({ ...cancelled, rowRevision: target.expectedVersion + 1, cancelledSaveSettlement: { ...settlement, ...change } });
      assert.equal((await read()).state, "mismatch");
      assert.equal(executor.confirmCancelledSave(detail, scope), false);
    }
    detail = RunDetailWireSchema.parse({ ...cancelled, runId: RUN_2, header: { ...cancelled.header, runId: RUN_2 },
      cancelledSaveSettlement: { ...settlement, runId: RUN_2 } });
    assert.equal((await read()).state, "mismatch");
    detail = RunDetailWireSchema.parse({ ...cancelled, rowRevision: target.expectedVersion - 1, cancelledSaveSettlement: settlement });
    assert.equal((await read()).state, "mismatch");
    detail = RunDetailWireSchema.parse({ ...cancelled, cancelledSaveSettlement: settlement });
    const otherOperator = DashboardCommandRequestSchema.parse({ ...request, requestedBy: "other-operator" });
    assert.ok(otherOperator.type === "answer-parked-write" || otherOperator.type === "resolve-write-absent");
    assert.equal((await read(otherOperator)).state, "mismatch");
    assert.equal(executor.confirmCancelledSave(detail, { ...scope, dayRequest: {} }), false);
    for (const replacement of [{ authority: {} }, { dayRequest: {} }, { client: { ...client } }, { actorId: "other-operator" }]) {
      current = { ...scope, ...replacement };
      assert.equal(executor.confirmCancelledSave(detail, scope), false);
      assert.equal(executor.confirmCancelledSave(detail, current), false);
    }
    current = scope;
    assert.equal(commandAttemptView(executor.retainedAttempts()[0]).view, "unknown");
    const check = composeCommandRequest(descriptor("recheck-write"), target, { ...context, commandId: request.commandId });
    assert.ok(check.state === "ready");
    const checking = new CommandExecutor(() => scope);
    await checking.execute(check.request, { scope, readback: async () => ({ state: "mismatch", evidence: detail }) });
    assert.equal(checking.confirmCancelledSave(detail, scope), false);
    assert.equal(commandAttemptView(checking.retainedAttempts()[0]).view, "unknown");
    assert.equal(executor.confirmCancelledSave(detail, scope), true);
    assert.equal(executor.confirmCancelledSave(detail, scope), false);
    assert.deepEqual(await read(), { state: "matched", evidence: settlement });
  });
});
