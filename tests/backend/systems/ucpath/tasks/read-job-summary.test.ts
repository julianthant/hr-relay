import assert from "node:assert/strict";
import { it } from "vitest";
import { createDeterministicUcpathPersonOrgDriver } from "../../../../../src/backend/systems/ucpath/driver/fake.js";
import { readJobSummaryTask } from "../../../../../src/backend/systems/ucpath/tasks/read-job-summary.js";
import { UcpathReadJobSummary } from "../../../../../src/models/systems/ucpath/read-job-summary.js";
import { UcpathJobSummarySchema } from "../../../../../src/models/ui/ucpath-job-summary.js";
import { EidSchema } from "../../../../../src/rules/identity/ids.js";
import { TaskError } from "../../../../../src/workflow-kit/errors.js";

const emplId = EidSchema.parse("10000001");
const observedEid = EidSchema.parse("10000002");

it.each([
  { read: { state: "employee-not-found", emplId, observedMarker: "No matching values" }, code: "employee-not-found", digits: ["0001"] },
  { read: { state: "subject-mismatch", expectedEid: emplId, observedEid }, code: "subject-mismatch", digits: ["0002", "0001"] },
  { read: { state: "read", summary: UcpathJobSummarySchema.parse({ ...UcpathReadJobSummary.example, emplId: observedEid }) },
    code: "unexpected-page-state", digits: ["0002", "0001"] },
] as const)("shows only the last four digits of each employee ID in Job Summary $code refusals", async ({ read, code, digits }) => {
  const result = readJobSummaryTask.impl.run({ input: { emplId }, ctx: {
    driver: { ...createDeterministicUcpathPersonOrgDriver(), readJobSummary: async () => read },
    signal: new AbortController().signal,
    captureScreenshot: async () => assert.fail("Unexpected screenshot"),
    log: { debug: () => undefined, info: () => undefined, warn: () => undefined },
    recordData: () => assert.fail("Unexpected job data"),
    fail: (reason, message) => { throw new TaskError(UcpathReadJobSummary.id, reason, message); },
  } });
  await assert.rejects(result, (error: unknown) => {
    assert.ok(error instanceof TaskError);
    assert.equal(error.code, code);
    assert.deepEqual(error.message.match(/\d+/gu), digits);
    return true;
  });
});
