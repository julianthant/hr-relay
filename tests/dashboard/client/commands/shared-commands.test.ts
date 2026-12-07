import { LOCAL_OPERATOR_ACTOR_ID } from '../../../../src/rules/identity/ids.js';
import { ASSISTANT_DEFAULT_MODEL, ASSISTANT_DEFAULT_EFFORT } from '../../../../src/models/dashboard/assistant.js';
import assert from "node:assert/strict";
import { it } from "vitest";
import { checkedCommandResult } from "../../../../src/dashboard/client/commands/shared-commands.js";
import { CommandRequestSchema } from "../../../../src/rules/commands/commands.js";
import { NOW, UUID_1, UUID_2 } from "../../../support/fixtures/phase1c-contract-fixtures.js";

it("binds a parked check receipt to both its exact worker and held run", () => {
  const request = CommandRequestSchema.parse({ commandId: UUID_1, requestedAt: NOW, requestedBy: "local-operator", source: "run-detail",
    family: "worker-browser", type: "check-parked-write", target: {
      workerId: "separations-worker-1", workflowId: "separations", expectedVersion: 2,
      lifetimeId: "aaaaaaaa-0001-4000-8000-000100000000",
      installationId: UUID_1, profileId: UUID_2, itemId: UUID_1, runId: UUID_2, runVersion: 3, runAttempt: 1,
      traceId: "sep-120000-0001", nodeId: "submit", writeIntentId: UUID_1, intentVersion: 1, intentGeneration: 1,
      writeAttemptId: UUID_2, bindingProofDigest: "a".repeat(64), occurrenceKeyDigest: "b".repeat(64),
    } });
  const worker = { family: "worker-browser", workerId: "separations-worker-1" };
  const run = { family: "run", runId: UUID_2 };
  const result = { state: "applied", commandId: UUID_1, affectedTargets: [worker, run] };
  assert.deepEqual(checkedCommandResult(request, result), result);
  assert.deepEqual(checkedCommandResult(request, { ...result, state: "already-applied" }), { ...result, state: "already-applied" });
  for (const affectedTargets of [[], [worker], [run], [worker, worker], [run, run], [worker, run, run],
    [worker, { ...run, runId: UUID_1 }], [{ ...worker, workerId: "foreign-worker" }, run]]) {
    assert.throws(() => checkedCommandResult(request, { ...result, affectedTargets }));
  }
});

it("binds explicit no-change readback to its actual zero-match collection only", () => {
  const request = CommandRequestSchema.parse({ commandId: UUID_1, requestedAt: NOW, requestedBy: "local-operator", source: "notification-bell",
    family: "notification", type: "notification-read-all", target: { actorId: "local-operator", members: [], matchingCount: 0 } });
  const result = { state: "applied", commandId: UUID_1, affectedTargets: [], noChange: "no-matching-notifications" };
  assert.deepEqual(checkedCommandResult(request, result), result);
  assert.deepEqual(checkedCommandResult(request, { ...result, state: "already-applied" }), { ...result, state: "already-applied" });
  for (const candidate of [
    { ...request, type: "notification-read", target: { actorId: "local-operator", notificationId: UUID_2, expectedVersion: 1 } },
    { ...request, target: { actorId: "local-operator", members: [{ notificationId: UUID_2, expectedVersion: 1 }], matchingCount: 1 } },
    { ...request, family: "workflow-batch", type: "set-batch-grouping", target: { batchId: UUID_2, expectedVersion: 1 }, payload: { groupInQueue: false } },
  ]) assert.throws(() => checkedCommandResult(CommandRequestSchema.parse(candidate), result));
  assert.throws(() => checkedCommandResult(request, { state: "applied", commandId: UUID_1, affectedTargets: [] }));
  assert.throws(() => checkedCommandResult(request, { ...result, affectedTargets: [{ family: "notification", notificationId: UUID_2 }] }));
});

it('binds assistant preference receipts to the exact profile and next revision', () => {
  const request = CommandRequestSchema.parse({ commandId: UUID_1, requestedAt: NOW, requestedBy: LOCAL_OPERATOR_ACTOR_ID,
    source: 'dashboard-assistant-model-preference', family: "assistant-model-preference", type: "set-assistant-model-preference",
    target: { profileId: UUID_2, epoch: 2, expectedRevision: 4 }, payload: { slug: ASSISTANT_DEFAULT_MODEL, effort: ASSISTANT_DEFAULT_EFFORT } });
  const target = { family: "assistant-model-preference", profileId: UUID_2, revision: 5 };
  const result = { state: 'applied', commandId: UUID_1, affectedTargets: [target] };
  assert.deepEqual(checkedCommandResult(request, result), result);
  assert.deepEqual(checkedCommandResult(request, { ...result, state: 'already-applied' }), { ...result, state: 'already-applied' });
  for (const invalid of [
    { ...result, affectedTargets: [] }, { ...result, affectedTargets: [target, target] },
    { ...result, affectedTargets: [{ ...target, profileId: UUID_1 }] },
    { ...result, affectedTargets: [{ ...target, revision: 4 }] },
    { ...result, affectedTargets: [{ ...target, revision: 6 }] },
    { ...result, affectedTargets: [{ ...target, epoch: 2 }] }, { ...result, commandId: UUID_2 },
  ]) assert.throws(() => checkedCommandResult(request, invalid));
});

it("accepts a worker startup failure only on commands that ensure a worker", () => {
  const workerStartup = { state: "refused", code: "RUN_QUEUED_WORKER_UNAVAILABLE", message: "Run queued; no worker could start.", detail: "fixture" };
  const run = (type: string) => CommandRequestSchema.parse({ commandId: UUID_1, requestedAt: NOW, requestedBy: "local-operator", source: "dashboard",
    family: "run", type, target: { runId: UUID_2, expectedVersion: 1 } });
  const result = { state: "applied", commandId: UUID_1, affectedTargets: [{ family: "run", runId: UUID_2 }], workerStartup };
  for (const type of ["resume", "retry"]) assert.deepEqual(checkedCommandResult(run(type), result), result);
  for (const type of ["pause", "cancel", "recover-run"]) assert.throws(() => checkedCommandResult(run(type), result));
});

it.each(["applied", "already-applied"] as const)("admits a batch Resume's %s result naming its resumed child", state => {
  const run = (type: "pause" | "resume") => CommandRequestSchema.parse({ commandId: UUID_1, requestedAt: NOW, requestedBy: "local-operator",
    source: "dashboard", family: "run", type, target: { runId: UUID_2, expectedVersion: 1 } });
  const root = { family: "run", runId: UUID_2 }, child = { family: "run", runId: UUID_1 };
  const result = { state, commandId: UUID_1, affectedTargets: [root, child] };
  assert.deepEqual(checkedCommandResult(run("resume"), result), result);
  assert.throws(() => checkedCommandResult(run("pause"), result));
  assert.throws(() => checkedCommandResult(run("resume"), { ...result, affectedTargets: [child] }));
  assert.throws(() => checkedCommandResult(run("resume"), { ...result, affectedTargets: [root, child, child] }));
});
