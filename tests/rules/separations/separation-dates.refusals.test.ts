import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { DateOnlySchema } from "../../../src/rules/identity/ids.js";
import {
  planSeparationDates,
  reconcileSeparationDates,
} from "../../../src/rules/separations/separation-dates.js";

const form = {
  documentNumber: "test-separation",
  employeeName: { state: "present", value: "Example, Employee" },
  lastDayWorked: { state: "present", raw: "06/12/2026", value: DateOnlySchema.parse("2026-06-12") },
  separationDate: { state: "present", raw: "06/12/2026", value: DateOnlySchema.parse("2026-06-12") },
  observedAt: "2026-06-15T05:00:00.000Z",
} satisfies Parameters<typeof planSeparationDates>[0];

function reconcile(overrides: Partial<Parameters<typeof reconcileSeparationDates>[0]>) {
  const planned = planSeparationDates(form);
  if (planned.state !== "planned") assert.fail(planned.reason);

  return reconcileSeparationDates({
    plan: planned.plan,
    timekeeperInitials: "EX",
    lastPunchDate: "06/12/2026",
    sickDates: [],
    holidayDates: [],
    unclassifiedPayCodes: [],
    observedWindow: planned.plan.timecardWindow,
    ...overrides,
  });
}

describe("separation plan refusals", () => {
  it("refuses a form date that is still tomorrow in Pacific time", () => {
    const result = planSeparationDates({
      ...form,
      separationDate: { state: "present", raw: "06/15/2026", value: DateOnlySchema.parse("2026-06-15") },
    });

    assert.equal(result.state, "refused");
    assert.equal(result.code, "separation-date-in-future");
  });
});

describe("separation date reconciliation refusals", () => {
  it("refuses a timecard with holiday leave and no physical punch", () => {
    const result = reconcile({ lastPunchDate: null, holidayDates: ["06/13/2026"] });

    assert.equal(result.state, "refused");
    assert.equal(result.code, "no-punch-in-window");
  });

  it("refuses sick leave one day past the end of the observed window", () => {
    const result = reconcile({ sickDates: ["07/13/2026"] });

    assert.equal(result.state, "refused");
    assert.equal(result.code, "leave-date-outside-window");
  });

  it("refuses a future punch inside the observed window", () => {
    const result = reconcile({ lastPunchDate: "06/15/2026" });

    assert.equal(result.state, "refused");
    assert.equal(result.code, "separation-date-in-future");
  });
});
