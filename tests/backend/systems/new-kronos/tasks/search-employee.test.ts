import assert from "node:assert/strict";
import { it } from "vitest";
import { refusePayRuleOperations } from "../../../../support/fixtures/new-kronos.js";
import { searchEmployeeTask } from "../../../../../src/backend/systems/new-kronos/tasks/search-employee.js";
import { NewKronosSearchEmployee } from "../../../../../src/models/systems/new-kronos/search-employee.js";
import { NewKronosSearchReadSchema } from "../../../../../src/models/ui/new-kronos-timecard.js";
import { EidSchema } from "../../../../../src/rules/identity/ids.js";
import type { DataPoint } from "../../../../../src/rules/workflow/task-provenance.js";

it("records the six search observations in order only after matching the requested employee", async () => {
  const example = NewKronosSearchEmployee.example;
  const input = { emplId: EidSchema.parse(example.query), searchTimeoutMs: 12_000 };
  const points: DataPoint[] = [];
  const result = await searchEmployeeTask.impl.run({
    input,
    ctx: {
      signal: new AbortController().signal,
      log: { debug: () => undefined, info: () => undefined, warn: () => undefined },
      fail: (code): never => { throw new Error(code); },
      captureScreenshot: async () => { throw new Error("Unexpected screenshot"); },
      driver: {
        system: "new-kronos",
        ...refusePayRuleOperations,
        async searchEmployee(request) {
          assert.deepEqual(request, { employeeId: input.emplId, searchTimeoutMs: input.searchTimeoutMs });
          assert.deepEqual(points, []);
          return NewKronosSearchReadSchema.parse({ ...example, state: "resolved", observedAt: "2026-08-14T19:00:00.000Z" });
        },
        readCompensationWorkHistory: async () => { throw new Error("Unexpected compensation visit"); },
        readSeparationTimecard: async () => { throw new Error("Unexpected timecard visit"); },
      },
      recordData(batch) {
        if ("field" in batch) points.push(batch);
        else points.push(...batch);
      },
    },
  });
  assert.deepEqual(result, example);
  assert.deepEqual(points, Object.entries(example).map(([field, value]) => ({ direction: "read", field, value })));
});
