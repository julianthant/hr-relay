import assert from "node:assert/strict";
import { afterAll, afterEach, it } from "vitest";
import { readRunCheckpoint } from "../../../src/backend/storage/sqlite/run-continuation.js";
import { createI9Driver } from "../../../src/backend/systems/i9/driver/interpreter.js";
import { I9LookupInputSchema, I9ReadSection2Signer } from "../../../src/models/systems/i9/read-section2-signer.js";
import { deriveSchemaHash } from "../../../src/models/validation/schema-bound-value.js";
import { taskImplFingerprint } from "../../../src/workflow-kit/fingerprints.js";
import { compileWorkflow } from "../../../src/workflow-kit/workflow-definition.js";
import { definitionFingerprint, referenceBindings } from "../../../src/workflow-kit/workflow-graph-compiler.js";
import { i9LookupWorkflow } from "../../../src/workflows/i9-lookup/workflow.js";
import { createOnboardingRunWorld } from "../../support/helpers/backend/onboarding-run-world.js";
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
