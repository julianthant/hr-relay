import assert from "node:assert/strict";
import { it } from "vitest";
import { childRetrySourceMatches } from "../../../../src/dashboard/app/commands/command-dispatch.js";
import { RunDetailWireSchema } from "../../../../src/models/dashboard/run-detail.js";
import { createDashboardModelFixtures } from "../../../support/helpers/dashboard-model-fixtures.js";

const { DETAIL, RUN_2, NOW } = createDashboardModelFixtures();

it("matches a child Retry to a stopped run only when it is the current OnBase filing", () => {
  const cancelled = { ...DETAIL, header: { ...DETAIL.header, workflowId: "onbase", status: "cancelled", parentRunId: RUN_2 },
    outcome: { state: "terminal", result: "cancelled", completedAt: NOW },
    cancellation: { title: "Run cancelled", at: NOW, requestedBy: "operator", outcome: "You cancelled this run." } };
  const filingAttempts = { currentRunId: DETAIL.runId, stopAllowed: false,
    attempts: [{ runId: DETAIL.runId, partitionDay: "2026-12-04", attempt: 1, version: DETAIL.rowRevision }] };
  const filing = RunDetailWireSchema.parse({ ...cancelled, filingAttempts }), other = RunDetailWireSchema.parse(cancelled);
  const target = { runId: filing.runId, expectedVersion: filing.rowRevision };
  assert.equal(childRetrySourceMatches(filing, target), true);
  assert.equal(childRetrySourceMatches(other, target), false);
  assert.equal(childRetrySourceMatches(filing, { ...target, expectedVersion: filing.rowRevision + 1 }), false);
  assert.equal(childRetrySourceMatches(RunDetailWireSchema.parse({ ...cancelled, header: { ...cancelled.header, parentRunId: undefined }, filingAttempts }), target), false);
});
