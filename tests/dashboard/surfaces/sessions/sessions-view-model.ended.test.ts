import assert from "node:assert/strict";
import { it } from "vitest";
import { sessionTallies, type SessionWorker } from "../../../../src/dashboard/surfaces/sessions/sessions-view-model.js";

const worker = (id: string, state: SessionWorker["state"], ended?: true): SessionWorker => ({ id, label: id, workflowId: "person-lookup", workflow: "Person Lookup",
  action: "", state, browsers: [], ...(ended === undefined ? {} : { ended }) });

it("counts only live workers while any are live", () => {
  const tallies = sessionTallies([worker("a", "running"), worker("b", "failed", true), worker("c", "failed", true)]);
  assert.deepEqual(tallies.filter(tally => tally.count > 0), [{ state: "running", count: 1 }]);
});

it("counts a worker that just started beside ended ones", () => {
  const tallies = sessionTallies([worker("new", "starting"), worker("old", "failed", true)]);
  assert.deepEqual(tallies.filter(tally => tally.count > 0), [{ state: "starting", count: 1 }]);
});
