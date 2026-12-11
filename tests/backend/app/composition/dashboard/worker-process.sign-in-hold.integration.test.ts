import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import { ERROR_CATALOG } from "../../../../../src/models/failures/error-catalog.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../../src/rules/identity/ids.js";
import { createDashboardPoolTestWorld, type ControlHarness } from "../../../../support/helpers/backend/dashboard-pool-world.js";

const { WORKFLOW, openControlHarness, settleMicrotasks, view, dashboardLaunch, launchCommands, cleanup } = createDashboardPoolTestWorld();
afterEach(cleanup);

const HOLD_PREFIX = `RUN_SIGN_IN_HOLD_CANCELLED: ${ERROR_CATALOG.RUN_SIGN_IN_HOLD_CANCELLED.text}`;

function workflowRuns(h: ControlHarness) {
  return h.database.authority.runs.listByWorkflow(WORKFLOW);
}

async function failSignIn(h: ControlHarness, index: number, code: "DUO_PROMPT_STALLED" | "UCPATH_SIGN_IN_FAILED") {
  const child = h.children[index];
  assert.ok(child);
  child.emit({ kind: "worker-failed", code });
  child.exit(1, null);
  await settleMicrotasks();
}

describe("a member whose sign-in fails holds its worker", () => {
  it.each(["DUO_PROMPT_STALLED", "UCPATH_SIGN_IN_FAILED"] as const)("starts no replacement after %s and cancels the queued members when no worker is left", async code => {
    const h = await openControlHarness({}, undefined, { maxWorkers: 1 });
    assert.equal((await launchCommands(h).submit(dashboardLaunch(h, "10873690", { items: 2 }).request)).state, "applied");
    await settleMicrotasks();
    assert.equal(h.children.length, 1);
    await failSignIn(h, 0, code);
    assert.equal(h.children.length, 1, "a sign-in hold starts no replacement worker");
    assert.equal(view(h).exit?.outcome, "crashed");
    assert.equal(h.faults.length, 0);
    const runs = workflowRuns(h);
    assert.equal(runs.length, 2);
    for (const run of runs) {
      assert.ok(run.lifecycle.state === "terminal" && run.lifecycle.outcome === "cancelled", run.envelope.runId);
      assert.equal(run.lifecycle.errorSummary, `${HOLD_PREFIX} (${code})`);
    }
    const notices = h.database.authority.notifications.listByActor(LOCAL_OPERATOR_ACTOR_ID)
      .filter(notice => notice.title === "RUN_SIGN_IN_HOLD_CANCELLED");
    assert.equal(notices.length, 2);
  });

  it("starts a fresh worker for a run admitted after the hold", async () => {
    const h = await openControlHarness({}, undefined, { maxWorkers: 1 });
    assert.equal((await launchCommands(h).submit(dashboardLaunch(h, "10873690").request)).state, "applied");
    await settleMicrotasks();
    await failSignIn(h, 0, "DUO_PROMPT_STALLED");
    assert.equal(h.children.length, 1);
    h.clock.advanceWall(60_000);
    assert.equal((await launchCommands(h).submit(dashboardLaunch(h, "10873691").request)).state, "applied");
    await settleMicrotasks();
    assert.equal(h.children.length, 2, "an operator-started run gets one fresh worker");
    assert.equal(view(h).state, "running");
    const queued = workflowRuns(h).filter(run => run.lifecycle.state === "queued");
    assert.equal(queued.length, 1);
  });

  it("leaves queued members to a worker that is still running", async () => {
    const h = await openControlHarness({}, undefined, { maxWorkers: 2 });
    assert.equal((await launchCommands(h).submit(dashboardLaunch(h, "10873690", { items: 2 }).request)).state, "applied");
    await settleMicrotasks();
    assert.equal(h.children.length, 2);
    await failSignIn(h, 0, "DUO_PROMPT_STALLED");
    assert.equal(h.children.length, 2, "the held worker is not replaced");
    assert.equal(workflowRuns(h).filter(run => run.lifecycle.state === "queued").length, 2);
    assert.equal(h.faults.length, 0);
  });
});
