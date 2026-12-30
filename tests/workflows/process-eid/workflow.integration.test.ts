import { createOperatorProjection } from "../../../src/backend/app/composition/dashboard/queue.js";
import { createTransactionHistory } from "../../../src/backend/storage/sqlite/transaction-history.js";
import { aggregateMemberRetryAvailable } from "../../../src/backend/runs/queries/run-retry.js";
import { delegationRefreshEligible } from "../../../src/backend/storage/sqlite/delegation-refresh.js";
import { authorizeWorkflowDelegationRefresh } from "../../../src/workflow-kit/workflow.js";
import { WriteIntentRecordSchema, deriveWriteBindingProofDigest } from "../../../src/rules/write-safety/write-safety.js";
import { deriveWriteAuthorityReason } from "../../../src/rules/write-safety/write-authority-reason.js";
import { ATOMIC_WRITE_COMMIT, WRITE_INTENT_ATTEMPTING } from "../../support/fixtures/phase1c-contract-fixtures.js";
import { createRunTerminalEvidenceResult, terminalEvidenceResult } from "../../../src/models/run/result.js";
import { randomUUID } from "node:crypto";
import { createStartPlanService } from "../../../src/backend/runs/commands/start-plan-service.js";
import { lifecycleCommandId } from "../../../src/rules/identity/identifiers.js";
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
import { processEidRow, processEidLookup, processEidPeople } from "../../support/fixtures/process-eid.js";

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

async function legalFixture(livedName = processEidRow.livedName) {
  const f = await fixture("Avery Legalperson");
  const sheet = f.spreadsheet("Legal roster", "Roster", ["livedName", "transactionNumber", "eid", "fullName"],
    [[livedName, processEidRow.transactionNumber, "", "Avery Legalperson"]]);
  return { ...f, sheet: { ...sheet, typeId: PROCESS_EID_ROSTER_TYPE } };
}

it.each([processEidRow.livedName, ""])("publishes the legal match and preserves the lived cell %j", async livedName => {
  const f = await legalFixture(livedName);
  const run = f.start({ source: "roster" }, [f.sheet]);
  await f.execute(run);
  const result = ProcessEidResult.parse(f.database.authority.runResults.get(run.envelope.runId)?.result.value);
  assert.ok(result.workbook && "libraryId" in result.workbook);
  const cells = f.database.authority.workbooks.read(result.workbook.libraryId)?.workbook.sheets[0].rows[1].cells;
  assert.equal(cells?.[5].value, livedName);
  assert.equal(cells?.[6].value, "Avery Legalperson");
  assert.equal(cells?.[11].value, "legal");
  assert.equal(cells?.[12].value, "10000001");
  assert.equal(f.database.authority.workbooks.read(f.sheet.libraryId)?.version, f.sheet.expectedVersion);
});

it("labels a similar name as unresolved in the workbook without an employee ID", async () => {
  const f = await fixture("Jordyn Sampleworker");
  const run = f.start({ source: "roster" }, [f.sheet]);
  await f.execute(run);
  const result = ProcessEidResult.parse(f.database.authority.runResults.get(run.envelope.runId)?.result.value);
  assert.ok(result.workbook?.state === "saved");
  const cells = f.library.read(result.workbook.libraryId).workbook.sheets[0].rows[1].cells;
  assert.deepEqual(cells.slice(8, 13).map(cell => cell.value), ["unresolved", "Jordyn Sampleworker", "similar", "none", ""]);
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

it("settles a name mismatch as a failed child without assigning its ID", async () => {
  const f = await fixture("Unrelated Differentperson");
  const run = f.start({ source: "roster" }, [f.sheet]);
  await f.execute(run);
  await f.execute(run);
  assert.deepEqual(f.database.authority.failures.listByRun(run.envelope.runId).map(failure => failure.summary), []);
  const result = ProcessEidResult.parse(f.database.authority.runResults.get(run.envelope.runId)?.result.value);
  assert.equal(result.members[0].state, "failed");
  assert.ok(result.workbook);
  assert.equal(f.reads(), 1);
});

it("withholds the published ID when the hire name proves only one token", async () => {
  const f = await fixture(processEidRow.livedName.split(" ")[0]);
  const run = f.start({ source: "roster" }, [f.sheet]);
  await f.execute(run);
  await f.execute(run);
  const result = ProcessEidResult.parse(f.database.authority.runResults.get(run.envelope.runId)?.result.value);
  assert.equal(result.members[0].state, "failed");
  assert.ok(result.workbook && "libraryId" in result.workbook);
  const row = f.database.authority.workbooks.read(result.workbook.libraryId)?.workbook.sheets[0].rows[1];
  assert.equal(row?.cells[12].value, "");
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

async function failedRoster() {
  const f = await fixture();
  f.failNextRead();
  const run = f.start({ source: "roster" }, [f.sheet]);
  await f.execute(run);
  await f.execute(run);
  const before = ProcessEidResult.parse(f.database.authority.runResults.get(run.envelope.runId)?.result.value);
  assert.equal(before.members.length, 1);
  assert.equal(before.members[0].state, "failed");
  const member = f.database.authority.runs.get(before.members[0].runId);
  assert.ok(member);
  assert.equal(member.envelope.parent?.runId, run.envelope.runId);
  assert.equal(member.envelope.workflow, child.id);
  return { f, run: f.current(run), member, before };
}

it("refuses roster refresh for preview, publication retries and outstanding or unknown writes", async () => {
  const { f, run, member } = await failedRoster();
  assert.equal(authorizeWorkflowDelegationRefresh(parent, { ...run, envelope: { ...run.envelope, dryRun: true } }), undefined);
  const authorization = authorizeWorkflowDelegationRefresh(parent, run);
  assert.ok(authorization);
  f.database.withAuthorityTransaction(repositories => {
    assert.equal(delegationRefreshEligible(repositories, run, authorization, "members"), true);
    assert.equal(aggregateMemberRetryAvailable(repositories, f.lifecycle, member, resolve), true);
    assert.equal(delegationRefreshEligible(repositories, run, authorization, "read-results"), false);
    const publisher = repositories.runs.listChildren(run.envelope.runId).find(row => row.envelope.workflow === results.id);
    assert.ok(publisher);
    for (const owner of [run, member, publisher]) {
      const { runId, itemId, workflow } = owner.envelope;
      const bindingProof = { ...WRITE_INTENT_ATTEMPTING.bindingProof, runId };
      for (const state of [{ status: "attempting" },
        { status: "committed", completionProof: ATOMIC_WRITE_COMMIT.completionProof, confirmedAt: ATOMIC_WRITE_COMMIT.confirmedAt },
        { status: "parked", parkedCode: "unknown", message: "Synthetic UNKNOWN",
          authorityReason: deriveWriteAuthorityReason("recovery-probe-unknown", "probe", "synthetic") }]) {
        const intent = WriteIntentRecordSchema.parse({ ...WRITE_INTENT_ATTEMPTING, workflowId: workflow, itemId, runId,
          bindingProof, bindingProofDigest: deriveWriteBindingProofDigest(bindingProof), ...state });
        const observed = { ...repositories, writeIntents: { ...repositories.writeIntents,
          listByRun: (id: string) => id === runId ? [intent] : repositories.writeIntents.listByRun(id) } };
        assert.equal(delegationRefreshEligible(observed, run, authorization, "members"), false);
        assert.equal(aggregateMemberRetryAvailable(observed, f.lifecycle, member, resolve), false);
      }
    }
  });
});

it("refuses a second failed row while the first roster refresh waits or is queued for publication", async () => {
  const f = await fixture();
  const sheet = f.spreadsheet("Two hires", "Roster", ["livedName", "transactionNumber", "eid"],
    processEidPeople.slice(0, 2).map(person => [person.ucpathName, person.transactionNumber, ""]));
  const run = f.start({ source: "roster" }, [{ ...sheet, typeId: PROCESS_EID_ROSTER_TYPE }]);
  for (const expectedReads of [1, 2]) {
    f.failNextRead();
    await f.execute(run);
    assert.equal(f.reads(), expectedReads);
  }
  const completed = await f.execute(run);
  const { runs, runResults, lifecycleJournal, workbooks } = f.database.authority;
  const { runId } = run.envelope;
  const original = runResults.getSettlement(runId, completed.version);
  assert.ok(original);
  const before = ProcessEidResult.parse(runResults.get(runId)?.result.value);
  assert.deepEqual(before.members.map(member => member.state), ["failed", "failed"]);
  const [first, sibling] = before.members.map(member => runs.get(member.runId));
  assert.ok(first && sibling);
  const projection = createOperatorProjection({ database: f.database, reader: f.lifecycle, stateRoot: f.stateRoot,
    clock: f.clock, appVersion: "0.1.0", descriptors: { resolve }, descriptorSetHash: parent.contractFingerprint,
    ledger: createTransactionHistory(f.database.authority) });
  const retryOf = (id: string) => projection.queueSurface(id)?.actions.find(action => action.key === "retry-member");
  const retry = retryOf(first.envelope.runId);
  assert.ok(retry?.kind === "command");
  assert.equal(retry.command, "retry");
  assert.equal(retry.expectedVersion, first.version);
  assert.deepEqual(retry.placement, ["footer", "menu"]);
  assert.deepEqual(retryOf(sibling.envelope.runId)?.placement, ["footer", "menu"]);
  const published = workbooks.list();
  f.clock.advanceWall(1);
  const command = { commandId: randomUUID(), family: "run", type: "retry", source: "queue-row",
    requestedAt: f.clock.now().toISOString(), requestedBy: LOCAL_OPERATOR_ACTOR_ID,
    target: { runId: first.envelope.runId, expectedVersion: retry.expectedVersion } };
  const accepted = f.kernel.execute(command);
  assert.equal(accepted.state, "applied");
  for (const phase of ["waiting", "settled"]) {
    const current = f.current(run);
    assert.equal(current.lifecycle.state, "queued");
    assert.equal(current.delegationRefresh?.phase, phase);
    assert.equal(retryOf(first.envelope.runId), undefined);
    assert.equal(retryOf(sibling.envelope.runId), undefined);
    const journal = lifecycleJournal.listDelegationRefreshes(runId);
    const children = runs.listChildren(runId);
    assert.equal(f.kernel.execute(command).state, "already-applied");
    const commandId = randomUUID();
    const refused = f.kernel.execute({ ...command, commandId, target: { runId: sibling.envelope.runId, expectedVersion: sibling.version } });
    assert.equal(refused.state, "rejected");
    assert.equal(refused.code, "RUN_CONTINUATION_REFUSED");
    const retryId = lifecycleCommandId("operator-retry", commandId);
    assert.equal(lifecycleJournal.getCommand(retryId), undefined);
    assert.equal(lifecycleJournal.findAuditByCommand(retryId), undefined);
    assert.deepEqual(f.current(run), current);
    assert.deepEqual(runs.listChildren(runId), children);
    assert.deepEqual(lifecycleJournal.listDelegationRefreshes(runId), journal);
    assert.deepEqual(workbooks.list(), published);
    assert.deepEqual(runResults.getSettlement(runId, completed.version), original);
    if (phase === "waiting") await f.step(run, new AbortController().signal);
  }
  await f.execute(run);
  const after = ProcessEidResult.parse(runResults.get(runId)?.result.value);
  assert.deepEqual(after.members.map(member => member.state), ["done", "failed"]);
  assert.ok(appliedRunIds(accepted).includes(after.members[0].runId));
  assert.equal(after.members[1].runId, sibling.envelope.runId);
  assert.equal(retryOf(first.envelope.runId), undefined);
  assert.equal(retryOf(after.members[0].runId), undefined);
  const remaining = retryOf(sibling.envelope.runId);
  assert.ok(remaining?.kind === "command");
  assert.equal(remaining.expectedVersion, sibling.version);
  assert.deepEqual(remaining.placement, ["footer", "menu"]);
  assert.equal(workbooks.list().length, published.length + 1);
  assert.deepEqual(runResults.getSettlement(runId, completed.version), original);
});

it("publishes a new immutable results workbook after a member retry", async () => {
  const { f, run, member, before } = await failedRoster();
  const original = f.database.authority.runResults.getSettlement(run.envelope.runId, run.version);
  assert.ok(original);
  assert.ok(before.workbook?.state === "saved");
  const workbook = f.library.read(before.workbook.libraryId);
  f.clock.advanceWall(1);
  const retried = f.retry(member);
  assert.equal(retried.state, "applied");
  assert.equal(f.current(run).delegationRefresh?.phase, "waiting");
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
  assert.equal(f.current(run).delegationRefresh?.phase, "settled");
  assert.deepEqual(f.database.authority.runResults.getSettlement(run.envelope.runId, run.version), original);
  assert.deepEqual(f.library.read(workbook.libraryId), workbook);
  const children = f.database.authority.runs.listChildren(run.envelope.runId);
  assert.equal(children.filter(row => row.envelope.workflow === results.id).length, 2);
  for (const row of [run, ...children]) assert.deepEqual(f.database.authority.writeIntents.listByRun(row.envelope.runId), []);
});

it("publishes the independent row while refusing repeated transactions before lookup", async () => {
  const f = await fixture();
  const sheet = f.spreadsheet("Mixed roster", "Roster", ["livedName", "transactionNumber", "eid"], [
    ["First Sample", "T009000002", ""],
    [processEidRow.livedName, processEidRow.transactionNumber, ""],
    ["Second Sample", "T009000002", ""],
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
  assert.deepEqual(rows?.slice(1).map(row => row.cells[12].value), ["", "10000001", ""]);
});

it("resumes delegation in a fresh executor and reruns from a new capture without overwriting the result", async () => {
  const f = await fixture();
  const run = f.start({ source: "roster" }, [f.sheet]);
  await f.step(run, new AbortController().signal);
  const restarted = f.freshExecutor();
  const { run: done } = await restarted.execute(run, new AbortController().signal);
  assert.ok(done?.lifecycle.state === "terminal" && done.lifecycle.outcome === "done");
  const result = ProcessEidResult.parse(f.database.authority.runResults.get(run.envelope.runId)?.result.value);
  assert.ok(result.workbook?.state === "saved");
  const original = f.library.read(result.workbook.libraryId);
  const selectedStepKeys = parent.timeline.map(step => step.key);
  const rerun = f.start({ source: "roster" }, [f.sheet], false, { selectedStepKeys,
    rerunSource: { runId: done.envelope.runId, expectedVersion: done.version, intent: "rerun", selectedStepKeys } });
  await f.execute(rerun);
  const next = ProcessEidResult.parse(f.database.authority.runResults.get(rerun.envelope.runId)?.result.value);
  assert.ok(next.workbook?.state === "saved");
  assert.notEqual(next.workbook.libraryId, original.libraryId);
  assert.deepEqual(f.library.read(original.libraryId), original);
  const children = f.database.authority.runs.listChildren(rerun.envelope.runId);
  const publisher = children.find(member => member.envelope.workflow === results.id);
  assert.ok(publisher);
  assert.equal(publisher.envelope.recovery, "restart-from-start");
  assert.equal(children.find(member => member.envelope.workflow === child.id)?.envelope.recovery, undefined);
  assert.equal(f.database.authority.workbooks.list().length, 3);
  assert.deepEqual(f.library.read(next.workbook.libraryId).workbook.sheets[0].rows.map(row => row.cells),
    original.workbook.sheets[0].rows.map(row => row.cells));
  await f.freshExecutor().execute(rerun, new AbortController().signal);
  assert.equal(f.database.authority.workbooks.list().length, 3);
  assert.deepEqual(next.roster, result.roster);
  assert.equal(f.reads(), 2);
});

async function interruptRoster() {
  const reads: string[] = [];
  const sessions = sessionFactoryHarness({ ucpath: () => ({ ...healthyUcpathDriver(),
    async readTransactionEmployee({ transactionNumber }: { transactionNumber: string }) {
      reads.push(transactionNumber);
      const person = processEidPeople.find(candidate => candidate.transactionNumber === transactionNumber);
      assert.ok(person);
      return { ...processEidLookup, ...person };
    },
  }) });
  const f = await world.fixture(parent, sessions, resolve);
  const people = processEidPeople.slice(0, 3);
  const source = f.spreadsheet("Three hires", "Roster", ["livedName", "transactionNumber", "eid"],
    people.map(person => [person.ucpathName, person.transactionNumber, ""]));
  const sheet = { ...source, typeId: PROCESS_EID_ROSTER_TYPE };
  const run = f.start({ source: "roster" }, [sheet]);
  const signal = new AbortController().signal;
  await f.step(run, signal);
  const { run: completed } = await f.step(run, signal);
  const children = f.database.authority.runs.listChildren(run.envelope.runId);
  assert.equal(children.length, 3);
  const stored = f.database.authority.runResults;
  assert.deepEqual(children.filter(child => stored.get(child.envelope.runId)).map(child => child.envelope.runId), [completed.envelope.runId]);
  const first = ProcessEidRowResult.parse(stored.get(completed.envelope.runId)?.result.value);
  assert.deepEqual(reads, [first.row.transactionNumber]);
  assert.equal(first.row.rowId, `row-${String(people.findIndex(person => person.transactionNumber === first.row.transactionNumber))}`);
  assert.equal(f.database.authority.workbooks.list().length, 1);
  return { ...f, run, sheet, people, reads, completed, first, signal };
}

it("resumes only unfinished siblings and reruns against the edited worksheet in a new workbook", async () => {
  const f = await interruptRoster();
  const { run: done } = await f.freshExecutor().execute(f.run, f.signal);
  assert.ok(done?.lifecycle.state === "terminal" && done.lifecycle.outcome === "done");
  const result = ProcessEidResult.parse(f.database.authority.runResults.get(done.envelope.runId)?.result.value);
  assert.deepEqual(f.reads.toSorted(), f.people.map(person => person.transactionNumber));
  assert.equal(result.members[f.first.row.sourceOrder - 1].runId, f.completed.envelope.runId);
  assert.ok(result.workbook?.state === "saved");
  const original = f.library.read(result.workbook.libraryId);
  assert.equal(f.database.authority.workbooks.list().length, 2);
  const identities = original.workbook.sheets[0].rows.slice(1).map(row => [row.cells[3].value, row.cells[7].value, row.cells[12].value]);
  assert.deepEqual(identities, f.people.map((person, index) => [`row-${String(index)}`, person.transactionNumber, person.emplId]));
  const source = f.library.read(f.sheet.libraryId);
  assert.equal(source.version, f.sheet.expectedVersion);
  const edited = structuredClone(source.workbook);
  const replacement = processEidPeople[3];
  edited.sheets[0].rows[1].cells[0].value = replacement.ucpathName;
  edited.sheets[0].rows[1].cells[1].value = replacement.transactionNumber;
  const saved = f.library.save(source.libraryId, source.version, edited);
  const selectedStepKeys = parent.timeline.map(step => step.key);
  const rerun = f.start({ source: "roster" }, [{ ...f.sheet, expectedVersion: saved.version }], false, { selectedStepKeys,
    rerunSource: { runId: done.envelope.runId, expectedVersion: done.version, intent: "rerun", selectedStepKeys } });
  await f.execute(rerun);
  const next = ProcessEidResult.parse(f.database.authority.runResults.get(rerun.envelope.runId)?.result.value);
  assert.ok(next.workbook?.state === "saved");
  assert.notEqual(next.workbook.libraryId, original.libraryId);
  assert.notEqual(next.roster.rows[0].sourceDigest, result.roster.rows[0].sourceDigest);
  assert.equal(next.roster.rows[0].workbookVersion, saved.version);
  assert.deepEqual(f.reads.slice(3).toSorted(), processEidPeople.slice(1).map(person => person.transactionNumber));
  const rows = f.library.read(next.workbook.libraryId).workbook.sheets[0].rows.slice(1);
  assert.deepEqual(rows.map(row => [row.cells[3].value, row.cells[7].value, row.cells[12].value]),
    [["row-0", replacement.transactionNumber, replacement.emplId], ...identities.slice(1)]);
  assert.deepEqual(f.library.read(original.libraryId), original);
  assert.deepEqual(f.library.read(source.libraryId), saved);
});

it("cancels pending siblings after one recorded result without publishing", async () => {
  const f = await interruptRoster();
  assert.equal(f.cancel(f.run).state, "applied");
  const stopped = f.current(f.run);
  assert.ok(stopped.lifecycle.state === "terminal" && stopped.lifecycle.outcome === "cancelled");
  const children = f.database.authority.runs.listChildren(f.run.envelope.runId);
  assert.equal(children.length, 3);
  for (const member of children) {
    assert.equal(member.lifecycle.state, "terminal");
    assert.equal(member.lifecycle.outcome, member.envelope.runId === f.completed.envelope.runId ? "done" : "cancelled");
  }
  assert.deepEqual(f.database.authority.runResults.get(f.completed.envelope.runId)?.result.value, f.first);
  assert.deepEqual(f.reads, [f.first.row.transactionNumber]);
  assert.equal(f.database.authority.workbooks.list().length, 1);
  const stored = f.database.authority.runResults.get(stopped.envelope.runId);
  assert.ok(stored);
  const evidence = terminalEvidenceResult(stored);
  assert.ok(evidence?.kind === "lifecycle-evidence");
  assert.equal(evidence.outcome, "cancelled");
  assert.equal(evidence.appliedVersion, stopped.version);
  assert.deepEqual(stored, createRunTerminalEvidenceResult(stopped, evidence));
  assert.equal(ProcessEidResult.safeParse(stored.result.value).success, false);
  assert.ok(children.every(member => member.envelope.workflow === child.id));
});
