import { z } from "zod";
import type { StepManualDeclaration } from "../../../../models/workflow/step-omission.js";
import { ReadSeparationPlanOutputSchema } from "../../../../models/workflows/separations/read-separation-plan.js";
import { assertSeparationDates } from "../../../../rules/separations/separation-dates.js";
import type { JsonObject, JsonValue } from "../../../../rules/validation/canonical-json.js";
import { DATES_NODE, TIMECARD_NODE, TIMECARD_SEARCH_NODE } from "./kronos-timecard-nodes.js";

function isJsonObject(value: JsonValue): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const KronosTimecardFactsSchema = z.strictObject({
  lastDayWorked: z.string().min(1),
  separationDate: z.string().min(1),
});

export const KRONOS_TIMECARD_OMISSION: StepManualDeclaration = {
  form: {
    fields: [
      {
        key: "lastDayWorked", label: "Last day worked", kind: "us-date", replaces: { nodeId: DATES_NODE, path: "lastDayWorked" },
        help: "The employee's last physical day of work, MM/DD/YYYY. Kronos is not read; this stands in for the card's last punch.",
      },
      {
        key: "separationDate", label: "Separation date", kind: "us-date", replaces: { nodeId: DATES_NODE, path: "separationDate" },
        help: "The last day on pay status, MM/DD/YYYY — the same day as the last day worked unless paid leave follows it. The termination is effective the next day.",
      },
    ],
  },
  produces: {
    [DATES_NODE]: ({ facts, scope }) => {
      const typed = KronosTimecardFactsSchema.parse(facts);
      const plan = ReadSeparationPlanOutputSchema.parse(scope.outputs["plan"]);
      if (!isJsonObject(scope.input)) {
        throw new Error("kronos-timecard omission requires the run's canonical input object to read the timekeeper initials");
      }
      const timekeeperInitials = scope.input.timekeeperInitials;
      if (typeof timekeeperInitials !== "string" || timekeeperInitials.length === 0) {
        throw new Error("kronos-timecard omission requires input.timekeeperInitials to be a non-empty string");
      }
      return assertSeparationDates({
        plan,
        timekeeperInitials,
        lastDayWorked: typed.lastDayWorked,
        separationDate: typed.separationDate,
      });
    },
  },
  skips: [TIMECARD_SEARCH_NODE, TIMECARD_NODE],
};
