import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, it } from "vitest";
import { READABLE_WORKFLOW_MODULES } from "../../../../src/backend/app/registries/workflow-registry.js";
import { createOperatorProjection } from "../../../../src/backend/app/composition/dashboard/queue.js";
import { createOperatorRunDetail } from "../../../../src/backend/app/composition/dashboard/run-detail.js";
import { buildRunLogsSection } from "../../../../src/backend/runs/queries/run-logs.js";
import { createOcrReviewWorld } from "../../../support/helpers/backend/ocr-review-world.js";
import { makeWorld } from "../../../support/helpers/backend/dashboard-harness.js";
import { testRunService } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { createDryRunPreviewResultTestWorld } from "../../../support/helpers/backend/dry-run-preview-result-world.js";
import { WRITE_FIXTURE_RUN_ID } from "../../../support/fixtures/write-sequencer-contracts.js";
import { writeFixtureDescriptor } from "../../../support/fixtures/write-sequencer-descriptors.js";

const world = createOcrReviewWorld();
afterEach(world.cleanup);
const previewWorld = createDryRunPreviewResultTestWorld();
afterEach(previewWorld.cleanup);

it("retains cancelled preview unavailability while a cancelled read-only child stays an ordinary read", async () => {
  const f = await world.fixture({ coordinator: true, dryRun: true, record: true });
  const parent = f.database.authority.runs.get(f.parentRun.envelope.runId); assert.ok(parent);
  const cancelled = f.canonical.kernel.execute({ commandId: randomUUID(), family: "run", type: "cancel", source: "dashboard",
    requestedBy: "local-operator", requestedAt: f.clock.now().toISOString(),
    target: { runId: parent.envelope.runId, expectedVersion: parent.version } });
  assert.equal(cancelled.state, "applied");
  const descriptors = { resolve: (id: string) => READABLE_WORKFLOW_MODULES.find(module => module.descriptor.id === id)?.descriptor };
  const projection = createOperatorProjection({ database: f.database, reader: f.canonical.lifecycle, descriptors,
    stateRoot: f.harness.authority.stateRoot, clock: f.clock, appVersion: "0.1.0", descriptorSetHash: parent.envelope.contractFingerprint,
    ledger: { foldActivityRange: () => { throw new Error("unrequested activity"); } } });
  projection.rebuildFromTimeline();
  const detail = createOperatorRunDetail({ database: f.database, runReader: f.canonical.lifecycle, projection,
    stateRoot: f.harness.authority.stateRoot, canonical: { database: f.database, reader: f.canonical.lifecycle, descriptors } });
  assert.ok(detail.descriptors.resolve("ocr")?.dataOrigins?.length);
  for (const runId of [parent.envelope.runId, f.run.envelope.runId]) {
    const run = f.database.authority.runs.get(runId); assert.ok(run?.lifecycle.state === "terminal");
    assert.equal(run.lifecycle.outcome, "cancelled");
    assert.equal(run.envelope.dryRun, true);
    assert.ok(f.database.authority.runResults.get(runId));
    const logs = buildRunLogsSection(detail, runId, projection.runFold(runId), { authority: run });
    assert.ok(logs.section === "logs");
    assert.deepEqual(logs.payload.dryRunPreview, runId === parent.envelope.runId
      ? { state: "unavailable", reason: "preview-not-completed" } : undefined);
    assert.deepEqual(f.database.authority.writeIntents.countDryRunEvidenceByRun(runId),
      { writeIntents: 0, writeAttempts: 0, confirmedOperations: 0 });
  }
});

it("counts a transaction whose live probe finds the UCPath record as done and names UCPath in Logs", async () => {
  const h = await previewWorld.harness(writeFixtureDescriptor);
  await h.run({ probe: { state: "present", proof: { transactionId: "T123456" } } });
  const run = h.database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
  assert.ok(run?.lifecycle.state === "terminal" && run.lifecycle.outcome === "done");
  const dashboard = await makeWorld();
  try {
    const section = buildRunLogsSection({ stateRoot: dashboard.stateRoot, authority: dashboard.authority,
      timeline: h.database.authority.timelineEvents, projection: dashboard.projection,
      canonical: { database: h.database, reader: testRunService(h.database, h.clock), descriptors: { resolve: () => writeFixtureDescriptor } },
      descriptors: { resolve: () => writeFixtureDescriptor },
    }, WRITE_FIXTURE_RUN_ID, undefined, { authority: run });
    assert.ok(section.section === "logs" && section.payload.dryRunPreview?.state === "available");
    const stage = section.payload.dryRunPreview.stages.find(entry => entry.id === "submit-write");
    assert.deepEqual(stage && { state: stage.state, detail: stage.detail, submitNotClicked: stage.submitNotClicked },
      { state: "exercised", detail: "Already in UCPath; the form was not staged.", submitNotClicked: undefined });
    assert.deepEqual(h.database.authority.writeIntents.countDryRunEvidenceByRun(WRITE_FIXTURE_RUN_ID),
      { writeIntents: 0, writeAttempts: 0, confirmedOperations: 0 });
  } finally { await dashboard.dispose(); }
});
