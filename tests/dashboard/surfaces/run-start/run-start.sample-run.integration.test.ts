// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { afterEach, it, vi } from "vitest";
import { PositiveIntSchema, RunIdSchema } from "../../../../src/rules/identity/ids.js";
import { createRunStartDialogHarness } from "../../../support/helpers/dashboard/run-start-dialog-harness.js";
import { RerunValuesSnapshotSchema } from "../../../../src/models/dashboard/rerun-values.js";
import { RUN_DIALOG_RERUN_SOURCE } from "../../../support/fixtures/dashboard/run-dialog-story-fixtures.js";
import { typed, snapshot } from "./run-start.dialog-plan.js";

const h = createRunStartDialogHarness();
afterEach(h.cleanup);

it("refuses a Rerun of a sample run with a toast and closes, never planning", async () => {
  const planned: unknown[] = [];
  await h.openDialog(h.stubClient({
    rerunValues: async () => ({ state: "refused", code: "sample-run" }),
    submitStartPlan: async input => { planned.push(input); throw new Error("unexpected plan"); },
  }), { workflows: h.WORKFLOWS, panelWorkflowId: h.WORKFLOW_ID, rerunSource: { runId: RunIdSchema.parse("5a000000-0000-4000-8000-000000000009"), expectedVersion: PositiveIntSchema.parse(3) } });
  for (let wait = 0; wait < 6; wait += 1) await h.settle();
  assert.deepEqual([...document.querySelectorAll('[data-slot="toast"]')].map(toast => toast.textContent), ["Sample run: nothing runs."]);
  assert.equal(h.closed.at(-1), false);
  assert.deepEqual(planned, []);
});

const SAMPLE_REASON = "This sample dashboard is read-only. Open an installed Relay profile to check readiness and start a run.";

it.each([false, true])("keeps both launch modes blocked in a sample, rerun = %s", async rerun => {
  const planned = vi.fn(async () => h.planResponse("5a000000-0000-4000-8000-000000000001"));
  const executed = vi.fn(async () => h.APPLIED);
  const prepare = vi.fn(async () => { throw new Error("unexpected readiness command"); });
  const client = h.stubClient({ readPreflight: async () => ({ state: "unavailable", code: "PREFLIGHT_SAMPLE_READ_ONLY", reason: SAMPLE_REASON }),
    rerunPreflight: prepare, submitStartPlan: planned, executeCommand: executed });
  const open = async (dryRun = false) => {
    const drySnapshot = RerunValuesSnapshotSchema.parse({ ...snapshot, source: { ...snapshot.source, dryRun } });
    const dialog = await h.openDialog({ ...client, rerunValues: async () => ({ state: "available", snapshot: drySnapshot }) }, {
      workflows: [typed], panelWorkflowId: typed.workflowId, ...(rerun ? { rerunSource: RUN_DIALOG_RERUN_SOURCE } : {}) });
    for (let wait = 0; wait < 6; wait += 1) await h.settle();
    if (!rerun) await dialog.type(h.TYPED);
    await dialog.press("Next");
    for (let wait = 0; wait < 6; wait += 1) await h.settle();
    return dialog;
  };
  const dialog = await open();
  assert.ok(dialog.text().includes(SAMPLE_REASON), dialog.text());
  assert.equal(dialog.disabled("Start live run"), true);
  await dialog.press("Start live run");
  assert.equal(await dialog.enter({ on: document.body }), false);
  let dry = dialog;
  if (rerun) {
    await h.cleanup();
    dry = await open(true);
  } else {
    const toggle = [...document.querySelectorAll<HTMLInputElement>('[role="switch"]')].find(node => node.closest("label")?.textContent?.includes("Dry run"));
    assert.ok(toggle);
    await act(async () => { toggle.click(); });
  }
  assert.equal(dry.disabled("Start dry run"), true);
  await dry.press("Start dry run");
  assert.ok(dry.text().includes(SAMPLE_REASON), dry.text());
  assert.deepEqual([planned.mock.calls, executed.mock.calls, prepare.mock.calls], [[], [], []]);
  assert.equal(h.buttons().some(button => ["Check again", "Retry"].includes(h.buttonName(button))), false);
});
