import assert from "node:assert/strict";
import { it } from "vitest";
import { sessionTallies, type SessionWorker } from "../../../../src/dashboard/surfaces/sessions/sessions-view-model.js";

const worker = (id: string, state: SessionWorker["state"], ended?: true): SessionWorker => ({ id, label: id, workflowId: "person-lookup", workflow: "Person Lookup",
  action: "", state, browsers: [], ...(ended === undefined ? {} : { ended }) });

it("counts only live workers while any are live", () => {
  const tallies = sessionTallies([worker("a", "running"), worker("b", "failed", true), worker("c", "failed", true)]);
  assert.deepEqual(tallies.filter(tally => tally.count > 0), [{ state: "running", count: 1 }]);
});

it("counts ended workers when none are live", () => {
  const tallies = sessionTallies([worker("b", "failed", true)]);
  assert.deepEqual(tallies.filter(tally => tally.count > 0), [{ state: "failed", count: 1 }]);
});
