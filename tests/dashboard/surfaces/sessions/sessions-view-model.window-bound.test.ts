import assert from "node:assert/strict";
import { it } from "vitest";
import { sessionTallies, sessionsFromDay } from "../../../../src/dashboard/surfaces/sessions/sessions-view-model.js";
import { launchWorkflows } from "../../../../src/dashboard/surfaces/run-start/run-launch-model.js";
import { parseWorkflows } from "../../../../src/dashboard/surfaces/shell/shell-model.js";
import { buildWorkflowCatalog } from "../../../../src/dashboard/surfaces/workflows/workflow-catalog-model.js";
import { FIXTURE_DAY_WIRE, FIXTURE_NOW, FIXTURE_START_PICKER_BOOTSTRAP } from "../../../support/helpers/dashboard/mock-world/fixture-day.js";
import { servedFixtureSources } from "../../../support/helpers/dashboard/mock-world/workflow-composition.js";

const workflows = launchWorkflows(parseWorkflows(FIXTURE_START_PICKER_BOOTSTRAP.workflows));
const catalog = buildWorkflowCatalog(workflows, servedFixtureSources(workflows));
const listed = (workerCards: typeof FIXTURE_DAY_WIRE.workerCards) => {
  const view = sessionsFromDay({ ...FIXTURE_DAY_WIRE, workerCards }, catalog, FIXTURE_NOW);
  assert(view.state === "ready");
  return view;
};

it("lists a worker while its browser window is open and drops its card once the window closes", () => {
  const running = FIXTURE_DAY_WIRE.workerCards.find(card => card.state === "running" && card.browsers.length > 0);
  assert(running);
  assert.deepEqual(listed([running]).workers.map(worker => worker.id), [running.workerId]);
  assert.deepEqual(listed([{ ...running, browsers: [] }]).workers, []);
});

it("lists no worker without an open window, whatever its stored phase", () => {
  const [card] = FIXTURE_DAY_WIRE.workerCards;
  for (const state of ["idle", "starting", "waiting", "paused"] as const) assert.deepEqual(listed([{ ...card, state, browsers: [] }]).workers, [], state);
  const failed = FIXTURE_DAY_WIRE.workerCards.find(candidate => candidate.state === "failed");
  assert(failed);
  assert.deepEqual(listed([failed]).workers, []);
  assert.deepEqual(listed([{ ...failed, stopReason: "not-started" }]).workers, []);
});

it("counts only workers whose window is open", () => {
  const open = FIXTURE_DAY_WIRE.workerCards.filter(card => card.browsers.length > 0);
  assert(open.length > 0);
  const view = listed(FIXTURE_DAY_WIRE.workerCards);
  assert.equal(view.workers.length, open.length);
  assert.equal(sessionTallies(view.workers).reduce((sum, tally) => sum + tally.count, 0), open.length);
  assert(!sessionTallies(view.workers).some(tally => (tally.state === "failed" || tally.state === "stopped") && tally.count > 0));
});
