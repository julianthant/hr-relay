// @vitest-environment jsdom
import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import { DashboardClientError, httpError } from "../../../../src/dashboard/client/errors.js";
import { RerunValuesRequestSchema, RerunValuesSnapshotSchema } from "../../../../src/models/dashboard/rerun-values.js";
import { createRunStartDialogHarness } from "../../../support/helpers/dashboard/run-start-dialog-harness.js";

const h = createRunStartDialogHarness();
afterEach(h.cleanup);

const SOURCE = RerunValuesRequestSchema.parse({ runId: "22222222-2222-4222-8222-222222222222", expectedVersion: 3 });
const SNAPSHOT = RerunValuesSnapshotSchema.parse({
  source: { runId: SOURCE.runId, version: SOURCE.expectedVersion, workflow: h.WORKFLOWS[0].workflowId,
    descriptorVersion: h.WORKFLOWS[0].version, contractFingerprint: h.HASH, outcome: "done", dryRun: false, priority: "interactive", browserMode: "headless" },
  sourceInput: { state: "unavailable", reason: "protected" },
  steps: h.WORKFLOWS[0].steps.map(step => ({ key: step.key, state: "completed", nodes: [{ nodeId: step.key, state: "completed", reason: "checkpoint" }] })),
  values: [], transactions: [],
});
const FALLBACK = /outside the wire-error contract|request failed with status/u;

async function open(reads: (() => Promise<never>)[]) {
  let attempt = 0;
  const dialog = await h.openDialog(h.stubClient({
    rerunValues: async () => {
      const failing = reads[attempt];
      attempt += 1;
      if (failing !== undefined) return failing();
      return { state: "available", snapshot: SNAPSHOT };
    },
  }), { workflows: h.WORKFLOWS, panelWorkflowId: h.WORKFLOW_ID, rerunSource: SOURCE });
  for (let wait = 0; wait < 6; wait += 1) await h.settle();
  return { dialog, attempts: () => attempt };
}

describe("a Rerun whose earlier run cannot be read", () => {
  it("shows the operator sentence and Retry for a reply outside the error contract, then reads again", async () => {
    const { dialog, attempts } = await open([async () => { throw httpError(500, "<html>boom</html>"); }]);
    assert.match(dialog.text(), /Couldn't read the earlier run\. Try again\./u);
    assert.doesNotMatch(dialog.text(), FALLBACK);
    await dialog.press("Retry");
    for (let wait = 0; wait < 6; wait += 1) await h.settle();
    assert.equal(attempts(), 2);
    assert.doesNotMatch(dialog.text(), /Couldn't read the earlier run/u);
  });

  it("keeps the server's own sentence for a failure that carries the contract and offers Retry only when retryable", async () => {
    const { dialog } = await open([async () => { throw new DashboardClientError({ kind: "http", status: 409, code: "RUN_VERSION_CHANGED", message: "This run changed.", retryable: false }); }]);
    assert.match(dialog.text(), /This run changed\./u);
    assert.equal([...document.body.querySelectorAll("button")].some(button => button.textContent?.trim() === "Retry"), false);
  });
});
