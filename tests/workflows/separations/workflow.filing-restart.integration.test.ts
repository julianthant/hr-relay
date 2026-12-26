import assert from "node:assert/strict";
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
  assert.equal(staged.typedJob !== undefined, typed);
  const submits = () => ucpath.events.filter(event => event === `commit:${UCPATH_SMART_HR_SAVE_AND_SUBMIT_BUTTON}`).length;
  assert.equal(submits(), 1);
  const intent = f.database.authority.writeIntents.get(parked.lifecycle.writeIntentId);
  const node = descriptorRuntimeNodes(separationsDescriptor).find(entry => entry.id === "file-termination");
  assert.ok(intent?.status === "parked" && node?.kind === "transaction");
  assert.deepEqual(rebuildCommitInput(f.database.authority, separationsDescriptor, node, { run: parked, intent }), staged);
  return { f, parked, staged, submits, ucpath, kuali, intent, node };
}

it.each([true, false])("refuses a parked check without the original job evidence for typed identity %s", async typed => {
  const { f, parked, node, intent, submits } = await filing(typed);
  const authority = f.database.authority;
  const incomplete = {
    runs: authority.runs, gateResults: authority.gateResults, runCheckpoints: authority.runCheckpoints,
    runStateFacts: { list: () => [] },
    timelineEvents: { page: (query: Parameters<typeof authority.timelineEvents.page>[0]) => authority.timelineEvents.page(query)
      .filter(({ payload }) => (payload.kind !== "checkpoint-recorded" && payload.kind !== "checkpoint-replayed") || payload.checkpoint.nodeId !== "filing-job") },
  };
  assert.throws(() => rebuildCommitInput(incomplete, separationsDescriptor, node, { run: parked, intent }), /missing-evidence/u);
  assert.equal(f.current(parked).lifecycle.state, "parked-write");
  assert.equal(submits(), 1);
});

it.each([[true, true], [true, false], [false, true], [false, false]] as const)(
  "recovers typed identity %s after restart with Saved and position changed %s", async (typed, changed) => {
    const { f, parked, staged, submits, ucpath, kuali } = await filing(typed);
    assert.ok(staged.positionNumber);
    ucpath.rows.push({ transactionId: COMPOSITION_RECEIPT, emplId: COMPOSITION_EID, action: "TER", approvalStatus: "Pending",
      startDate: COMPOSITION_EFFECTIVE_DATE, displayedName: COMPOSITION_UCPATH_NAME });
    ucpath.employmentRecords.push({ transactionId: COMPOSITION_RECEIPT, emplRecord: staged.emplRecord, positionNumber: staged.positionNumber,
      comments: staged.initiatorComments, initiatorComments: staged.initiatorComments });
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
