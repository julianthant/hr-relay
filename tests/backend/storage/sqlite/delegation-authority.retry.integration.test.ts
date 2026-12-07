import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, it } from "vitest";
import type { RunRecord } from "../../../../src/models/run/record.js";
import type { RunResultRecord } from "../../../../src/models/run/result.js";
import { childExecutionParallelRoot as root, childExecutionParallelModules as modules, childPolicyModules, childRevisedMembershipModules } from "../../../support/fixtures/child-execution-workflows.js";
import { plan1ControlledFailureStores, plan1TransientFailureStores } from "../../../support/fixtures/plan1-operation-workflows.js";
import { createDelegationExecutionWorld } from "../../../support/helpers/backend/delegation-execution-world.js";
import { readDelegationEvidence, readDelegationInvocationEvidence } from "../../../../src/backend/storage/sqlite/delegation-authority.js";
import { DelegationInvocationRequestSchema } from "../../../../src/backend/storage/sqlite/delegation-contracts.js";
import { runLifecycleRequestFingerprint } from "../../../../src/backend/storage/sqlite/native-lifecycle-request.js";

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
  const count = <Command extends { commandId: string }>(command: Command): Command => {
    reads.set(command.commandId, (reads.get(command.commandId) ?? 0) + 1);
    return command;
  };
  const lifecycleJournal: typeof journal = { ...journal,
    listDelegationInvocations: parentRunId => journal.listDelegationInvocations(parentRunId).map(count),
    listCheckedDelegationInvocations: parentRunId => journal.listCheckedDelegationInvocations(parentRunId).map(count),
    findDelegationInvocation: manifestId => {
      const command = journal.findDelegationInvocation(manifestId);
      return command === undefined ? undefined : count(command);
    },
    getCommand: commandId => {
      const command = journal.getCommand(commandId);
      return command !== undefined && "kind" in command && command.kind === "run-lifecycle" && command.operation === "delegation-invocation"
        ? count(command) : command;
    },
  };
  return { repositories: { ...f.database.authority, lifecycleJournal }, reads };
}

it("reads each candidate invocation once across a cold parent and node evidence observation", async () => {
  const f = await world.fixture();
  const done = await f.execution.execute(f.run, world.SIGNAL);
  assert.equal(done.run?.lifecycle.state === "terminal" && done.run.lifecycle.outcome, "done");
  const parentRunId = f.run.envelope.runId;
  const candidates = f.database.authority.lifecycleJournal.listDelegationInvocations(parentRunId);
  assert.equal(candidates.length, 2);
  const selected = candidates.map(command => DelegationInvocationRequestSchema.parse(command.request)).find(request => request.nodeId === "left");
  assert.ok(selected);
  const { repositories, reads } = countingInvocationReads(f);
  const evidence = readDelegationEvidence(repositories, parentRunId, "left");
  assert.deepEqual(reads, new Map(candidates.map(command => [command.commandId, 1])));
  assert.equal(evidence.invocationCommandId, selected.commandId);
  assert.equal(evidence.manifest.manifestId, selected.manifestId);
  assert.equal(evidence.parentRunId, parentRunId);
  assert.equal(evidence.nodeId, "left");
  assert.equal(evidence.children[0]?.run.envelope.runId, edgeChild(f, "left").envelope.runId);
});

it("reads each invocation once when evidence authenticates its revision predecessor and scope", async () => {
  let fail = true;
  const f = await world.fixture(plan1ControlledFailureStores(input => fail && input.mode === "fail"), "fail", childRevisedMembershipModules);
  await f.execution.execute(f.run, world.SIGNAL);
  await f.execution.execute(f.run, world.SIGNAL);
  const parentRunId = f.run.envelope.runId;
  const previous = f.database.authority.lifecycleJournal.listDelegationInvocations(parentRunId)
    .map(command => DelegationInvocationRequestSchema.parse(command.request)).find(request => request.nodeId === "lookups");
  assert.ok(previous);
  const failed = f.database.authority.runs.listChildren(parentRunId).find(child => child.envelope.parent?.edgeId === "pages"
    && child.lifecycle.state === "terminal" && child.lifecycle.outcome === "failed");
  assert.ok(failed);
  fail = false;
  assert.equal(f.execution.kernel.execute({ commandId: randomUUID(), family: "run", type: "retry", source: "dashboard", requestedBy: "local-operator",
    requestedAt: f.clock.now().toISOString(), target: { runId: failed.envelope.runId, expectedVersion: failed.version } }).state, "applied");
  await f.execution.execute(f.run, world.SIGNAL);
  assert.equal(f.database.authority.runs.get(parentRunId)?.completion?.kind, "done");
  const candidates = f.database.authority.lifecycleJournal.listDelegationInvocations(parentRunId);
  assert.equal(candidates.length, 3);
  const selected = candidates.map(command => DelegationInvocationRequestSchema.parse(command.request))
    .find(request => request.revision?.previousInvocationCommandId === previous.commandId);
  assert.ok(selected);
  const { repositories, reads } = countingInvocationReads(f);
  const evidence = readDelegationEvidence(repositories, parentRunId, "lookups");
  assert.deepEqual(reads, new Map(candidates.map(command => [command.commandId, 1])));
  assert.equal(evidence.invocationCommandId, selected.commandId);
  assert.equal(evidence.manifest.manifestId, selected.manifestId);
  assert.equal(evidence.manifest.revision?.previousManifestId, previous.manifestId);
  assert.equal(evidence.children.length, 2);
  for (const manifestId of [selected.manifestId, previous.manifestId]) {
    assert.throws(() => readDelegationEvidence(f.database.authority, parentRunId, "lookups", new Set([manifestId])), /delegation-scope-cycle/u);
  }
});

it("reuses the invocation when a cold evidence read proves a cascaded cancellation", async () => {
  const f = await world.fixture(undefined, "ok", childPolicyModules("cascade"));
  assert.equal((await f.execution.step(f.run, world.SIGNAL)).outcome.state, "yielded-delegation");
  const parentRunId = f.run.envelope.runId, parent = f.database.authority.runs.get(parentRunId);
  assert.ok(parent);
  assert.equal(f.execution.kernel.execute({ commandId: randomUUID(), family: "run", type: "cancel", source: "dashboard", requestedBy: "local-operator",
    requestedAt: f.clock.now().toISOString(), target: { runId: parentRunId, expectedVersion: parent.version } }).state, "applied");
  const [command] = f.database.authority.lifecycleJournal.listDelegationInvocations(parentRunId);
  assert.ok(command);
  const { repositories, reads } = countingInvocationReads(f);
  const evidence = readDelegationEvidence(repositories, parentRunId, "child");
  assert.deepEqual(reads, new Map([[command.commandId, 1]]));
  assert.equal(evidence.children[0]?.cancellation?.cancelledBy, "parent");
});

it.each([
  ["a foreign parent's duplicate invocation", /delegation-invocation-ambiguous/u],
  ["a parent invocation for an unretained manifest", /delegation-group-incomplete/u],
] as const)("refuses %s during delegation evidence selection", async (fault, refusal) => {
  const f = await world.fixture();
  await f.execution.execute(f.run, world.SIGNAL);
  const { lifecycleJournal } = f.database.authority, parentRunId = f.run.envelope.runId;
  const commands = lifecycleJournal.listDelegationInvocations(parentRunId);
  const original = commands.find(command => DelegationInvocationRequestSchema.parse(command.request).nodeId === "left");
  assert.ok(original);
  const foreign = fault === "a foreign parent's duplicate invocation", commandId = randomUUID();
  const request = DelegationInvocationRequestSchema.parse({ ...DelegationInvocationRequestSchema.parse(original.request), commandId,
    ...(foreign ? { runId: edgeChild(f, "right").envelope.runId } : { manifestId: randomUUID() }) });
  const extra = { ...original, commandId, request, requestFingerprint: runLifecycleRequestFingerprint(original.operation, request) };
  f.database.withAuthorityTransaction(repositories => {
    assert.equal(repositories.lifecycleJournal.insertCommand(extra).state, "inserted");
  });
  if (foreign) assert.deepEqual(lifecycleJournal.listDelegationInvocations(parentRunId), commands);
  assert.throws(() => readDelegationEvidence(f.database.authority, parentRunId, "left"), refusal);
  f.database.dashboard.summaryWorkflows();
  f.database.withAuthorityReadSnapshot(() => {
    f.database.dashboard.summaryWorkflows();
    assert.throws(() => readDelegationEvidence(f.database.authority, parentRunId, "left"), refusal);
  });
});
