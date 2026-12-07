import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, it } from "vitest";
import type { RunRecord } from "../../../../src/models/run/record.js";
import type { RunResultRecord } from "../../../../src/models/run/result.js";
import { childExecutionParallelRoot as root, childExecutionParallelModules as modules } from "../../../support/fixtures/child-execution-workflows.js";
import { plan1TransientFailureStores } from "../../../support/fixtures/plan1-operation-workflows.js";
import { createDelegationExecutionWorld } from "../../../support/helpers/backend/delegation-execution-world.js";
import { currentDelegationManifests, readDelegationEvidence, readDelegationInvocationEvidence } from "../../../../src/backend/storage/sqlite/delegation-authority.js";

const world = createDelegationExecutionWorld({ root, modules });
afterEach(world.cleanup);

type Fixture = Awaited<ReturnType<typeof world.fixture>>;

function edgeChild(f: Fixture, edgeId: string): RunRecord {
  const child = f.database.authority.runs.listChildren(f.run.envelope.runId).find(run => run.envelope.parent?.edgeId === edgeId);
  assert.ok(child);
  return child;
}

async function retryFailedLeft(f: Fixture) {
  assert.equal((await f.execution.execute(f.run, world.SIGNAL)).outcomes.at(-1)?.state, "failed");
  assert.equal((await f.execution.step(f.run, world.SIGNAL)).outcome.state, "failed");
  const original = edgeChild(f, "left"), sibling = edgeChild(f, "right");
  assert.equal(original.lifecycle.state === "terminal" && original.lifecycle.outcome, "failed");
  assert.equal(f.execution.kernel.execute({ commandId: randomUUID(), family: "run", type: "retry", source: "dashboard", requestedBy: "local-operator",
    requestedAt: f.clock.now().toISOString(), target: { runId: original.envelope.runId, expectedVersion: original.version } }).state, "applied");
  const done = await f.execution.execute(f.run, world.SIGNAL);
  assert.equal(done.run?.lifecycle.state === "terminal" && done.run.lifecycle.outcome, "done");
  const replacement = f.database.authority.runs.listChildren(f.run.envelope.runId).find(run => run.envelope.retryOf === original.envelope.runId);
  assert.ok(replacement);
  return { original, sibling, replacement };
}

function leftReceipt(f: Fixture) {
  const receipt = f.database.authority.runResults.get(f.run.envelope.runId)?.dependencies.find(entry => entry.nodeId === "left");
  assert.ok(receipt !== undefined && (receipt.state === "child-resolved" || receipt.state === "delegation-resolved"));
  return receipt;
}

function citingRun(receipt: ReturnType<typeof leftReceipt>, runId: RunRecord["envelope"]["runId"]): RunResultRecord["dependencies"][number] {
  if (receipt.state === "child-resolved") return { ...receipt, child: { ...receipt.child, runId } };
  return { ...receipt, members: receipt.members.map(entry => ({ ...entry, runId })) };
}

it("replays the parent's retained receipt through the member history after a Retry replacement", async () => {
  const f = await world.fixture(plan1TransientFailureStores(() => {}), "fail");
  const { original, sibling, replacement } = await retryFailedLeft(f);
  assert.equal(replacement.lifecycle.state === "terminal" && replacement.lifecycle.outcome, "done");
  const member = f.database.authority.dependencies.groups(f.run.envelope.runId).flatMap(({ group }) => group.children)
    .find(entry => entry.history.includes(original.envelope.runId));
  assert.ok(member);
  assert.deepEqual(member.history, [original.envelope.runId, replacement.envelope.runId]);
  assert.equal(member.attempt, "retry");
  const evidence = readDelegationEvidence(f.database.authority, f.run.envelope.runId, "left");
  assert.equal(evidence.children[0]?.run.envelope.runId, replacement.envelope.runId);
  const receipt = leftReceipt(f);
  assert.deepEqual(readDelegationInvocationEvidence(f.database.authority, evidence.invocationCommandId, new Set(), receipt), evidence);
  const foreign = citingRun(receipt, sibling.envelope.runId);
  assert.ok(foreign.state === "child-resolved" || foreign.state === "delegation-resolved");
  assert.throws(() => readDelegationInvocationEvidence(f.database.authority, evidence.invocationCommandId, new Set(), foreign), /delegation-cited-member-unavailable/);
});

function countingInvocationReads(f: Fixture) {
  const journal = f.database.authority.lifecycleJournal;
  const reads = new Map<string, number>();
  const repositories = { ...f.database.authority, lifecycleJournal: { ...journal, findDelegationInvocation: (manifestId: string) => {
    reads.set(manifestId, (reads.get(manifestId) ?? 0) + 1);
    return journal.findDelegationInvocation(manifestId);
  } } };
  return { repositories, count: (read: () => unknown) => { reads.clear(); read(); return new Map(reads); } };
}

it("reads each candidate invocation once while selecting a node's delegation evidence", async () => {
  const f = await world.fixture();
  const done = await f.execution.execute(f.run, world.SIGNAL);
  assert.equal(done.run?.lifecycle.state === "terminal" && done.run.lifecycle.outcome, "done");
  const parentRunId = f.run.envelope.runId, { repositories, count } = countingInvocationReads(f);
  const candidates = currentDelegationManifests(f.database.authority, parentRunId).map(manifest => String(manifest.manifestId));
  assert.equal(candidates.length, 2);
  const evidence = readDelegationEvidence(f.database.authority, parentRunId, "left");
  const authentication = count(() => readDelegationInvocationEvidence(repositories, evidence.invocationCommandId));
  const observation = count(() => assert.deepEqual(readDelegationEvidence(repositories, parentRunId, "left"), evidence));
  const selection = [...new Set([...authentication.keys(), ...observation.keys()])].sort()
    .map(manifestId => [manifestId, (observation.get(manifestId) ?? 0) - (authentication.get(manifestId) ?? 0)]);
  assert.deepEqual(selection, [...new Set([...authentication.keys(), ...candidates])].sort()
    .map(manifestId => [manifestId, candidates.includes(manifestId) ? 1 : 0]));
});
