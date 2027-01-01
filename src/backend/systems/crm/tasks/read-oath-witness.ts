import { CrmReadOathWitness, CrmOathWitnessSchema } from "../../../../models/systems/crm/read-oath-witness.js";
import { CrmSubjectBindingSchema } from "../../../../models/ui/crm-onboarding.js";
import { OathRefusalError } from "../../../../models/workflows/oath-signature/refusal.js";
import { defineTask } from "../../../../workflow-kit/task.js";
import { crmDriver } from "../driver-declaration.js";

export const readOathWitnessTask = defineTask(crmDriver, CrmReadOathWitness, {
  sessions: [{ system: "crm", access: "read", session: "reuse-worker" }],
  async run({ input, ctx }) {
    try {
      const read = await ctx.driver.readOathWitness(input);
      const binding = CrmSubjectBindingSchema.parse(read.binding);
      const output = CrmOathWitnessSchema.parse(read.output);
      const observed = binding.state === "displayed-record" ? binding.observedEid : binding.queriedEid;
      if (binding.expectedEid !== input.emplId || observed !== input.emplId || output.emplId !== input.emplId
        || (output.state === "no-record") !== (binding.state === "absent-query")) throw new OathRefusalError("OATH_IDENTITY_MISMATCH");
      ctx.recordData(Object.entries<unknown>(output).map(([field, value]) => ({ direction: "read" as const, field, value })));
      return output;
    } catch (error) {
      if (error instanceof OathRefusalError) return ctx.fail(error.code, error.message, { cause: error });
      throw error;
    }
  },
});
