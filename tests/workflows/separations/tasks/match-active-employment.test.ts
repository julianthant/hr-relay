import { createSeparationTaskFixtures, TaskRefusal } from "../../../support/helpers/separation-task-fixtures.js";
import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { matchActiveEmploymentTask } from "../../../../src/workflows/separations/tasks/match-active-employment.js";

import { filingJob } from "../../../../src/rules/separations/index.js";
import { IDENTITY_CHECK_OMISSION } from "../../../../src/workflows/separations/steps/identity-check/step.js";
import { MatchActiveEmploymentOutputSchema } from "../../../../src/models/workflows/separations/match-active-employment.js";

const { EID, NOW, DOCUMENT, taskContext, cell, jobRow, jobSummary } = createSeparationTaskFixtures();
const BLANK_REQUEST = {
  studentTitleCode: { state: "present", value: "- - -" },
  additionalComments: { state: "absent", reason: "the field rendered empty" },
} as const;


describe("separations workflow task wrappers", () => {
  it("records selected employment facts and keeps the named refusal", async () => {
    assert.deepEqual(matchActiveEmploymentTask.impl.sessions, []);
    const success = taskContext();
    const output = await matchActiveEmploymentTask.impl.run({
      input: { documentNumber: DOCUMENT, jobSummary: jobSummary(), request: BLANK_REQUEST },
      ctx: success.ctx,
    });
    const expected = {
      rowIndex: 0,
      emplRecord: "0",
      positionNumber: "40012345",
      hrStatus: "Active",
      businessUnit: "SDCMP",
      deptId: cell("000412"),
      department: cell("HOUSING/DINING/HOSPITALITY"),
      payrollTitleCode: "004921",
      payrollTitle: "STDT 2",
      effectiveDate: cell("07/01/2025"),
      rowCount: 1,
    };
    assert.deepEqual(output, expected);
    const entries = Object.entries(expected);
    assert.deepEqual(success.records.map(({ direction, field }) => ({ direction, field })), entries.map(([field]) => ({
      direction: "read",
      field,
    })));
    assert.deepEqual(Object.fromEntries(success.records.map(({ field, value }) => [field, value])), expected);

    for (const [code, rows] of [
      ["no-active-employment", [jobRow({ hrStatus: cell("Terminated") })]],
      ["concurrent-active-employments", [jobRow(), jobRow({ rowIndex: 1, emplRecord: "1" })]],
    ] as const) {
      const refusal = taskContext();
      await assert.rejects(() => matchActiveEmploymentTask.impl.run({
        input: { documentNumber: DOCUMENT, jobSummary: jobSummary(rows), request: BLANK_REQUEST },
        ctx: refusal.ctx,
      }), (error: unknown) => error instanceof TaskRefusal && error.code === code);
      assert.deepEqual(refusal.records, []);
    }
  });
});

it("carries a manually selected inactive record without calling it active", () => {
  const facts = { emplId: EID, emplRecord: "0", department: "000412 - Housing/Dining/Hospitality", payrollTitleCode: "004921", payrollTitle: "STDT 2" };
  const summary = jobSummary([jobRow({ hrStatus: cell("Terminated") })]);
  const produce = IDENTITY_CHECK_OMISSION.produces["employment"];
  assert.ok(produce);
  const output = produce({ facts, scope: { input: {}, outputs: {} }, assertedAt: NOW });
  const employment = MatchActiveEmploymentOutputSchema.parse(output);
  assert.equal(employment.hrStatus, "Not shown");
  assert.equal(employment.positionNumber, undefined);
  const selected = filingJob(summary, EID, employment);
  assert.equal(selected?.typedJob.hrStatus, "Terminated");
  assert.equal(selected?.positionNumber, "40012345");
  assert.equal(filingJob(jobSummary([jobRow(), jobRow({ rowIndex: 1 })]), EID, employment), undefined);
  const blank = { state: "absent", reason: "blank" } as const;
  const withoutStatus = filingJob(jobSummary([jobRow({ hrStatus: blank })]), EID, employment);
  assert.equal(withoutStatus?.typedJob.hrStatus, "Not shown");
  assert.equal(withoutStatus?.positionNumber, "40012345");
  for (const key of ["positionNumber", "deptId", "jobCode"]) {
    assert.equal(filingJob(jobSummary([jobRow({ [key]: blank })]), EID, employment), undefined, key);
  }
});
