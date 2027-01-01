import { ReadOathEmployment } from "../../../models/workflows/oath-signature/read-employment.js";
import { OathRefusalError } from "../../../models/workflows/oath-signature/refusal.js";
import { matchesExactPersonName } from "../../../rules/matching/name-match.js";
import { defineTask } from "../../../workflow-kit/task.js";

export const readEmploymentTask = defineTask(ReadOathEmployment, {
  sessions: [], async run({ input, ctx }) {
    try {
      const selection = input.employment.selection;
      if (selection.status !== "resolved" || selection.selected.emplId !== input.target.emplId
        || !matchesExactPersonName(selection.selected.name, input.target.expectedName)) throw new OathRefusalError("OATH_IDENTITY_MISMATCH");
      if (selection.selected.employeeStatus === "unknown") throw new OathRefusalError("OATH_EMPLOYMENT_UNPROVED");
      ctx.recordData(Object.entries<unknown>(input.target).map(([field, value]) => ({ direction: "read" as const, field, value })));
      return input.target;
    } catch (error) {
      if (error instanceof OathRefusalError) return ctx.fail(error.code, error.message, { cause: error });
      throw error;
    }
  },
});
