import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, it } from "vitest";
import { readRunCheckpoint } from "../../../src/backend/storage/sqlite/run-continuation.js";
import { createI9Driver } from "../../../src/backend/systems/i9/driver/interpreter.js";
import { runClaim, type RunRecord } from "../../../src/models/run/record.js";
import { I9LookupInputSchema, I9ReadSection2Signer, type I9SignerOutput } from "../../../src/models/systems/i9/read-section2-signer.js";
import { RunCheckpointRecordSchema } from "../../../src/models/workflow/checkpoint.js";
import { ONBOARDING_WRITE_REVIEW_GATE } from "../../../src/models/workflows/onboarding/read-write-plan.js";
import { lifecycleCommandId } from "../../../src/rules/identity/identifiers.js";
import { taskImplFingerprint, workflowContractFingerprint } from "../../../src/workflow-kit/fingerprints.js";
import { compileWorkflow } from "../../../src/workflow-kit/workflow-definition.js";
import { i9LookupWorkflow } from "../../../src/workflows/i9-lookup/workflow.js";
import { createOnboardingRunWorld } from "../../support/helpers/backend/onboarding-run-world.js";
import { recordHistoricalRecover } from "../../support/helpers/backend/record-historical-recover.js";
import { fakeI9Page, i9SearchRow } from "../../support/helpers/browser/fake-i9-page.js";

const world = createOnboardingRunWorld();
afterAll(world.close);
afterEach(world.cleanup);

function predecessorSignerIdentity() {
  const baseContract = { ...I9ReadSection2Signer, input: I9LookupInputSchema };
  const { contracts, definition, descriptor } = compileWorkflow(i9LookupWorkflow);
  return {
    contractFingerprint: workflowContractFingerprint({
      ...definition,
      result: definition.result.schema,
      graph: descriptor.nodes,
      referenceFields: definition.referenceCheck,
      contracts: contracts.map(contract => contract.id === baseContract.id ? baseContract : contract),
    }),
    implFingerprint: taskImplFingerprint(baseContract),
  };
}

const predecessor = predecessorSignerIdentity();
const currentLookup = compileWorkflow(i9LookupWorkflow).descriptor;
const predecessorLookup = compileWorkflow({ ...i9LookupWorkflow }, predecessor).descriptor;
const predecessorUnsigned = { i9Status: "unsigned", signerName: "" } as const satisfies I9SignerOutput;

it("runs a fresh delegated signer read despite a fresh base-format unsigned checkpoint", async () => {
  let reads = 0;
  const h = await world.executionFixture(false, { selectedRow: true, dryRun: true, i9LookupDescriptor: predecessorLookup,
    readSigner: async () => {
      reads++;
      return predecessorUnsigned;
    },
  });
  const { runs, runCheckpoints, failures } = h.database.authority;
  const signal = new AbortController().signal;
  const earlier = h.start();
  await interruptAfterLookup(h, earlier);
  const [oldChild] = runs.listChildren(earlier.envelope.runId);
  assert.ok(oldChild?.lifecycle.state === "terminal" && oldChild.lifecycle.outcome === "done");
  assert.equal(reads, 1);
  const { workflow, itemId, attempt } = oldChild.envelope;
  const retained = readPredecessorSignerCheckpoint(h, oldChild, predecessorUnsigned);

  const upgraded = await h.restart({ i9LookupDescriptor: currentLookup, readSigner: async input => {
    reads++;
    return createI9Driver(() => undefined, fakeI9Page({ rows: [i9SearchRow({ ...input, nextAction: "Complete Section 2" })] }).page)
      .readSection2Signer(input);
  } });
  assert.notEqual(upgraded.descriptor, h.descriptor);
  assert.equal(upgraded.descriptor.contractFingerprint, h.descriptor.contractFingerprint);
  const current = upgraded.rawExecution.start(upgraded.descriptor, h.request.submissions[0],
    { dryRun: h.request.dryRun, workbookReferences: h.request.workbookReferences });
  const { outcome } = await upgraded.rawExecution.step(current, signal);
  assert.equal(outcome.state, "yielded-delegation");
  const [queued] = runs.listChildren(current.envelope.runId);
  assert.ok(queued);
  assert.equal(queued.envelope.itemId, itemId);
  assert.equal(queued.envelope.contractFingerprint, currentLookup.contractFingerprint);
  assert.ok(queued.envelope.attempt > attempt);
  assert.deepEqual(readRunCheckpoint(h.database.authority, queued.envelope, "lookup-source", true), retained);
  await upgraded.rawExecution.step(current, signal);
  assert.equal(reads, 2, "the new child must read I-9 instead of replaying the unsigned checkpoint");
  const child = runs.get(queued.envelope.runId);
  assert.ok(child?.lifecycle.state === "terminal" && child.lifecycle.outcome === "failed" && child.lifecycle.failureId);
  assert.equal(failures.get(child.lifecycle.failureId)?.code, "I9_SEARCH_INCOMPLETE_RECORD");
  assert.deepEqual(runCheckpoints.listByItem(workflow, itemId).filter(row => row.nodeId === "lookup-source"), [retained]);
});

type Fixture = Awaited<ReturnType<typeof world.executionFixture>>;

function readPredecessorSignerCheckpoint(h: Fixture, child: RunRecord, result: I9SignerOutput) {
  const { envelope } = child;
  const checkpoint = readRunCheckpoint(h.database.authority, envelope, "lookup-source", true);
  assert.ok(checkpoint);
  assert.equal(checkpoint.runId, envelope.runId);
  assert.equal(checkpoint.attempt, envelope.attempt);
  assert.equal(checkpoint.claimGeneration, child.claimGeneration);
  assert.equal(checkpoint.descriptorVersion, envelope.descriptorVersion);
  assert.equal(envelope.contractFingerprint, predecessor.contractFingerprint);
  assert.equal(checkpoint.contractFingerprint, envelope.contractFingerprint);
  assert.equal(checkpoint.implFingerprint, predecessor.implFingerprint);
  assert.deepEqual(checkpoint.output.value, result);
  return checkpoint;
}

async function interruptAfterLookup(h: Fixture, root: RunRecord) {
  const runId = root.envelope.runId;
  const stop = new AbortController();
  h.setRepositoryView(repositories => ({ ...repositories, runCheckpoints: { ...repositories.runCheckpoints,
    insert(input) {
      const checkpoint = RunCheckpointRecordSchema.parse(input);
      const stored = checkpoint.nodeId === "lookup-source" && checkpoint.contractFingerprint === predecessor.contractFingerprint
        ? { ...checkpoint, implFingerprint: predecessor.implFingerprint } : checkpoint;
      const inserted = repositories.runCheckpoints.insert(stored);
      if (inserted.record.runId === runId && inserted.record.nodeId === "i9-lookup") stop.abort();
      return inserted;
    },
  } }));
  const execution = await h.rawExecution.execute(root, stop.signal).finally(() => h.setRepositoryView(undefined));
  assert.equal(execution.outcomes.at(-1)?.state, "abandoned");
  const { run } = execution;
  assert.ok(run);
  const claim = runClaim(run);
  assert.ok(claim);
  const now = h.clock.now().toISOString();
  const interrupted = h.database.withAuthorityTransaction(repositories => repositories.runs.transition({
    runId, expectedVersion: run.version, now, claim: { workerId: claim.workerId, claimGeneration: claim.claimGeneration },
    lifecycle: { state: "terminal", outcome: "interrupted", endedAt: now },
  }));
  assert.ok(interrupted.state === "applied");
  return interrupted.run;
}

function recoverParent(h: Fixture, source: RunRecord, active: Pick<Fixture, "descriptor" | "rawExecution">): RunRecord {
  const { database, clock } = h;
  const recovered = recordHistoricalRecover({ database, clock, lifecycle: active.rawExecution.lifecycle }, active.descriptor, {
    commandId: randomUUID(), family: "run", type: "recover-run", source: "dashboard", requestedBy: "local-operator",
    requestedAt: clock.now().toISOString(), target: { runId: source.envelope.runId, expectedVersion: source.version },
  });
  assert.ok(recovered.state === "applied", JSON.stringify(recovered));
  const target = recovered.affectedTargets[0];
  assert.ok(target?.family === "run" && target.runId !== source.envelope.runId);
  const next = database.authority.runs.get(target.runId);
  assert.ok(next);
  assert.ok(next.envelope.continuation?.checkpoints.some(row => row.nodeId === "i9-lookup" && row.runId === source.envelope.runId));
  return next;
}

async function replaySettledSigner(result: I9SignerOutput, legacy = false) {
  const lookup = legacy ? predecessorLookup : currentLookup;
  const h = await world.executionFixture(false, { selectedRow: true, dryRun: true,
    i9LookupDescriptor: lookup, readSigner: async () => result });
  const root = h.start();
  const source = await interruptAfterLookup(h, root);
  const { runs, runResults, gateResults, writeIntents } = h.database.authority;
  const [child] = runs.listChildren(root.envelope.runId);
  assert.ok(child?.lifecycle.state === "terminal" && child.lifecycle.outcome === "done");
  assert.equal(child.envelope.contractFingerprint, lookup.contractFingerprint);
  assert.equal(child.envelope.contractFingerprint === currentLookup.contractFingerprint, !legacy);
  const signerCheckpoint = legacy ? readPredecessorSignerCheckpoint(h, child, result) : undefined;
  const receipt = runResults.get(child.envelope.runId);
  assert.deepEqual(receipt?.result.value, result);
  const parentCheckpoint = readRunCheckpoint(h.database.authority, root.envelope, "i9-lookup", true);
  assert.deepEqual(parentCheckpoint?.output.value, { state: "checked", childRunId: child.envelope.runId, result });
  const active = legacy ? await h.restart({ i9LookupDescriptor: currentLookup }) : h;
  const recovered = recoverParent(h, source, active);
  const execution = await active.rawExecution.execute(recovered, new AbortController().signal);
  const run = execution.run;
  assert.ok(run);
  assert.deepEqual(gateResults.listByRun(recovered.envelope.runId), []);
  assert.deepEqual(writeIntents.listByRun(recovered.envelope.runId), []);
  assert.deepEqual(writeIntents.listByRun(root.envelope.runId), []);
  assert.deepEqual(writeIntents.listByRun(child.envelope.runId), []);
  assert.deepEqual(runs.listChildren(recovered.envelope.runId), []);
  assert.equal(h.calls.filter(call => call.system === "i9").length, 1);
  if (legacy) assert.equal(active.calls.filter(call => call.system === "i9").length, 0);
  assert.deepEqual(runResults.get(child.envelope.runId), receipt);
  if (legacy) assert.deepEqual(readPredecessorSignerCheckpoint(h, child, result), signerCheckpoint);
  assert.deepEqual(readRunCheckpoint(h.database.authority, root.envelope, "i9-lookup", true), parentCheckpoint);
  const replay = h.database.authority.timelineEvents.get(lifecycleCommandId("timeline-checkpoint-replayed", {
    runId: run.envelope.runId, nodeId: "i9-lookup", claimGeneration: run.claimGeneration,
  }));
  assert.equal(replay?.payload.kind, legacy ? undefined : "checkpoint-replayed");
  return { run, failures: h.database.authority.failures };
}

async function assertPredecessorSignerReplayRefused(result: I9SignerOutput) {
  const { run, failures } = await replaySettledSigner(result, true);
  assert.ok(run.lifecycle.state === "terminal" && run.lifecycle.outcome === "failed" && run.lifecycle.failureId);
  const failure = failures.get(run.lifecycle.failureId);
  assert.ok(failure);
  assert.equal(failure.code, "RUN_CONTINUATION_REFUSED");
  assert.match(failure.summary, /onboarding-i9-lookup-signer-revision-changed/u);
}

it("refuses parent recovery with a settled pre-upgrade unsigned child and a saved lookup checkpoint", () => {
  return assertPredecessorSignerReplayRefused(predecessorUnsigned);
});

it("refuses parent recovery with a settled pre-upgrade signed child and a saved lookup checkpoint", () => {
  return assertPredecessorSignerReplayRefused(I9ReadSection2Signer.example);
});

it.each([
  { name: "signed", result: I9ReadSection2Signer.example },
  { name: "verified blank", result: { i9Status: "unsigned", signerName: "", profileId: "900001", i9Id: "900002" } },
] as const satisfies readonly { name: string; result: I9SignerOutput }[])("replays a current $name child through parent recovery to hire review", async ({ result }) => {
  const { run } = await replaySettledSigner(result);
  assert.ok(run.lifecycle.state === "parked-gate" && run.lifecycle.gateId === ONBOARDING_WRITE_REVIEW_GATE);
});
