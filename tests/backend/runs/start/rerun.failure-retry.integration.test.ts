import assert from "node:assert/strict";
import { afterEach, it } from "vitest";
import { sourceBoundHarness } from "../../../support/fixtures/integration/source-bound-fixtures.js";
import { sourceBoundReadDescriptor, sourceBoundReadStores } from "../../../support/fixtures/source-bound-read-fixtures.js";

const disposers: (() => Promise<void>)[] = [];
afterEach(async () => { for (const dispose of disposers.splice(0)) await dispose(); });

async function failedSource() {
  const h = await sourceBoundHarness(sourceBoundReadDescriptor, world => sourceBoundReadStores(world, 1));
  disposers.push(h.dispose);
  const run = h.start(h.proposal());
  assert.equal((await h.execute(run)).state, "failed");
  return { h, source: h.fresh(run) };
}

it("keeps warning preview, Rerun planning and native Retry available after an independent same-item lookup", async () => {
  const { h, source } = await failedSource();
  const independent = h.start(h.proposal());
  assert.equal(independent.envelope.itemId, source.envelope.itemId);
  assert.ok(independent.envelope.attempt > source.envelope.attempt);
  assert.equal(independent.envelope.retryOf, undefined);
  assert.equal(independent.envelope.sourceBound, undefined);
  assert.equal((await h.execute(independent)).state, "done");

  const rerun = h.proposal(source).rerun;
  assert.ok(rerun);
  assert.deepEqual(h.planner.previewWarnings({ workflowId: h.descriptor.id, source: rerun.source }).rerun, rerun);
  const result = h.kernel.execute({ commandId: h.ids.uuid(), requestedAt: h.clock.now().toISOString(),
    requestedBy: "local-operator", source: "run-detail", family: "run", type: "retry",
    target: { runId: source.envelope.runId, expectedVersion: source.version } });
  assert.equal(result.state, "applied");
  assert.ok(h.database.authority.runs.listByWorkflow(h.descriptor.id).some(run => run.envelope.retryOf === source.envelope.runId));
});

it("preserves ordinary Rerun confirmation after a source-bound same-item lookup settles", async () => {
  const { h, source } = await failedSource();
  const pending = h.proposal(source);
  const successor = h.start(h.proposal(source));
  assert.equal(successor.envelope.sourceBound?.source.runId, source.envelope.runId);
  assert.equal((await h.execute(successor)).state, "done");
  assert.equal(h.fresh(source).version, source.version);
  assert.equal(h.proposal(h.fresh(successor)).rerun?.source.runId, successor.envelope.runId);
  const repeated = h.start(pending);
  assert.equal(repeated.envelope.retryOf, source.envelope.runId);
  assert.equal(repeated.envelope.sourceBound?.source.runId, source.envelope.runId);
});
