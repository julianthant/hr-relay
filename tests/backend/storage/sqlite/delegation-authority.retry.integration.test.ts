import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, it } from "vitest";
import { childExecutionParallelRoot as root, childExecutionParallelModules as modules } from "../../../support/fixtures/child-execution-workflows.js";
import { plan1TransientFailureStores } from "../../../support/fixtures/plan1-operation-workflows.js";
import { createDelegationExecutionWorld } from "../../../support/helpers/backend/delegation-execution-world.js";
import { readDelegationEvidence, readDelegationInvocationEvidence } from "../../../../src/backend/storage/sqlite/delegation-authority.js";

const world = createDelegationExecutionWorld({ root, modules });
afterEach(world.cleanup);

it("replays the parent's retained receipt through the member history after a Retry replacement", async () => {
  const f = await world.fixture(plan1TransientFailureStores(() => {}), "fail");
  assert.equal((await f.execution.execute(f.run, world.SIGNAL)).outcomes.at(-1)?.state, "failed");
  assert.equal((await f.execution.step(f.run, world.SIGNAL)).outcome.state, "failed");
  const children = f.database.authority.runs.listChildren(f.run.envelope.runId);
  const original = children.find(child => child.envelope.parent?.edgeId === "left");
  const sibling = children.find(child => child.envelope.parent?.edgeId === "right");
  assert.ok(original?.lifecycle.state === "terminal" && original.lifecycle.outcome === "failed"); assert.ok(sibling);
  assert.equal(f.execution.kernel.execute({ commandId: randomUUID(), family: "run", type: "retry", source: "dashboard", requestedBy: "local-operator",
    requestedAt: f.clock.now().toISOString(), target: { runId: original.envelope.runId, expectedVersion: original.version } }).state, "applied");
  const done = await f.execution.execute(f.run, world.SIGNAL);
  assert.ok(done.run?.lifecycle.state === "terminal" && done.run.lifecycle.outcome === "done");
  const replacement = f.database.authority.runs.listChildren(f.run.envelope.runId).find(child => child.envelope.retryOf === original.envelope.runId);
  assert.ok(replacement?.lifecycle.state === "terminal" && replacement.lifecycle.outcome === "done");
  const member = f.database.authority.dependencies.groups(f.run.envelope.runId).flatMap(({ group }) => group.children)
    .find(entry => entry.history.includes(original.envelope.runId));
  assert.deepEqual(member?.history, [original.envelope.runId, replacement.envelope.runId]);
  assert.equal(member?.attempt, "retry");
  const evidence = readDelegationEvidence(f.database.authority, f.run.envelope.runId, "left");
  assert.equal(evidence.children[0]?.run.envelope.runId, replacement.envelope.runId);
  const receipt = f.database.authority.runResults.get(f.run.envelope.runId)?.dependencies.find(entry => entry.nodeId === "left");
  assert.ok(receipt?.state === "child-resolved" || receipt?.state === "delegation-resolved");
  assert.deepEqual(readDelegationInvocationEvidence(f.database.authority, evidence.invocationCommandId, new Set(), receipt), evidence);
  const foreign = receipt.state === "child-resolved" ? { ...receipt, child: { ...receipt.child, runId: sibling.envelope.runId } }
    : { ...receipt, members: receipt.members.map(entry => ({ ...entry, runId: sibling.envelope.runId })) };
  assert.throws(() => readDelegationInvocationEvidence(f.database.authority, evidence.invocationCommandId, new Set(), foreign), /delegation-cited-member-unavailable/);
});
