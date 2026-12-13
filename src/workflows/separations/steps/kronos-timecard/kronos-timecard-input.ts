import { z } from "zod";
import { CANONICAL_FIELDS } from "../../../../models/fields/registry.js";
import { TimecardRangeBoundSchema } from "../../../../models/systems/new-kronos/read-separation-timecard.js";
import { defineCanonicalInput } from "../../../../models/workflow/canonical-input.js";
import { EidSchema } from "../../../../rules/identity/ids.js";

const EmployeeNameSchema = CANONICAL_FIELDS.fullName.schema;
const SEARCH_TIMEOUT_DEFAULT_MS = 15_000;

export const SeparationsKronosTimecardInput = z.strictObject({
  emplId: EidSchema,
  expectedName: EmployeeNameSchema,
  rangeStart: TimecardRangeBoundSchema,
  rangeEnd: TimecardRangeBoundSchema,
  searchTimeoutMs: z
    .number()
    .int()
    .positive()
    .max(120_000)
    .default(SEARCH_TIMEOUT_DEFAULT_MS),
});

export const SeparationsKronosTimecardCanonicalInput = defineCanonicalInput(
  SeparationsKronosTimecardInput,
  z.strictObject({
    emplId: EidSchema,
    expectedName: EmployeeNameSchema,
    rangeStart: TimecardRangeBoundSchema,
    rangeEnd: TimecardRangeBoundSchema,
    searchTimeoutMs: z.number().int().positive().max(120_000),
  }),
  [
    {
      emplId: "10776990",
      expectedName: "Exampleperson, Timecard",
      rangeStart: "06/01/2026",
      rangeEnd: "08/12/2026",
    },
    {
      emplId: "10101010",
      expectedName: "Morrow, Bea",
      rangeStart: "1/1/2026",
      rangeEnd: "3/31/2026",
      searchTimeoutMs: 30_000,
    },
  ],
);
