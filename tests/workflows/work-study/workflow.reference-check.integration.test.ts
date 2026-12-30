import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import { buildRunGate } from "../../../src/backend/runs/queries/run-detail/gate-park.js";
import { workStudyDrivers } from "../../support/fixtures/work-study-drivers.js";
import { deterministicPayPathOperations } from "../../../src/backend/systems/ucpath/driver/paypath-fake.js";
import { GateDecisionWireSchema } from "../../../src/models/dashboard/run-detail.js";
import { UcpathPayPathReadSchema } from "../../../src/models/ui/ucpath-paypath.js";
import { WorkStudyResultSchema } from "../../../src/models/workflows/work-study/result.js";
import { compileWorkflow } from "../../../src/workflow-kit/workflow-definition.js";
import { workStudyWorkflow } from "../../../src/workflows/work-study/workflow.js";
import { createReferenceCheckWriteWorld } from "../../support/helpers/backend/reference-check-write-world.js";
import { sessionFactoryHarness } from "../../support/helpers/phase1f-executor-harness.js";

const world = createReferenceCheckWriteWorld();
afterEach(world.cleanup);
const { descriptor } = compileWorkflow(workStudyWorkflow);
const REFERENCE_GATE = "reference-field-review-paypath-position";
const INPUT = { emplId: "10000001", effectiveDate: "08/03/2026" };
const ROW_ONLY_NAME = "Zebedee Quillfeather";
const read = UcpathPayPathReadSchema.parse({
  pageStateId: "ucpath.paypath.position-data-ready", observedAt: "2026-08-01T12:00:00.000Z", emplId: "10000001", displayedName: "Lee, Jordan",
  position: { effectiveDate: "07/01/2026", positionChangeReason: "", positionPool: "", positionNumber: "40012345" },
});

async function fixture(options: Parameters<typeof deterministicPayPathOperations>[0] = {}, employment: Parameters<typeof workStudyDrivers>[1] = {}) {
  const paypath = deterministicPayPathOperations({ read, ...options });
  const staged: Parameters<typeof paypath.stagePayPathWorkStudy>[0][] = [];
  const stage = paypath.stagePayPathWorkStudy.bind(paypath);
  paypath.stagePayPathWorkStudy = async target => {
    staged.push(target);
    return stage(target);
  };
  const sessions = sessionFactoryHarness(workStudyDrivers(paypath, employment));
  const f = await world.fixture(descriptor, sessions);
  const commits = () => paypath.events.filter(event => event.startsWith("commit:")).length;
  const stages = () => paypath.events.filter(event => event.startsWith("prepare:")).length;
  const holding = () => f.spreadsheet("Fall roster", "Hires", ["eid", "fullName"], [["10000009", "Blair Example"], ["10000001", "Jordan Lee"]]);
  const missing = () => f.spreadsheet("Badge list", "Issued", ["eid"], [["10000009"]]);
  const renamed = () => f.spreadsheet("Fall roster", "Hires", ["fullName", "eid"], [[ROW_ONLY_NAME, "10000001"]]);
  const saved = (runId: string) => WorkStudyResultSchema.parse(f.database.authority.runResults.get(runId)?.result.value).state;
  const card = (run: Parameters<typeof f.current>[0]) => {
    const parked = f.current(run);
    const gate = GateDecisionWireSchema.parse(buildRunGate(f.gateDeps, parked.envelope.runId, undefined, parked));
    assert.ok(gate.state === "open" && gate.decision !== undefined);
    return gate.decision;
  };
  return { ...f, paypath, commits, stages, staged, holding, missing, renamed, saved, card };
}

describe("Work-Study reference spreadsheet check", () => {
  it("skips the check with no spreadsheet picked and files as before", async () => {
    const f = await fixture(), run = await f.execute(f.start(INPUT, []));
    assert.ok(run.lifecycle.state === "terminal" && run.lifecycle.outcome === "done");
    assert.deepEqual(f.nodeSpans(run, "reference-fields-start"), [["skipped", "condition-false"]]);
    assert.deepEqual(f.nodeSpans(run, REFERENCE_GATE), [["skipped", "condition-false"]]);
    assert.deepEqual(f.checkLines(run), []);
    assert.equal(f.commits(), 1);
    assert.equal(f.saved(run.envelope.runId), "saved");
  });

  it("work-study/reference-check — files without asking when the picked spreadsheet holds the employee", async () => {
    const f = await fixture(), run = await f.execute(f.start(INPUT, [f.holding()]));
    assert.ok(run.lifecycle.state === "terminal" && run.lifecycle.outcome === "done");
    assert.deepEqual(f.checkLines(run), ["Hires, row 3: Employee ID matches", "Hires, row 3: Legal name matches"]);
    assert.deepEqual(f.nodeSpans(run, REFERENCE_GATE), [["skipped", "condition-false"]]);
    assert.equal(f.commits(), 1);
  });

  it("logs the missing row and files once without asking", async () => {
    const f = await fixture(), done = await f.execute(f.start(INPUT, [f.missing()]));
    assert.ok(done.lifecycle.state === "terminal" && done.lifecycle.outcome === "done");
    assert.deepEqual(f.checkLines(done), ["Not in Issued"]);
    assert.equal(f.commits(), 1);
    assert.equal(f.saved(done.envelope.runId), "saved");
  });

  it("stops with the same card when the name differs, with the mismatched values only in the review, and Cancel run files nothing", async () => {
    const f = await fixture(), started = f.start(INPUT, [f.renamed()]);
    const parked = await f.execute(started);
    assert.equal(parked.lifecycle.state, "parked-gate");
    const decision = f.card(started);
    assert.equal(decision.type, "review-before-write");
    assert.deepEqual(decision.options.map(option => [option.id, option.label, option.send.via]), [["continue", "Continue anyway", "gate-arm"], ["cancel-run", "Cancel run", "row-action"]]);
    const { title, spreadsheetDifferences } = decision;
    assert.deepEqual(
      { title, spreadsheetDifferences },
      { title: "Legal name differs from the spreadsheet",
        spreadsheetDifferences: [{ source: "Fall roster › Hires, row 2", rows: [{ label: "Legal name", run: "Lee, Jordan", spreadsheet: ROW_ONLY_NAME }] }] },
    );
    assert.equal(JSON.stringify(f.events(started)).includes(ROW_ONLY_NAME), false);

    assert.equal(f.cancel(started).state, "applied");
    const cancelled = f.current(started);
    assert.ok(cancelled.lifecycle.state === "terminal" && cancelled.lifecycle.outcome === "cancelled");
    assert.deepEqual([f.stages(), f.commits()], [0, 0]);
    assert.deepEqual(f.database.authority.writeIntents.listByRun(started.envelope.runId), []);
  });

  it("stops before staging when a repeated name token has only one worksheet match", async () => {
    const f = await fixture({ read: { ...read, displayedName: "Lee Lee" } });
    const reference = f.spreadsheet("Fall roster", "Hires", ["eid", "fullName"], [["10000001", "Lee Thompson"]]);
    const parked = await f.execute(f.start(INPUT, [reference]));
    assert.ok(parked.lifecycle.state === "parked-gate" && String(parked.lifecycle.gateId) === REFERENCE_GATE);
    assert.deepEqual(f.checkLines(parked), ["Hires, row 2: Employee ID matches", "Hires, row 2: Legal name differs"]);
    assert.deepEqual([f.stages(), f.commits()], [0, 0]);
    assert.deepEqual(f.database.authority.writeIntents.listByRun(parked.envelope.runId), []);
  });

  it("continues a dry run with a missing row and records its line", async () => {
    const f = await fixture(), run = await f.execute(f.start(INPUT, [f.missing()], true));
    assert.ok(run.lifecycle.state === "terminal" && run.lifecycle.outcome === "done", JSON.stringify(f.database.authority.failures.listByRun(run.envelope.runId)));
    assert.deepEqual(f.checkLines(run), ["Not in Issued"]);
    assert.deepEqual(f.nodeSpans(run, REFERENCE_GATE), [["skipped", "condition-false"]]);
    assert.equal(f.commits(), 0);
  });

  it("parks on a later field difference in a dry run and never submits", async () => {
    const f = await fixture(), started = f.start(INPUT, [f.renamed()], true);
    const parked = await f.execute(started);
    assert.ok(parked.lifecycle.state === "parked-gate" && parked.lifecycle.gateId === REFERENCE_GATE);
    assert.deepEqual([f.stages(), f.commits()], [0, 0]);
    assert.equal(f.continueAnyway(parked).state, "applied");
    const done = await f.execute(started);
    assert.ok(done.lifecycle.state === "terminal" && done.lifecycle.outcome === "done");
    assert.equal(f.commits(), 0);
    assert.deepEqual(f.database.authority.writeIntents.listByRun(started.envelope.runId), []);
  });

  it("keeps the answer across a restart; a Retry is a new run that asks again, and the person is filed once", async () => {
    const dropped: { positionPool?: string } = { positionPool: "" };
    const f = await fixture({ stagedValues: dropped }), started = f.start(INPUT, [f.renamed()]);
    assert.equal((await f.execute(started)).lifecycle.state, "parked-gate");
    assert.equal(f.continueAnyway(started).state, "applied");
    const failed = await f.execute(f.current(started));
    assert.ok(failed.lifecycle.state === "terminal" && failed.lifecycle.outcome === "failed", "PayPath did not keep a value, so the staging fails after the answer");
    assert.equal(f.commits(), 0);
    delete dropped.positionPool;
    const retry = f.retry(started);
    assert.ok(retry.state === "applied");
    const successorId = retry.affectedTargets.flatMap(target => target.family === "run" && target.runId !== started.envelope.runId ? [target.runId] : [])[0];
    const successor = successorId === undefined ? undefined : f.database.authority.runs.get(successorId);
    assert.ok(successor !== undefined && successor.envelope.retryOf === started.envelope.runId);
    const asked = await f.execute(successor);
    assert.ok(asked.lifecycle.state === "parked-gate" && String(asked.lifecycle.gateId) === REFERENCE_GATE, "a Retry is a new run, so it asks again before filing");
    assert.equal(f.commits(), 0);
    assert.equal(f.continueAnyway(successor).state, "applied");
    const filed = await f.execute(f.current(successor));
    assert.ok(filed.lifecycle.state === "terminal" && filed.lifecycle.outcome === "done");
    assert.equal(f.commits(), 1);
    assert.equal(f.saved(successor.envelope.runId), "saved");
  });
});

const rejected = { dateAlert: "Effective date precedes the employee's most recent hire date: 08/03/2026" };
const earlier = { ...INPUT, effectiveDate: "08/01/2026" };

it("cancels the verified hire date without staging or creating an intent", async () => {
  const f = await fixture(rejected, { hireDate: "08/03/2026" });
  const parked = await f.execute(f.start(earlier, [], true));
  assert.equal(parked.lifecycle.state, "parked-gate");
  const { workflow, itemId, runId, attempt } = parked.envelope;
  const assignment = f.database.authority.runCheckpoints.listByRunAttempt(workflow, itemId, runId, attempt)
    .find(checkpoint => checkpoint.nodeId === "active-status");
  assert.ok(assignment);
  const proof = {
    emplId: INPUT.emplId, emplRecord: "0", expectedName: read.displayedName, positionNumber: read.position.positionNumber,
    requestedDate: earlier.effectiveDate, hireDate: INPUT.effectiveDate, correction: true, source: "paypath-alert",
    observedAt: "2026-08-03T18:00:00.000Z",
  };
  assert.deepEqual(assignment.output.value, proof);
  assert.deepEqual(assignment.provenance.map(fact => fact.path).sort(), Object.keys(proof).sort());
  assert.equal(JSON.stringify(f.events(parked)).includes(rejected.dateAlert), false);
  assert.equal(f.card(parked).context, "PayPath refused 08/01/2026 · Hire date 08/03/2026");
  assert.equal(f.cancel(parked).state, "applied");
  assert.deepEqual([f.stages(), f.commits()], [0, 0]);
  assert.deepEqual(f.database.authority.writeIntents.listByRun(parked.envelope.runId), []);
});

it.each(["preview", "second rejection"] as const)("uses the reviewed date only in a dry run for %s", async mode => {
  const f = await fixture({ ...rejected, ...(mode === "second rejection" ? { stageRefusal: "paypath-alert-shown" as const } : {}) }, { hireDate: "08/03/2026" });
  const parked = await f.execute(f.start(earlier, [], true));
  assert.ok(parked.lifecycle.state === "parked-gate" && parked.lifecycle.gateId === "review-work-study-date");
  assert.deepEqual([f.stages(), f.commits()], [0, 0]);
  assert.equal(f.continueAnyway(parked, parked.lifecycle.gateId).state, "applied");
  const done = await f.execute(f.current(parked));
  assert.deepEqual([f.stages(), f.commits()], [1, 0]);
  assert.deepEqual(f.staged, [{
    emplId: INPUT.emplId, emplRecord: "0", expectedName: read.displayedName, positionNumber: read.position.positionNumber,
    effectiveDate: INPUT.effectiveDate, originalDate: earlier.effectiveDate, verifiedOn: INPUT.effectiveDate,
    positionChangeReason: "JRL", positionPool: "F", comments: "Updated pool id to F per work study award 08/03/2026",
  }]);
  assert.deepEqual(f.database.authority.writeIntents.listByRun(done.envelope.runId), []);
  assert.ok(done.lifecycle.state === "terminal" && done.lifecycle.outcome === (mode === "second rejection" ? "failed" : "done"));
});

it("refuses a live date change before staging", async () => {
  const f = await fixture(rejected, { hireDate: "08/03/2026" });
  const run = await f.execute(f.start(earlier, []));
  assert.ok(run.lifecycle.state === "terminal" && run.lifecycle.outcome === "failed");
  assert.deepEqual([f.stages(), f.commits()], [0, 0]);
  assert.deepEqual(f.database.authority.writeIntents.listByRun(run.envelope.runId), []);
});

it.each(["inactive", "wrong PayPath record", "missing clock-in", "missing hire date", "uncertain original"] as const)("refuses %s before any write", async reason => {
  const uncertain = reason === "uncertain original";
  const f = await fixture(uncertain ? { ...rejected, findingsUnreadable: true } : { dateRecord: reason === "wrong PayPath record" ? "1" : "0" }, {
    status: reason === "inactive" ? "Inactive" : "Active", hireDate: reason === "missing hire date" ? "" : "08/03/2026",
    punchDates: reason === "missing clock-in" ? [] : ["08/03/2026"],
  });
  const run = await f.execute(f.start(uncertain ? earlier : INPUT, [], uncertain));
  assert.ok(run.lifecycle.state === "terminal" && run.lifecycle.outcome === "failed");
  assert.deepEqual([f.stages(), f.commits()], [0, 0]);
  assert.deepEqual(f.database.authority.writeIntents.listByRun(run.envelope.runId), []);
  if (reason === "missing clock-in") assert.match(f.database.authority.failures.listByRun(run.envelope.runId)[0]?.summary ?? "", /In punch/u);
});
