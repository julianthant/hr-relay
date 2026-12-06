import assert from "node:assert/strict";
import { it } from "vitest";
import { sessionTallies, sessionsFromDay, type SessionWorker } from "../../../../src/dashboard/surfaces/sessions/sessions-view-model.js";
import { launchWorkflows } from "../../../../src/dashboard/surfaces/run-start/run-launch-model.js";
import { parseWorkflows } from "../../../../src/dashboard/surfaces/shell/shell-model.js";
import { buildWorkflowCatalog } from "../../../../src/dashboard/surfaces/workflows/workflow-catalog-model.js";
import { FIXTURE_DAY_WIRE, FIXTURE_NOW, FIXTURE_START_PICKER_BOOTSTRAP } from "../../../support/helpers/dashboard/mock-world/fixture-day.js";
import { servedFixtureSources } from "../../../support/helpers/dashboard/mock-world/workflow-composition.js";

const worker = (id: string, state: SessionWorker["state"], ended?: true): SessionWorker => ({ id, label: id, workflowId: "person-lookup", workflow: "Person Lookup",
  action: "", state, browsers: [], ...(ended === undefined ? {} : { ended }) });

it("counts only live workers while any are live", () => {
  const tallies = sessionTallies([worker("a", "running"), worker("b", "failed", true), worker("c", "failed", true)]);
  assert.deepEqual(tallies.filter(tally => tally.count > 0), [{ state: "running", count: 1 }]);
});

it("shows a newly served worker as it starts and attaches its run and browsers when ready", () => {
  const day = FIXTURE_DAY_WIRE;
  const [running, , starting, ended] = day.workerCards;
  assert(running.currentRun.state === "present");
  const runId = running.currentRun.runId;
  const row = day.queueSurfaces.find(run => run.runId === runId);
  assert(row);
  const workflows = launchWorkflows(parseWorkflows(FIXTURE_START_PICKER_BOOTSTRAP.workflows));
  const catalog = buildWorkflowCatalog(workflows, servedFixtureSources(workflows));
  const first = sessionsFromDay({ ...day, workerCards: [ended, starting] }, catalog, FIXTURE_NOW);
  assert(first.state === "ready");
  assert.equal(first.workers[0].ended, true);
  assert.deepEqual(sessionTallies(first.workers).filter(tally => tally.count > 0), [{ state: "starting", count: 1 }]);

  const next = sessionsFromDay({ ...day, workerCards: [ended, { ...starting, state: "running", currentRun: running.currentRun,
    browsers: running.browsers }] }, catalog, FIXTURE_NOW);
  assert(next.state === "ready");
  assert.deepEqual(sessionTallies(next.workers).filter(tally => tally.count > 0), [{ state: "running", count: 1 }]);
  const live = next.workers.find(member => member.id === starting.workerId);
  assert(live);
  assert.equal(live.workflow, "Person Lookup");
  assert.equal(live.subject, row.title);
  assert.deepEqual(live.browsers.map(browser => browser.id).sort(), running.browsers.map(browser => browser.sessionId).sort());
});
