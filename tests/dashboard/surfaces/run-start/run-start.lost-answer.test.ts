// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { afterEach, it } from "vitest";
import type { RunStartWorkflow } from "../../../../src/dashboard/surfaces/run-start/run-start.js";
import { StartCommandRequestSchema, type CommandResult } from "../../../../src/rules/commands/commands.js";
import { h, typed, settleAll, settleLong, planFor } from "./run-start.dialog-plan.js";

afterEach(h.cleanup);

it("starts another workflow while the first start has no answer", async () => {
  const other: RunStartWorkflow = { ...typed, workflowId: "separations", label: "Separations" };
  const first = Promise.withResolvers<CommandResult>();
  const started: string[] = [];
  const applied: string[] = [];
  const dialog = await h.openDialog(h.stubClient({
    submitStartPlan: async request => planFor(request),
    executeCommand: async input => {
      started.push(StartCommandRequestSchema.parse(input).target.workflowId);
      return started.length === 1 ? first.promise : h.APPLIED;
    },
  }), { workflows: [typed, other], panelWorkflowId: typed.workflowId }, workflowId => applied.push(workflowId));
  await dialog.type(h.TYPED);
  await dialog.press("Start live run");
  await settleAll();
  assert.deepEqual(started, [typed.workflowId]);
  await dialog.press("Close");
  await dialog.rerender({ open: false });
  await dialog.rerender({ open: true, panelWorkflowId: other.workflowId });
  assert.doesNotMatch(dialog.text(), /not confirmed|readback|Replay/iu);
  await dialog.type(h.TYPED);
  await dialog.press("Start live run");
  await settleLong();
  assert.deepEqual(started, [typed.workflowId, other.workflowId]);
  assert.deepEqual(applied, [other.workflowId]);
  await act(async () => first.reject(new Error("connection lost")));
  await settleLong();
  assert.deepEqual(applied, [other.workflowId]);
  assert.doesNotMatch(dialog.text(), /not confirmed|readback|Replay/iu);
});
