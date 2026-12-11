import assert from "node:assert/strict";
import { it } from "vitest";
import { sessionTallies, sessionsFromDay } from "../../../../src/dashboard/surfaces/sessions/sessions-view-model.js";
import { launchWorkflows } from "../../../../src/dashboard/surfaces/run-start/run-launch-model.js";
import { parseWorkflows } from "../../../../src/dashboard/surfaces/shell/shell-model.js";
import { buildWorkflowCatalog } from "../../../../src/dashboard/surfaces/workflows/workflow-catalog-model.js";
import { FIXTURE_DAY_WIRE, FIXTURE_NOW, FIXTURE_START_PICKER_BOOTSTRAP } from "../../../support/helpers/dashboard/mock-world/fixture-day.js";
import { servedFixtureSources } from "../../../support/helpers/dashboard/mock-world/workflow-composition.js";

it("lists no settled worker that has no current run", () => {
  const day = FIXTURE_DAY_WIRE;
  const [running, , starting, settled] = day.workerCards;
  assert(settled.state === "failed" && settled.currentRun.state !== "present");
  const ended = { ...settled, stopReason: "crashed" as const };
  const workflows = launchWorkflows(parseWorkflows(FIXTURE_START_PICKER_BOOTSTRAP.workflows));
  const catalog = buildWorkflowCatalog(workflows, servedFixtureSources(workflows));
  const view = sessionsFromDay({ ...day, workerCards: [running, ended, starting] }, catalog, FIXTURE_NOW);
  assert(view.state === "ready");
  assert.deepEqual(view.workers.map(member => member.id), [running.workerId, starting.workerId]);
  const alone = sessionsFromDay({ ...day, workerCards: [ended] }, catalog, FIXTURE_NOW);
  assert(alone.state === "ready");
  assert.equal(alone.workers.length, 0);
});

it.each(["not-started", "setup-refused"] as const)("marks a failed %s worker with no run ended and leaves it out of the counts", stopReason => {
  const day = FIXTURE_DAY_WIRE;
  const [running, , , settled] = day.workerCards;
  const workflows = launchWorkflows(parseWorkflows(FIXTURE_START_PICKER_BOOTSTRAP.workflows));
  const catalog = buildWorkflowCatalog(workflows, servedFixtureSources(workflows));
  const view = sessionsFromDay({ ...day, workerCards: [running, { ...settled, stopReason }] }, catalog, FIXTURE_NOW);
  assert(view.state === "ready");
  assert.deepEqual(view.workers.map(member => [member.id, member.ended]), [[running.workerId, undefined], [settled.workerId, true]]);
  assert.deepEqual(sessionTallies(view.workers).filter(tally => tally.count > 0), [{ state: "running", count: 1 }]);
});

it("keeps a failed worker that has a run in the strip and in the counts", () => {
  const day = FIXTURE_DAY_WIRE;
  const [running, , , settled] = day.workerCards;
  const workflows = launchWorkflows(parseWorkflows(FIXTURE_START_PICKER_BOOTSTRAP.workflows));
  const catalog = buildWorkflowCatalog(workflows, servedFixtureSources(workflows));
  const view = sessionsFromDay({ ...day, workerCards: [{ ...settled, stopReason: "crashed", currentRun: running.currentRun }] }, catalog, FIXTURE_NOW);
  assert(view.state === "ready");
  assert.equal(view.workers[0].ended, undefined);
  assert.deepEqual(sessionTallies(view.workers).filter(tally => tally.count > 0), [{ state: "failed", count: 1 }]);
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
  assert.deepEqual(first.workers.map(member => member.id), [starting.workerId]);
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
