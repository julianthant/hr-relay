import { describe, expect, it } from "vitest";
import { z } from "zod";
import { separationsDescriptor, separationsKronosTimecardDescriptor } from "../../support/helpers/registered-workflows.js";

describe("Separations Kronos timecard step", () => {
  it("exposes the timecard nodes in timeline order", () => {
    const step = separationsDescriptor.timeline.find(({ key }) => key === "kronos-timecard");

    expect(step?.nodes.map(({ id }) => id)).toEqual(["timecard-search", "timecard", "dates"]);
  });

  it("exposes two manual date fields that replace reconciled date outputs", () => {
    const manual = separationsDescriptor.stepOmissions.find(({ step }) => step === "kronos-timecard");

    expect(manual?.form).toEqual({
      fields: [
        {
          key: "lastDayWorked",
          label: "Last day worked",
          kind: "us-date",
          replaces: { nodeId: "dates", path: "lastDayWorked" },
          help: "The employee's last physical day of work, MM/DD/YYYY. Kronos is not read; this stands in for the card's last punch.",
        },
        {
          key: "separationDate",
          label: "Separation date",
          kind: "us-date",
          replaces: { nodeId: "dates", path: "separationDate" },
          help: "The last day on pay status, MM/DD/YYYY — the same day as the last day worked unless paid leave follows it. The termination is effective the next day.",
        },
      ],
    });
  });

  it("exposes a strict timecard proof input with an optional search timeout", () => {
    const { input } = separationsKronosTimecardDescriptor;
    const { type, properties, required, additionalProperties } = z.toJSONSchema(input, { io: "input" });
    const rangeBound = { type: "string", pattern: /^\d{1,2}\/\d{1,2}\/\d{4}$/u.source };

    expect({ type, properties, required, additionalProperties }).toEqual({
      type: "object",
      properties: {
        emplId: { type: "string", pattern: /^10\d{6}$/.source },
        expectedName: { type: "string", minLength: 1 },
        rangeStart: rangeBound,
        rangeEnd: rangeBound,
        searchTimeoutMs: { type: "integer", exclusiveMinimum: 0, maximum: 120_000, default: 15_000 },
      },
      required: ["emplId", "expectedName", "rangeStart", "rangeEnd"],
      additionalProperties: false,
    });

    const valid = {
      emplId: "10101010",
      expectedName: "Exampleperson, Timecard",
      rangeStart: "6/1/2026",
      rangeEnd: "08/12/2026",
    };
    expect(input.parse(valid)).toEqual({ ...valid, searchTimeoutMs: 15_000 });
    expect(input.safeParse({ ...valid, searchTimeoutMs: 120_001 }).error?.issues).toMatchObject([
      { code: "too_big", path: ["searchTimeoutMs"] },
    ]);
  });
});
