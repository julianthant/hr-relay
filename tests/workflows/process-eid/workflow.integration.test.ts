import { ERROR_CATALOG } from "../../../src/models/failures/error-catalog.js";
import { randomUUID } from "node:crypto";
import { createStartPlanService } from "../../../src/backend/runs/commands/start-plan-service.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../src/rules/identity/ids.js";
import assert from "node:assert/strict";
import { afterEach, it } from "vitest";
import { createReferenceCheckWriteWorld } from "../../support/helpers/backend/reference-check-write-world.js";
import { healthyUcpathDriver, sessionFactoryHarness } from "../../support/helpers/phase1f-executor-harness.js";
import { compileWorkflow } from "../../../src/workflow-kit/workflow-definition.js";
import { processEidWorkflow } from "../../../src/workflows/process-eid/workflow.js";
import { processEidResultsWorkflow } from "../../../src/workflows/process-eid-results/workflow.js";
import { processEidRowWorkflow } from "../../../src/workflows/process-eid-row/workflow.js";
import { PROCESS_EID_ROSTER_TYPE } from "../../../src/models/workflows/process-eid/roster.js";
import { ProcessEidResult } from "../../../src/models/workflows/process-eid/result.js";
import { ProcessEidRowResult } from "../../../src/models/workflows/process-eid-row/match-employee.js";
import { appliedRunIds } from "../../support/fixtures/operator-command-fixtures.js";
import { processEidRow, processEidLookup } from "../../support/fixtures/process-eid.js";

const world = createReferenceCheckWriteWorld();
afterEach(world.cleanup);
const parent = compileWorkflow(processEidWorkflow).descriptor;
const child = compileWorkflow(processEidRowWorkflow).descriptor;
const results = compileWorkflow(processEidResultsWorkflow).descriptor;
const resolve = (id: string) => [parent, child, results].find(descriptor => descriptor.id === id);

async function fixture(ucpathName = "Jordan Sampleworker") {
  let reads = 0, failNext = false;
  const sessions = sessionFactoryHarness({ ucpath: () => ({ ...healthyUcpathDriver(),
    async readTransactionEmployee() {
      reads++;
      if (failNext) {
        failNext = false;
        throw new Error("synthetic unavailable");
      }
      return { ...processEidLookup, ucpathName };
    },
  }) });
  const f = await world.fixture(parent, sessions, resolve);
  const sheet = f.spreadsheet("Synthetic onboarding", "Onboarding", ["livedName", "transactionNumber", "eid"],
    [[processEidRow.livedName, processEidRow.transactionNumber, ""]]);
  return { ...f, sessions, reads: () => reads, failNextRead: () => { failNext = true; }, sheet: { ...sheet, typeId: PROCESS_EID_ROSTER_TYPE } };
}

async function legalFixture() {
  const f = await fixture("Avery Legalperson");
  const sheet = f.spreadsheet("Legal roster", "Roster", ["livedName", "transactionNumber", "eid", "fullName"],
    [[processEidRow.livedName, processEidRow.transactionNumber, "", "Avery Legalperson"]]);
  return { ...f, sheet: { ...sheet, typeId: PROCESS_EID_ROSTER_TYPE } };
}

it("confirms a four-field plan and publishes an ID matching only the legal spelling", async () => {
  const f = await legalFixture();
  const run = f.start({ source: "roster" }, [f.sheet]);
  await f.execute(run);
  const result = ProcessEidResult.parse(f.database.authority.runResults.get(run.envelope.runId)?.result.value);
  assert.ok(result.workbook && "libraryId" in result.workbook);
  const cells = f.database.authority.workbooks.read(result.workbook.libraryId)?.workbook.sheets[0].rows[1].cells;
  assert.equal(cells?.[6].value, "Avery Legalperson");
  assert.equal(cells?.[11].value, "legal");
  assert.equal(cells?.[12].value, "10000001");
  assert.equal(f.database.authority.workbooks.read(f.sheet.libraryId)?.version, f.sheet.expectedVersion);
});

it("requires a new plan when Legal Name is unmapped between planning and confirmation", async () => {
  const f = await legalFixture();
  const active = f.database.authority.runtimeConfig.get();
  assert.ok(active);
  const planner = createStartPlanService({ authority: f.database, authorityRead: f.database, descriptors: { resolve },
    workbooks: f.library, clock: f.clock, ids: { uuid: randomUUID }, planTtlMs: 600_000, plannedBy: LOCAL_OPERATOR_ACTOR_ID,
    configFingerprint: active.configFingerprint, configSnapshotId: active.configSnapshotId });
  const plan = planner.plan({ workflowId: parent.id, submissions: [{ source: "roster" }], dryRun: false,
    workbookReferences: [f.sheet], selectedStepKeys: parent.timeline.map(step => step.key) });
  assert.equal(plan.planned.length, 1);
  const current = f.library.read(f.sheet.libraryId);
  const changed = structuredClone(current.workbook);
  changed.sheets[0].columnBindings = changed.sheets[0].columnBindings?.map(binding =>
    binding.fieldId === "fullName" ? { ...binding, fieldId: null, basis: "unmapped" } : binding);
  f.library.save(f.sheet.libraryId, current.version, changed);
  const result = f.kernel.execute({ commandId: randomUUID(), family: "start", type: "start-run", source: "dashboard",
    requestedBy: LOCAL_OPERATOR_ACTOR_ID, requestedAt: f.clock.now().toISOString(),
    target: { workflowId: parent.id, startPlanId: plan.startPlanId, expectedVersion: plan.expectedVersion }, payload: plan.fingerprints });
  assert.equal(result.state, "rejected");
  assert.equal(result.code, "replan-required");
  assert.equal(f.sessions.opens(), 0);
});

it("executes captured roster children and publishes a separate workbook without HR writes", async () => {
  const f = await fixture();
  const run = f.start({ source: "roster" }, [f.sheet]);
  const settled = await f.execute(run);
  const failures = f.database.authority.failures.listByRun(run.envelope.runId);
  assert.deepEqual(failures.map(failure => failure.summary), []);
  assert.equal(settled.lifecycle.state, "terminal", JSON.stringify(f.database.authority.runs.listChildren(run.envelope.runId).map(row => ({
    lifecycle: row.lifecycle, failures: f.database.authority.failures.listByRun(row.envelope.runId),
  }))));
  const result = ProcessEidResult.parse(f.database.authority.runResults.get(run.envelope.runId)?.result.value);
  assert.equal(result.members.length, 1);
  assert.equal(result.members[0].state, "done");
  if (result.members[0].state !== "done") assert.fail("row did not complete");
  assert.equal(result.members[0].output.emplId, "10000001");
  assert.ok(result.workbook);
  assert.equal(f.reads(), 1);
  assert.deepEqual(f.database.authority.writeIntents.listByRun(run.envelope.runId), []);
  assert.equal(f.database.authority.workbooks.read(f.sheet.libraryId)?.version, f.sheet.expectedVersion);
});

it("reports an unresolved name without assigning its ID", async () => {
  const f = await fixture("Unrelated Differentperson");
  const run = f.start({ source: "roster" }, [f.sheet]);
  await f.execute(run);
  await f.execute(run);
  assert.deepEqual(f.database.authority.failures.listByRun(run.envelope.runId).map(failure => failure.summary), []);
  const result = ProcessEidResult.parse(f.database.authority.runResults.get(run.envelope.runId)?.result.value);
  assert.equal(result.members[0].state, "done");
  assert.equal(result.members[0].output.state, "unresolved");
  assert.equal(result.members[0].output.emplId, null);
  assert.ok(result.workbook);
  assert.equal(f.reads(), 1);
});

it("withholds the published ID when the hire name proves only one token", async () => {
  const f = await fixture(processEidRow.livedName.split(" ")[0]);
  const run = f.start({ source: "roster" }, [f.sheet]);
  await f.execute(run);
  await f.execute(run);
  const result = ProcessEidResult.parse(f.database.authority.runResults.get(run.envelope.runId)?.result.value);
  assert.equal(result.members[0].state, "done");
  assert.equal(result.members[0].output.state, "unresolved");
  assert.equal(result.members[0].output.emplId, null);
  assert.ok(result.workbook && "libraryId" in result.workbook);
  const row = f.database.authority.workbooks.read(result.workbook.libraryId)?.workbook.sheets[0].rows[1];
  assert.equal(row?.cells[12].value, "");
  assert.equal(row?.cells[15].value, ERROR_CATALOG.PROCESS_EID_NAME_MISMATCH.text);
  assert.equal(f.reads(), 1);
});

it("retries a failed member through the kernel and preserves its captured row binding", async () => {
  let reads = 0;
  const sessions = sessionFactoryHarness({ ucpath: () => ({ ...healthyUcpathDriver(),
    async readTransactionEmployee() {
      reads++;
      if (reads === 1) throw new Error("synthetic unavailable");
      return processEidLookup;
    },
  }) });
  const f = await world.fixture(child, sessions);
  const run = f.start(processEidRow, []);
  await f.execute(run);
  assert.ok(f.database.authority.failures.listByRun(run.envelope.runId).length);
  const retried = f.retry(run);
  assert.ok(retried.state === "applied" || retried.state === "already-applied");
  const replacement = appliedRunIds(retried).map(id => f.database.authority.runs.get(id)).find(candidate => candidate?.envelope.retryOf === run.envelope.runId);
  assert.ok(replacement);
  await f.execute(replacement);
  assert.deepEqual(f.database.authority.failures.listByRun(replacement.envelope.runId).filter(failure => failure.attempt > 1).map(failure => failure.summary), []);
  const value = ProcessEidRowResult.parse(f.database.authority.runResults.get(replacement.envelope.runId)?.result.value);
  assert.equal(value.emplId, "10000001");
  assert.deepEqual(value.row, processEidRow);
  assert.equal(reads, 2);
});

it("cancels a queued roster through the kernel before any browser acquisition", async () => {
  const f = await fixture();
  const run = f.start({ source: "roster" }, [f.sheet]);
  const cancelled = f.cancel(run);
  assert.ok(cancelled.state === "applied" || cancelled.state === "already-applied");
  assert.equal(f.reads(), 0);
  assert.equal(f.sessions.opens(), 0);
});

it("publishes a new immutable results workbook after a member retry", async () => {
  const f = await fixture();
  f.failNextRead();
  const run = f.start({ source: "roster" }, [f.sheet]);
  await f.execute(run);
  await f.execute(run);
  const before = ProcessEidResult.parse(f.database.authority.runResults.get(run.envelope.runId)?.result.value);
  const member = f.database.authority.runs.listChildren(run.envelope.runId)[0];
  assert.ok(member);
  f.clock.advanceWall(1);
  const retried = f.retry(member);
  assert.equal(retried.state, "applied");
  await f.step(run, new AbortController().signal);
  await f.execute(run);
  assert.deepEqual(f.database.authority.failures.listByRun(run.envelope.runId).map(failure => failure.summary), []);
  assert.ok(before.workbook);
  const after = ProcessEidResult.parse(f.database.authority.runResults.get(run.envelope.runId)?.result.value);
  assert.equal(after.members[0].state, "done", JSON.stringify(f.database.authority.runs.listChildren(run.envelope.runId).map(child => ({
    workflow: child.envelope.workflow, failures: f.database.authority.failures.listByRun(child.envelope.runId),
  }))));
  assert.ok(after.workbook && before.workbook && "libraryId" in after.workbook && "libraryId" in before.workbook);
  assert.notEqual(after.workbook.libraryId, before.workbook.libraryId);
  assert.equal(f.database.authority.workbooks.read(before.workbook.libraryId)?.workbook.sheets[0].rows[1].cells[15].value,
    ERROR_CATALOG.PROCESS_EID_TRANSACTION_UNREADABLE.text);
  assert.equal(f.database.authority.workbooks.read(before.workbook.libraryId)?.workbook.sheets[0].rows[1].cells[12].value, "");
  assert.equal(f.database.authority.workbooks.read(after.workbook.libraryId)?.workbook.sheets[0].rows[1].cells[12].value, "10000001");
  const published = f.database.authority.workbooks.list().length;
  await f.execute(run);
  assert.equal(f.database.authority.workbooks.list().length, published);
  const replacement = appliedRunIds(retried).map(id => f.database.authority.runs.get(id)).find(candidate => candidate?.envelope.retryOf === member.envelope.runId);
  assert.ok(replacement);
  const corrected = ProcessEidRowResult.parse(f.database.authority.runResults.get(replacement.envelope.runId)?.result.value);
  assert.equal(corrected.state, "found");
  assert.equal(corrected.emplId, "10000001");
});

it("publishes the independent row while refusing repeated transactions before lookup", async () => {
  const f = await fixture();
  const sheet = f.spreadsheet("Mixed roster", "Roster", ["livedName", "transactionNumber", "eid"], [
    ["First Sample", "T009000002", ""],
    [processEidRow.livedName, processEidRow.transactionNumber, ""],
    ["Second Sample", "T009000002", ""],
    ["", "T009000003", ""],
    ["Another Person", "invalid", ""],
  ]);
  const run = f.start({ source: "roster" }, [{ ...sheet, typeId: PROCESS_EID_ROSTER_TYPE }]);
  let settled = await f.execute(run);
  for (let remaining = 3; remaining > 0 && settled.lifecycle.state !== "terminal"; remaining--) settled = await f.execute(run);
  assert.equal(settled.lifecycle.state, "terminal", JSON.stringify(f.database.authority.runs.listChildren(run.envelope.runId).map(row => row.lifecycle.state)));
  assert.deepEqual(f.database.authority.failures.listByRun(run.envelope.runId).map(failure => failure.summary), []);
  const result = ProcessEidResult.parse(f.database.authority.runResults.get(run.envelope.runId)?.result.value);
  assert.deepEqual(result.members.map(member => member.state), ["failed", "done", "failed"]);
  assert.equal(f.reads(), 1);
  assert.ok(result.workbook && "libraryId" in result.workbook);
  const rows = f.database.authority.workbooks.read(result.workbook.libraryId)?.workbook.sheets[0].rows;
  assert.deepEqual(rows?.slice(1).map(row => row.cells[12].value), ["", "10000001", "", "", ""]);
  assert.deepEqual(rows?.slice(1).map(row => row.cells[15].value), [
    ERROR_CATALOG.PROCESS_EID_ROSTER_CONFLICT.text, "", ERROR_CATALOG.PROCESS_EID_ROSTER_CONFLICT.text,
    ERROR_CATALOG.PROCESS_EID_MISSING_NAME.text, ERROR_CATALOG.PROCESS_EID_INVALID_TRANSACTION.text,
  ]);
});

it("publishes a blank ID and a review reason for a similar transaction name", async () => {
  const f = await fixture("Jordyn Sampleworker");
  const run = f.start({ source: "roster" }, [f.sheet]);
  await f.execute(run);
  const result = ProcessEidResult.parse(f.database.authority.runResults.get(run.envelope.runId)?.result.value);
  assert.ok(result.workbook && "libraryId" in result.workbook);
  const cells = f.database.authority.workbooks.read(result.workbook.libraryId)?.workbook.sheets[0].rows[1].cells;
  assert.equal(cells?.[10].value, "similar");
  assert.equal(cells?.[12].value, "");
  assert.equal(cells?.[15].value, ERROR_CATALOG.PROCESS_EID_NAME_SIMILAR.text);
});
