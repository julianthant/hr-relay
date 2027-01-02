import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { testWorkerLifetime } from "../../support/fixtures/run-lifecycle-fixtures.js";
import { afterEach, it } from "vitest";
import { UCPATH_SMART_HR_SAVE_AND_SUBMIT_BUTTON } from "../../../src/models/ui/ucpath-smart-hr-termination.js";
import { rebuildCommitInput } from "../../../src/backend/runtime/writes/write-resolution-binding.js";
import { descriptorRuntimeNodes } from "../../../src/workflow-kit/workflow.js";
import { manualClock } from "../../../src/rules/time/clock.js";
import { createReferenceCheckWriteWorld } from "../../support/helpers/backend/reference-check-write-world.js";
import { sessionFactoryHarness } from "../../support/helpers/phase1f-executor-harness.js";
import { separationsDescriptor } from "../../support/helpers/registered-workflows.js";
import { createSeparationsSessionDrivers, KRONOS_DONE_BY_HAND, referenceUcpathDriver } from "../../support/helpers/separations-session-drivers.js";
import {
  COMPOSITION_DOCUMENT, COMPOSITION_EFFECTIVE_DATE, COMPOSITION_EID, COMPOSITION_NOW, COMPOSITION_RECEIPT, COMPOSITION_UCPATH_NAME,
} from "../../support/helpers/separations-composition-fixtures.js";

const world = createReferenceCheckWriteWorld();
afterEach(world.cleanup);

async function filing(typed: boolean) {
  const clock = manualClock(new Date(COMPOSITION_NOW));
  const drivers = createSeparationsSessionDrivers(clock);
  let lost = false;
  const sessions = sessionFactoryHarness({
    kuali: drivers.kualiDriver,
    ucpath: () => referenceUcpathDriver(drivers, { loseTermination: () => {
      if (lost) return false;
      lost = true;
      return true;
    } }, []),
  });
  const f = await world.fixture(separationsDescriptor, sessions);
  const stepOmissions = [KRONOS_DONE_BY_HAND, ...(typed ? [
    { step: "identity-check", facts: { emplId: COMPOSITION_EID, emplRecord: "0", department: "000412 - Housing/Dining/Hospitality", payrollTitleCode: "004921", payrollTitle: "STDT 2" } },
    { step: "identity-review", facts: { emplId: COMPOSITION_EID, ucpathName: COMPOSITION_UCPATH_NAME } },
  ] : [])];
  const selectedStepKeys = separationsDescriptor.timeline.map(step => step.key).filter(key => !stepOmissions.some(entry => entry.step === key));
  clock.setWall(f.clock.now());
  const run = f.start({ documentNumber: COMPOSITION_DOCUMENT }, [], false, { selectedStepKeys, stepOmissions });
  const parked = await f.execute(run);
  assert.ok(parked.lifecycle.state === "parked-write", JSON.stringify(parked.lifecycle));
  const { ucpath, kuali } = drivers;
  const staged = ucpath.staged;
  assert.ok(staged?.positionNumber);
  const sweep = f.database.authority.runCheckpoints.listByItem(separationsDescriptor.id, parked.envelope.itemId)
    .find(record => record.nodeId === "clear-pending");
  assert.ok(sweep);
  assert.partialDeepStrictEqual(sweep.output.value, { disposition: "already-present", proofSource: "live-probe", proof: { value: { selectedTransactionIds: "none" } } });
  assert.equal(staged.typedJob !== undefined, typed);
  const submits = () => ucpath.events.filter(event => event === `commit:${UCPATH_SMART_HR_SAVE_AND_SUBMIT_BUTTON}`).length;
  assert.equal(submits(), 1);
  const intent = f.database.authority.writeIntents.get(parked.lifecycle.writeIntentId);
  const node = descriptorRuntimeNodes(separationsDescriptor).find(entry => entry.id === "file-termination");
  assert.ok(intent?.status === "parked" && node?.kind === "transaction");
  assert.deepEqual(rebuildCommitInput(f.database.authority, separationsDescriptor, node, { run: parked, intent }), staged);
  return { f, parked, staged, submits, ucpath, kuali, intent, node };
}

function showSaved({ staged, ucpath }: Awaited<ReturnType<typeof filing>>) {
  assert.ok(staged.positionNumber);
  ucpath.rows.push({ transactionId: COMPOSITION_RECEIPT, emplId: COMPOSITION_EID, action: "TER", approvalStatus: "Pending",
    startDate: COMPOSITION_EFFECTIVE_DATE, displayedName: COMPOSITION_UCPATH_NAME });
  ucpath.employmentRecords.push({ transactionId: COMPOSITION_RECEIPT, emplRecord: staged.emplRecord, positionNumber: staged.positionNumber,
    comments: staged.initiatorComments, initiatorComments: staged.initiatorComments });
}

it.each([true, false])("rejects incorrect employment assertion provenance for typed identity %s", async typed => {
  const { f, parked, node, intent } = await filing(typed);
  const { runCheckpoints } = f.database.authority;
  f.writeReads.runCheckpoints = { ...runCheckpoints, get(key) {
    const record = runCheckpoints.get(key);
    if (record?.nodeId !== "employment") return record;
    return { ...record, assertion: { step: typed ? "identity-review" : "identity-check", assertedAt: record.writtenAt } };
  } };
  assert.throws(() => rebuildCommitInput(f.writeReads, separationsDescriptor, node, { run: parked, intent }), /missing-evidence/u);
});

function withholdEvidence({ f }: Awaited<ReturnType<typeof filing>>, typed: boolean) {
  const { timelineEvents, runStateFacts } = f.database.authority;
  if (typed) {
    f.writeReads.timelineEvents = { ...timelineEvents, page: query => timelineEvents.page(query).filter(({ payload }) =>
      (payload.kind !== "checkpoint-recorded" && payload.kind !== "checkpoint-replayed") || payload.checkpoint.nodeId !== "filing-job") };
  } else {
    f.writeReads.runStateFacts = { ...runStateFacts, list: runId => runStateFacts.list(runId).filter(({ fact }) =>
      fact.kind !== "step-finished" || !fact.execution.includes("/filing-job#") || fact.outcome !== "skipped") };
  }
}

it.each([[true, true], [true, false], [false, true], [false, false]] as const)(
  "keeps missing original evidence parked for typed identity %s and Saved %s until Mark as failed", async (typed, saved) => {
    const result = await filing(typed);
    const { f, parked, submits, kuali, intent } = result;
    if (saved) showSaved(result);
    withholdEvidence(result, typed);
    assert.throws(() => rebuildCommitInput(f.writeReads, separationsDescriptor, result.node, { run: parked, intent }), /missing-evidence/u);
    const answer = saved ? f.answerSaved(parked, COMPOSITION_RECEIPT) : f.answerNotSaved(parked);
    assert.equal(answer.state, "applied");
    const waiting = await f.restart(parked);
    assert.ok(waiting.lifecycle.state === "parked-write", JSON.stringify(waiting.lifecycle));
    assert.equal(waiting.lifecycle.writeIntentId, intent.writeIntentId);
    assert.equal(submits(), 1);
    assert.equal(f.markFailed(waiting).state, "applied");
    const runtime = f.database.authority.runtimeConfig.get();
    assert.ok(runtime);
    const { generation, settingsRevision, settingsFingerprint, configFingerprint } = runtime;
    const workflow = separationsDescriptor.id;
    const claim = f.lifecycle.claimNext({ commandId: randomUUID(), workflow, workerId: testWorkerLifetime(f.database, workflow, 1).workerId,
      runtimeConfig: { generation, settingsRevision, settingsFingerprint, configFingerprint } });
    assert.deepEqual(claim, { state: "refused", refusal: { reason: "none-eligible", cancellationSettled: true } });
    const failed = f.current(waiting);
    assert.equal(f.database.authority.failures.listByRun(intent.runId).at(-1)?.code, "RUN_READ_BACK_FAILED");
    assert.equal(f.database.authority.writeAttempts.listByIntent(intent.writeIntentId).length, 1);
    assert.ok(failed.lifecycle.state === "terminal" && failed.lifecycle.outcome === "failed");
    assert.equal(submits(), 1);
    assert.ok(!kuali.persistedFinalization);
  });

it.each([[true, true], [true, false], [false, true], [false, false]] as const)(
  "recovers typed identity %s after restart with Saved and position changed %s", async (typed, changed) => {
    const result = await filing(typed);
    const { f, parked, submits, ucpath, kuali } = result;
    showSaved(result);
    if (changed) ucpath.effectivePosition = "40012346";
    assert.equal(f.answerSaved(parked, COMPOSITION_RECEIPT).state, "applied");
    const ended = await f.restart(parked);
    assert.equal(submits(), 1);
    assert.ok(ended.lifecycle.state === "terminal" && ended.lifecycle.outcome === "done", JSON.stringify(ended.lifecycle));
    assert.ok(kuali.persistedFinalization);
  });

it.each([[true, true], [true, false], [false, true], [false, false]] as const)(
  "rechecks typed identity %s after restart with Not saved and position changed %s", async (typed, changed) => {
    const { f, parked, submits, ucpath, kuali } = await filing(typed);
    if (changed) ucpath.effectivePosition = "40012346";
    assert.equal(f.answerNotSaved(parked).state, "applied");
    const ended = await f.restart(parked);
    assert.equal(submits(), changed ? 1 : 2);
    assert.equal(Boolean(kuali.persistedFinalization), !changed);
    if (!changed) assert.ok(ended.lifecycle.state === "terminal" && ended.lifecycle.outcome === "done", JSON.stringify(ended.lifecycle));
  });
