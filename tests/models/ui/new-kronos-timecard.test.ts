import assert from "node:assert/strict";
import { it } from "vitest";
import { refusePayRuleOperations } from "../../support/fixtures/new-kronos.js";
import {
  NewKronosSearchReadSchema, NEW_KRONOS_NO_RESULTS_SENTINEL, NewKronosTimecardReadSchema,
} from "../../../src/models/ui/new-kronos-timecard.js";
import { readSeparationTimecardTask } from "../../../src/backend/systems/new-kronos/tasks/read-separation-timecard.js";

const observedAt = "2026-08-01T18:00:00.000Z";
const panel = { query: "10800001", observedAt, panelContext: "portal-frame" };
const matched = { employeeId: panel.query, displayName: "Matched" };
const candidates = [{ employeeId: "10800002", displayName: "Neighbor" }, matched];
const resolved = { ...panel, state: "resolved", totalCount: 2, candidates, matched, selectedCount: 1 };

it("distinguishes four search outcomes", () => {
  const cases = [resolved, { ...panel, state: "no-match", candidates: candidates.slice(0, 1), totalCount: 1 },
    { ...panel, state: "no-results", sentinel: NEW_KRONOS_NO_RESULTS_SENTINEL },
    { query: panel.query, observedAt, state: "no-signal", reason: "panel unavailable", waitedMs: 500 }];
  assert.deepEqual(cases.map(value => NewKronosSearchReadSchema.parse(value).state), ["resolved", "no-match", "no-results", "no-signal"]);
});

it("retains all candidates in render order", () => {
  const read = NewKronosSearchReadSchema.parse(resolved);
  assert.ok(read.state === "resolved");
  assert.deepEqual(read.candidates.map(row => row.employeeId), ["10800002", "10800001"]);
});

it("requires a positive selection count", () => {
  for (const selectedCount of [undefined, 0, -1, 1.5]) {
    assert.throws(() => NewKronosSearchReadSchema.parse({ ...resolved, selectedCount }));
  }
  assert.deepEqual(NewKronosSearchReadSchema.parse(resolved), resolved);
});

it("requires the reason for an inconclusive search", () => {
  const failed = { query: panel.query, observedAt, state: "no-signal", waitedMs: 10 };
  assert.throws(() => NewKronosSearchReadSchema.parse(failed));
  assert.throws(() => NewKronosSearchReadSchema.parse({ ...failed, state: "no-results", reason: "timeout" }));
});

it.each(["observedStart", "observedEnd"])("rejects a mismatched %s before recording punches", async key => {
  const { contract, impl } = readSeparationTimecardTask;
  const { subject, range, grid } = contract.example;
  const read = NewKronosTimecardReadSchema.parse({ subject, range: { ...range, [key]: "06/03/2026" }, grid, observedAt });
  const result = impl.run({
    input: contract.input.parse({ emplId: subject.expectedEid, rangeStart: range.requestedStart, rangeEnd: range.requestedEnd }),
    ctx: {
      driver: { system: "new-kronos", ...refusePayRuleOperations, searchEmployee: async () => assert.fail("unexpected search"), readSeparationTimecard: async () => read,
        readCompensationWorkHistory: async () => assert.fail("unexpected compensation visit") },
      signal: new AbortController().signal,
      log: { info() {}, warn() {}, debug() {} },
      fail: (code): never => { throw new Error(code); },
      recordData: () => assert.fail("unverified range"),
      captureScreenshot: async () => undefined,
    },
  });
  await assert.rejects(result, /timecard-range-not-applied/u);
});
