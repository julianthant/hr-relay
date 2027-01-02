import { readJobSummaryTask } from "../../../../../src/backend/systems/ucpath/tasks/read-job-summary.js";
import { stagePendingTerminationSweepTask } from "../../../../../src/backend/systems/ucpath/tasks/stage-pending-termination-sweep.js";
import { ucpathDriver } from "../../../../../src/backend/systems/ucpath/driver-declaration.js";
import { mintMutationCapability } from "../../../../../src/workflow-kit/mutation-capability.js";
import { FingerprintSchema, PositiveIntSchema } from "../../../../../src/rules/identity/ids.js";
import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { stageTerminationTask } from "../../../../../src/backend/systems/ucpath/tasks/stage-termination.js";
import { createDeterministicUcpathSmartHrDriver, createDeterministicUcpathSmartHrWorldDriver, createUcpathSmartHrFakeWorld } from "../../../../../src/backend/systems/ucpath/driver/smart-hr-fake.js";
import { UcpathStageTermination } from "../../../../../src/models/systems/ucpath/stage-termination.js";
import {
  UCPATH_SMART_HR_DISPLAYED_PERSON_NAME, UcpathCommitRefusedError, UcpathEmplIdNotRecognizedError, UCPATH_SMART_HR_SAVE_AND_SUBMIT_BUTTON,
  UCPATH_SMART_HR_DELETE_SELECTED_BUTTON, UCPATH_SMART_HR_CONTINUE_BUTTON,
  UcpathEmploymentRecordMismatchError, UcpathTerminationStagingSchema, UcpathTerminationTargetSchema, UcpathTransactionScanSchema } from "../../../../../src/models/ui/ucpath-smart-hr-termination.js";
import { createDeterministicUcpathDriverRow } from "../../../../support/helpers/ucpath-pending-row-fixtures.js";
import { compositionPendingSet } from "../../../../support/helpers/separations-composition-data.js";
import { UiActionProofSchema } from "../../../../../src/models/ui/driver.js";
import { TaskError } from "../../../../../src/workflow-kit/errors.js";

const staging = UcpathTerminationStagingSchema.parse({ ...UcpathStageTermination.example, observedEmplRecord: "4" });
const input = UcpathTerminationTargetSchema.parse({ emplId: staging.emplId, expectedName: staging.observedName,
  emplRecord: "4", effectiveDate: staging.effectiveDate, template: staging.template,
  reasonCode: staging.resolvedReasonOption, lastDateWorked: staging.lastDateWorked, initiatorComments: "Synthetic approval" });

function run(observedRecord: string, failure?: Error) {
  const recorded: unknown[] = [];
  const driver = createDeterministicUcpathSmartHrDriver({ staging,
    scan: UcpathTransactionScanSchema.parse({ state: "read", emplId: staging.emplId, rows: [],
      scannedRowCount: 0, observedAt: staging.observedAt }),
  });
  const result = stageTerminationTask.impl.run({ input, ctx: {
    driver: { ...driver, stageTermination: async () => {
      if (failure !== undefined) throw failure;
      return { ...staging, observedEmplRecord: observedRecord };
    } },
    signal: new AbortController().signal,
    captureScreenshot: async () => { throw new Error("This task fixture has no screenshot surface"); },
    log: { debug: () => undefined, info: () => undefined, warn: () => undefined },
    fail: (code: string, message: string): never => { throw new TaskError(UcpathStageTermination.id, code, message); },
    recordData: (points) => { recorded.push(points); },
  } });
  return { result, recorded };
}

describe("termination task employment record boundary", () => {
  for (const record of ["0", "", "   "]) {
    it(`refuses a driver's observed record ${JSON.stringify(record)} before recording staging`, async () => {
      const h = run(record);
      await assert.rejects(h.result, (error: unknown) => error instanceof TaskError && error.code === "employment-record-mismatch");
      assert.deepEqual(h.recorded, []);
    });
  }
  it("maps the real driver's typed employment-record refusal to employment-record-mismatch", async () => {
    const refusal = new UcpathEmploymentRecordMismatchError("4", "0");
    const h = run("4", refusal);
    await assert.rejects(h.result, (error: unknown) => error instanceof TaskError
      && error.code === "employment-record-mismatch" && error.message.includes(refusal.message));
    assert.deepEqual(h.recorded, []);
  });
  it("accepts the approved employment record", async () => {
    const h = run("4");
    const prepared = await h.result;
    assert.equal(prepared.observedEmplRecord, "4");
    assert.deepEqual(prepared, staging);
    for (const field of ["transactionDate", "observedName", "lastDateWorked", "stagedPageState"]) {
      assert.throws(() => UcpathTerminationStagingSchema.parse({ ...prepared, [field]: undefined }));
    }
    assert.equal(h.recorded.length, 1);
    assert.deepEqual(h.recorded, [[
      { direction: "read", field: "observedName", value: staging.observedName },
      { direction: "read", field: "observedEmplRecord", value: "4" },
      { direction: "read", field: "observedReasonOptions", value: staging.observedReasonOptions },
      { direction: "read", field: "transactionIdDisplay", value: "NEW" },
      { direction: "write", field: "template", value: input.template },
      { direction: "write", field: "transactionDate", value: staging.transactionDate },
      { direction: "write", field: "effectiveDate", value: input.effectiveDate },
      { direction: "write", field: "resolvedReasonOption", value: input.reasonCode },
      { direction: "write", field: "lastDateWorked", value: input.lastDateWorked },
      { direction: "write", field: "lastDateWorkedOverridden", value: true },
      { direction: "read", field: "emplId", value: input.emplId },
      { direction: "read", field: "stagedPageState", value: staging.stagedPageState },
      { direction: "read", field: "observedAt", value: staging.observedAt },
    ]]);
  });
});

function commitFixture(commitPerformed = true) {
  const scan = UcpathTransactionScanSchema.parse({ state: "read", emplId: staging.emplId, rows: [],
    scannedRowCount: 0, observedAt: staging.observedAt });
  return createDeterministicUcpathSmartHrDriver({ staging, scan, commitPerformed });
}

function capability(remaining = 500) {
  return mintMutationCapability(PositiveIntSchema.parse(1), FingerprintSchema.parse("a".repeat(64)), () => remaining);
}

it("allows only submission through the commit capability", async () => {
  const driver = commitFixture();
  const runtime: { click(id: string): Promise<unknown> } = driver;
  for (const id of [UCPATH_SMART_HR_SAVE_AND_SUBMIT_BUTTON, UCPATH_SMART_HR_DELETE_SELECTED_BUTTON]) {
    await assert.rejects(() => runtime.click(id), /no registered non-commit click/u);
  }
  const submit = UCPATH_SMART_HR_SAVE_AND_SUBMIT_BUTTON;
  assert.deepEqual(await driver.commit(submit, capability()), { elementId: submit, effect: "external-commit", performed: true });
  await assert.rejects(driver.commit(UCPATH_SMART_HR_CONTINUE_BUTTON, capability()), /no commit element/u);
});

it("refuses pending selection and deletion in both Smart HR fixtures", async () => {
  const { emplId, observedName: displayedName } = staging;
  const pending = createDeterministicUcpathDriverRow(emplId).transactionRow({ displayedName });
  const world = createUcpathSmartHrFakeWorld({ emplId, displayedName, rows: [pending] });
  const target = { emplId, expectedName: displayedName, observedSet: { ...compositionPendingSet(world.rows), emplId } };
  const refusal = { message: "Review the pending terminations in UCPath, then start again." };
  for (const driver of [commitFixture(), createDeterministicUcpathSmartHrWorldDriver(world, () => new Date(staging.observedAt))]) {
    await assert.rejects(driver.stagePendingTerminationSweep(target), refusal);
    await assert.rejects(driver.commit(UCPATH_SMART_HR_DELETE_SELECTED_BUTTON, capability()), refusal);
  }
  assert.deepEqual(world.rows, [pending]);
  assert.deepEqual(world.events, []);
  assert.equal(world.lastCapability, undefined);
});

it("shares a single driver declaration across UCPath families", () => {
  assert.equal(stageTerminationTask.driver, ucpathDriver);
  assert.equal(stagePendingTerminationSweepTask.driver, ucpathDriver);
  assert.equal(readJobSummaryTask.driver, ucpathDriver);
});

it("rejects cloned and expired commit capabilities", async () => {
  const driver = commitFixture();
  const minted = capability();
  await assert.rejects(driver.commit(UCPATH_SMART_HR_SAVE_AND_SUBMIT_BUTTON, { ...minted }), /not minted/u);
  await assert.rejects(driver.commit(UCPATH_SMART_HR_DELETE_SELECTED_BUTTON, capability(0)), /deadline expired/u);
});

it("maps rejected employee ids before staging", async () => {
  const failure = new UcpathEmplIdNotRecognizedError({ emplId: input.emplId, detail: "unresolved" });
  const h = run("4", failure);
  await assert.rejects(h.result, (error: unknown) => error instanceof TaskError && error.code === "emplid-not-recognized");
  assert.deepEqual(h.recorded, []);
});

it("throws a typed post-click refusal instead of an action proof", async () => {
  const driver = commitFixture(false);
  const id = UCPATH_SMART_HR_SAVE_AND_SUBMIT_BUTTON;
  assert.equal(UiActionProofSchema.safeParse({ elementId: id, effect: "external-commit", performed: false }).success, false);
  await assert.rejects(driver.commit(id, capability()), (error: unknown) =>
    error instanceof UcpathCommitRefusedError && error.elementId === id && error.refusal.includes("after the click"));
});


it("reads the displayed Page B name independently of the input", async () => {
  const scan = UcpathTransactionScanSchema.parse({ state: "read", emplId: staging.emplId, rows: [],
    scannedRowCount: 0, observedAt: staging.observedAt });
  const driver = createDeterministicUcpathSmartHrDriver({ staging, scan, displayedName: "Other Person" });
  assert.notEqual(input.expectedName, "Other Person");
  assert.equal(await driver.read(UCPATH_SMART_HR_DISPLAYED_PERSON_NAME), "Other Person");
});
