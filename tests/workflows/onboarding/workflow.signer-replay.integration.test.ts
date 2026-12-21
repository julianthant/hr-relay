import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, it } from "vitest";
import { readRunCheckpoint } from "../../../src/backend/storage/sqlite/run-continuation.js";
import { createI9Driver } from "../../../src/backend/systems/i9/driver/interpreter.js";
import { runClaim, type RunRecord } from "../../../src/models/run/record.js";
import { I9LookupInputSchema, I9ReadSection2Signer, type I9SignerOutput } from "../../../src/models/systems/i9/read-section2-signer.js";
import { deriveSchemaHash } from "../../../src/models/validation/schema-bound-value.js";
import { ONBOARDING_WRITE_REVIEW_GATE } from "../../../src/models/workflows/onboarding/read-write-plan.js";
import { lifecycleCommandId } from "../../../src/rules/identity/identifiers.js";
import { taskImplFingerprint } from "../../../src/workflow-kit/fingerprints.js";
import { compileWorkflow } from "../../../src/workflow-kit/workflow-definition.js";
import { definitionFingerprint, referenceBindings } from "../../../src/workflow-kit/workflow-graph-compiler.js";
import { i9LookupWorkflow } from "../../../src/workflows/i9-lookup/workflow.js";
import { createOnboardingRunWorld } from "../../support/helpers/backend/onboarding-run-world.js";
import { recordHistoricalRecover } from "../../support/helpers/backend/record-historical-recover.js";
import { fakeI9Page, i9SearchRow } from "../../support/helpers/browser/fake-i9-page.js";

const world = createOnboardingRunWorld();
afterAll(world.close);
afterEach(world.cleanup);

function baseSignerCheckpoint() {
  const baseContract = { ...I9ReadSection2Signer, input: I9LookupInputSchema };
  const { contracts, definition } = compileWorkflow(i9LookupWorkflow);
  const value = { i9Status: "unsigned", signerName: "" };
  return {
    contractFingerprint: definitionFingerprint(definition, referenceBindings(definition.steps, definition.referenceCheck),
      contracts.map(contract => contract.id === baseContract.id ? baseContract : contract)),
    implFingerprint: taskImplFingerprint(baseContract),
    output: { schemaHash: deriveSchemaHash(baseContract.output, "output"), value },
  };
}

it("runs a fresh delegated signer read despite a fresh base-format unsigned checkpoint", async () => {
  let reads = 0;
  const h = await world.executionFixture(false, { selectedRow: true, readSigner: input => {
    reads++;
    return createI9Driver(() => undefined, fakeI9Page({ rows: [i9SearchRow({ ...input, nextAction: "Complete Section 2" })] }).page)
      .readSection2Signer(input);
  } });
  const { runs, runCheckpoints, failures } = h.database.authority;
  const signal = new AbortController().signal;
  const earlier = h.start();
  await h.rawExecution.execute(earlier, signal);
  const [oldChild] = runs.listChildren(earlier.envelope.runId);
  assert.ok(oldChild?.lifecycle.state === "terminal" && oldChild.lifecycle.outcome === "failed");
  const { run: settled } = await h.rawExecution.execute(earlier, signal);
  assert.ok(settled?.lifecycle.state === "terminal" && settled.lifecycle.outcome === "failed");
  assert.equal(reads, 1);
  const { workflow, itemId, runId, attempt, descriptorVersion } = oldChild.envelope;
  const writtenAt = h.clock.now().toISOString();
  const { record: retained } = runCheckpoints.insert({
    ...baseSignerCheckpoint(), workflowId: workflow, itemId, runId, attempt, descriptorVersion,
    nodeId: "lookup-source", claimGeneration: oldChild.claimGeneration, writtenAt,
    provenance: ["i9Status", "signerName"].map(path => ({ path, source: "live", observedAt: writtenAt, originalObservedAt: writtenAt })),
  });

  const current = h.start();
  const { outcome } = await h.rawExecution.step(current, signal);
  assert.equal(outcome.state, "yielded-delegation");
  const [queued] = runs.listChildren(current.envelope.runId);
  assert.ok(queued);
  assert.equal(queued.envelope.itemId, itemId);
  assert.ok(queued.envelope.attempt > attempt);
  assert.deepEqual(readRunCheckpoint(h.database.authority, queued.envelope, "lookup-source", true), retained);
  await h.rawExecution.step(current, signal);
  assert.equal(reads, 2, "the new child must read I-9 instead of replaying the unsigned checkpoint");
  const child = runs.get(queued.envelope.runId);
  assert.ok(child?.lifecycle.state === "terminal" && child.lifecycle.outcome === "failed" && child.lifecycle.failureId);
  assert.equal(failures.get(child.lifecycle.failureId)?.code, "I9_SEARCH_INCOMPLETE_RECORD");
  assert.deepEqual(runCheckpoints.listByItem(workflow, itemId).filter(row => row.nodeId === "lookup-source"), [retained]);
});

type Fixture = Awaited<ReturnType<typeof world.executionFixture>>;

async function interruptAfterLookup(h: Fixture, root: RunRecord) {
  const runId = root.envelope.runId;
  const stop = new AbortController();
  h.setRepositoryView(repositories => ({ ...repositories, runCheckpoints: { ...repositories.runCheckpoints,
    insert(input) {
      const inserted = repositories.runCheckpoints.insert(input);
      if (inserted.record.runId === runId && inserted.record.nodeId === "i9-lookup") stop.abort();
      return inserted;
    },
  } }));
  const execution = await h.rawExecution.execute(root, stop.signal);
  h.setRepositoryView(undefined);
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

function recoverParent(h: Fixture, source: RunRecord) {
  const { database, clock } = h;
  const recovered = recordHistoricalRecover({ database, clock, lifecycle: h.rawExecution.lifecycle }, h.descriptor, {
    commandId: randomUUID(), family: "run", type: "recover-run", source: "dashboard", requestedBy: "local-operator",
    requestedAt: clock.now().toISOString(), target: { runId: source.envelope.runId, expectedVersion: source.version },
  });
  assert.ok(recovered.state === "applied", JSON.stringify(recovered));
  const target = recovered.affectedTargets[0];
  assert.ok(target?.family === "run" && target.runId !== source.envelope.runId);
  const next = database.authority.runs.get(target.runId);
  assert.ok(next?.envelope.continuation?.checkpoints.some(row => row.nodeId === "i9-lookup" && row.runId === source.envelope.runId));
  return next;
}

async function replaySettledSigner(result: I9SignerOutput, legacy = false) {
  const current = compileWorkflow(i9LookupWorkflow).descriptor;
  let lookup = legacy ? compileWorkflow({ ...i9LookupWorkflow }, baseSignerCheckpoint()).descriptor : current;
  const h = await world.executionFixture(false, { selectedRow: true, dryRun: true,
    i9LookupDescriptor: () => lookup, readSigner: async () => result });
  const root = h.start();
  const source = await interruptAfterLookup(h, root);
  const { runs, runResults, gateResults, writeIntents } = h.database.authority;
  const [child] = runs.listChildren(root.envelope.runId);
  assert.ok(child?.lifecycle.state === "terminal" && child.lifecycle.outcome === "done");
  assert.equal(child.envelope.contractFingerprint, lookup.contractFingerprint);
  assert.equal(child.envelope.contractFingerprint === current.contractFingerprint, !legacy);
  const receipt = runResults.get(child.envelope.runId);
  assert.deepEqual(receipt?.result.value, result);
  const parentCheckpoint = readRunCheckpoint(h.database.authority, root.envelope, "i9-lookup", true);
  assert.deepEqual(parentCheckpoint?.output.value, { state: "checked", childRunId: child.envelope.runId, result });
  lookup = current;
  const recovered = recoverParent(h, source);
  const execution = await h.rawExecution.execute(recovered, new AbortController().signal);
  const run = execution.run;
  assert.ok(run);
  assert.deepEqual(gateResults.listByRun(recovered.envelope.runId), []);
  assert.deepEqual(writeIntents.listByRun(recovered.envelope.runId), []);
  assert.deepEqual(writeIntents.listByRun(root.envelope.runId), []);
  assert.deepEqual(writeIntents.listByRun(child.envelope.runId), []);
  assert.deepEqual(runs.listChildren(recovered.envelope.runId), []);
  assert.equal(h.calls.filter(call => call.system === "i9").length, 1);
  assert.deepEqual(runResults.get(child.envelope.runId), receipt);
  assert.deepEqual(readRunCheckpoint(h.database.authority, root.envelope, "i9-lookup", true), parentCheckpoint);
  const replay = h.database.authority.timelineEvents.get(lifecycleCommandId("timeline-checkpoint-replayed", {
    runId: run.envelope.runId, nodeId: "i9-lookup", claimGeneration: run.claimGeneration,
  }));
  assert.equal(replay?.payload.kind, legacy ? undefined : "checkpoint-replayed");
  return { run, failures: h.database.authority.failures };
}

it("refuses parent recovery with a settled pre-upgrade unsigned child and a saved lookup checkpoint", async () => {
  const { run, failures } = await replaySettledSigner({ i9Status: "unsigned", signerName: "" }, true);
  assert.ok(run.lifecycle.state === "terminal" && run.lifecycle.outcome === "failed" && run.lifecycle.failureId);
  const failure = failures.get(run.lifecycle.failureId);
  assert.ok(failure);
  assert.equal(failure.code, "RUN_CONTINUATION_REFUSED");
  assert.match(failure.summary, /onboarding-i9-lookup-signer-revision-changed/u);
});

it.each([
  { name: "signed", result: I9ReadSection2Signer.example },
  { name: "verified blank", result: { i9Status: "unsigned", signerName: "", profileId: "900001", i9Id: "900002" } },
] as const satisfies readonly { name: string; result: I9SignerOutput }[])("replays a current $name child through parent recovery to hire review", async ({ result }) => {
  const { run } = await replaySettledSigner(result);
  assert.ok(run.lifecycle.state === "parked-gate" && run.lifecycle.gateId === ONBOARDING_WRITE_REVIEW_GATE);
});
