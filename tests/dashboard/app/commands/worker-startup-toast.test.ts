// @vitest-environment jsdom
import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { appliedWorkerStartupToast, stoppedWorkerToasts, unconfirmedBulkWorkerToast } from "../../../../src/dashboard/app/commands/worker-startup-toast.js";
import { DashboardDayWireSchema } from "../../../../src/models/dashboard/projection.js";
import { FIXTURE_DAY_WIRE, FIXTURE_NOW } from "../../../support/helpers/dashboard/mock-world/fixture-day.js";
import { runLaunchAppliedToast } from "../../../../src/dashboard/surfaces/run-start/run-launch-model.js";
import type { RunWorkerStartupFailure } from "../../../../src/rules/commands/commands.js";

const MESSAGE = "Your run is queued, but its worker did not start. Don’t start it again.";

function startup(state: "refused" | "unknown", message = MESSAGE): RunWorkerStartupFailure {
  return { state, code: "RUN_QUEUED_WORKER_UNAVAILABLE", message, detail: "spawn" };
}

const refused = startup("refused");
const unknown = startup("unknown");
const refusedToast = { tone: "warning", title: "Run queued, but no worker is available" };

describe("applied worker startup toast", () => {
  it("uses Start's warning for an applied Resume or Retry", () => {
    for (const type of ["resume", "retry"]) {
      assert.deepEqual(appliedWorkerStartupToast({ family: "run", type }, { state: "applied", workerStartup: refused }), refusedToast);
      assert.deepEqual(appliedWorkerStartupToast({ family: "run", type }, { state: "applied", workerStartup: unknown }), {
        tone: "warning", title: "Run queued; worker not confirmed yet",
      });
    }
  });

  it("stays quiet when the applied command has a worker", () => {
    assert.equal(appliedWorkerStartupToast({ family: "run", type: "resume" }, { state: "applied" }), undefined);
    assert.equal(appliedWorkerStartupToast({ family: "run", type: "retry" }, { state: "already-applied" }), undefined);
    assert.equal(appliedWorkerStartupToast({ family: "run", type: "recover-run" }, { state: "applied", workerStartup: refused }), undefined);
    assert.equal(appliedWorkerStartupToast({ family: "run", type: "pause" }, { state: "applied", workerStartup: refused }), undefined);
    assert.equal(runLaunchAppliedToast({ count: 1, rerun: false }).title, "Run started");
  });

  it("repeats the warning for an already-applied queueing command", () => {
    assert.deepEqual(appliedWorkerStartupToast({ family: "run", type: "resume" }, { state: "already-applied", workerStartup: refused }), refusedToast);
  });

  it("counts Resume all runs that have no worker in one toast", () => {
    const results = [
      { outcome: "applied", workerStartup: refused },
      { outcome: "applied" },
      { outcome: "applied", workerStartup: refused },
      { outcome: "refused" },
    ];
    assert.deepEqual(appliedWorkerStartupToast({ family: "run", type: "resume", targets: [{}, {}, {}, {}] }, { state: "vector", results }), {
      tone: "warning", title: "2 runs queued, but no worker is available",
    });
    assert.deepEqual(appliedWorkerStartupToast({ family: "run", type: "resume", targets: [{}] }, { state: "vector", results: [{ outcome: "applied", workerStartup: unknown }] }), {
      tone: "warning", title: "1 run queued; worker not confirmed yet",
    });
    assert.equal(appliedWorkerStartupToast({ family: "run", type: "resume", targets: [{}, {}] }, { state: "vector", results: [{ outcome: "applied" }, { outcome: "applied" }] }), undefined);
    assert.equal(appliedWorkerStartupToast({ family: "run", type: "cancel", targets: [{}] }, { state: "vector", results: [{ outcome: "applied", workerStartup: refused }] }), undefined);
  });

  it("warns for applied Resume all runs when another run keeps the batch unconfirmed", () => {
    const request = { family: "run", type: "resume", targets: [{}, {}] };
    const reply = { state: "vector", results: [{ outcome: "applied", workerStartup: refused }, { outcome: "refused" }] };
    const warning = { tone: "warning" as const, title: "1 run queued, but no worker is available" };
    assert.deepEqual(unconfirmedBulkWorkerToast(request, reply, false), warning);
    assert.equal(unconfirmedBulkWorkerToast(request, reply, true), undefined);
    assert.deepEqual(appliedWorkerStartupToast(request, reply), warning);
  });

  it("uses the unknown title when any Resume all run has an unknown worker", () => {
    const results = [
      { outcome: "applied", workerStartup: startup("refused", "Worker refused.") },
      { outcome: "applied", workerStartup: startup("unknown", "Worker unknown.") },
    ];
    assert.deepEqual(appliedWorkerStartupToast({ family: "run", type: "retry", targets: [{}, {}] }, { state: "vector", results }), {
      tone: "warning", title: "2 runs queued; worker not confirmed yet",
    });
  });
});

describe("stopped worker toast", () => {
  const label = (workflowId: string) => workflowId === "person-lookup" ? "Person Lookup" : workflowId;
  const queued = FIXTURE_DAY_WIRE.queueSurfaces.filter(row => row.workflowId === "person-lookup" && row.status === "queued");
  const topLevel = queued.filter(row => row.parent === null), children = queued.filter(row => row.parent !== null);
  const day = (stopReason: "crashed" | "operator" | undefined, rows = queued) => DashboardDayWireSchema.parse({ ...FIXTURE_DAY_WIRE, queueSurfaces: rows,
    workerCards: FIXTURE_DAY_WIRE.workerCards.filter(card => card.workflowId === "person-lookup").map(card => stopReason === undefined ? card
      : { ...card, state: "failed", stopReason, endedAt: FIXTURE_NOW, browsers: [], currentRun: { state: "absent", reason: "no current run" } }) });

  it("names the stopped worker while its workflow has queued runs no worker can take", () => {
    assert.ok(topLevel.length > 1 && children.length > 0);
    assert.deepEqual(stoppedWorkerToasts(day("crashed"), label), [{ tone: "warning", name: "Person Lookup", title: "Person Lookup worker crashed, open Sessions" }]);
    assert.deepEqual(stoppedWorkerToasts(day("operator", queued.slice(0, 1)), label), [{ tone: "warning", name: "Person Lookup", title: "Person Lookup worker stopped by you, open Sessions" }]);
  });

  it("keeps one setup warning until both workflows with the same refusal recover", () => {
    const workflows = ["person-lookup", "work-study"];
    const queueSurfaces = DashboardDayWireSchema.shape.queueSurfaces.parse(topLevel.slice(0, 2).map((row, index) =>
      ({ ...row, workflowId: workflows[index] })));
    const starting = FIXTURE_DAY_WIRE.workerCards.find(card => card.state === "starting");
    assert.ok(starting);
    const titles = (recovered: number, firstCrashed = false) => {
      const workerCards = DashboardDayWireSchema.shape.workerCards.parse(workflows.map((workflowId, index) => {
        const workerId = `${workflowId}-worker-1`;
        const member = { workflowId, workerId, ordinal: 1, poolIndex: 1 };
        const card = { ...starting, workflowId, workerId, member };
        if (index < recovered) return card;
        const failed = { ...card, state: "failed", endedAt: FIXTURE_NOW };
        if (firstCrashed && index === 0) return { ...failed, stopReason: "crashed" };
        return { ...failed, stopReason: "setup-refused", failureCode: "DUO_READY_CREDENTIAL_REQUIRED" };
      }));
      return stoppedWorkerToasts({ ...FIXTURE_DAY_WIRE, queueSurfaces, workerCards }, label).map(warning => warning.title);
    };
    assert.deepEqual(titles(0, true), ["Person Lookup worker crashed, open Sessions", "Duo isn't set up"]);
    assert.deepEqual(titles(0), ["Duo isn't set up"]);
    assert.deepEqual(titles(1), ["Duo isn't set up"]);
    assert.deepEqual(titles(2), []);
  });

  it("stays quiet while a worker can still take the run, or nothing waits", () => {
    assert.deepEqual(stoppedWorkerToasts(day(undefined), label), []);
    assert.deepEqual(stoppedWorkerToasts(day("crashed", []), label), []);
    const paused = queued.map(row => ({ ...row, pause: { origin: "operator", state: "paused", commandId: "00000000-0000-4000-8000-000000000123", requestedAt: FIXTURE_NOW, pausedAt: FIXTURE_NOW } }));
    assert.deepEqual(stoppedWorkerToasts(day("crashed", DashboardDayWireSchema.shape.queueSurfaces.parse(paused)), label), []);
  });

  it("tells the operator to add a worker while a workflow with queued runs has no worker at all", () => {
    const singles = topLevel.filter(row => row.surfaceKind !== "preview");
    assert.ok(singles.length > 0 && singles.length < topLevel.length);
    const none = (rows = queued, authority: "present" | "unavailable" = "present") => DashboardDayWireSchema.parse({ ...FIXTURE_DAY_WIRE, queueSurfaces: rows,
      workerCards: FIXTURE_DAY_WIRE.workerCards.filter(card => card.workflowId !== "person-lookup"),
      workerAuthority: { ...FIXTURE_DAY_WIRE.workerAuthority, state: authority, members: FIXTURE_DAY_WIRE.workerAuthority.members.filter(member => member.workflow !== "person-lookup"),
        ...(authority === "present" ? {} : { reason: "Worker membership is unavailable." }) } });
    assert.deepEqual(stoppedWorkerToasts(none(), label), [{ tone: "warning", name: "Person Lookup", title: "Person Lookup has no worker, open Sessions" }]);
    assert.deepEqual(stoppedWorkerToasts(none(queued.filter(row => row.surfaceKind === "preview")), label), []);
    assert.deepEqual(stoppedWorkerToasts(none(queued, "unavailable"), label), []);
  });

  it("leaves a queued delegated child to its root workflow's worker", () => {
    const none = DashboardDayWireSchema.parse({ ...FIXTURE_DAY_WIRE, queueSurfaces: children,
      workerCards: FIXTURE_DAY_WIRE.workerCards.filter(card => card.workflowId !== "person-lookup"),
      workerAuthority: { ...FIXTURE_DAY_WIRE.workerAuthority, state: "present", members: FIXTURE_DAY_WIRE.workerAuthority.members.filter(member => member.workflow !== "person-lookup") } });
    assert.deepEqual(stoppedWorkerToasts(none, label), []);
    assert.deepEqual(stoppedWorkerToasts(day("crashed", children), label), []);
    assert.deepEqual(stoppedWorkerToasts(day("operator", children), label), []);
  });
});
