import { OathRefusalError } from "../../../models/workflows/oath-signature/refusal.js";
import { ReadOathSignaturePlan } from "../../../models/workflows/oath-signature/read-signature-plan.js";
import { oathTargetFromWitness } from "../../../rules/ucpath/oath-signature.js";
import { defineTask } from "../../../workflow-kit/task.js";

export const readSignaturePlanTask = defineTask(ReadOathSignaturePlan, {
  sessions: [], async run({ input, ctx }) {
    try {
      const output = input.witness.state === "signed"
        ? { state: "ready" as const, target: oathTargetFromWitness(input.signer, input.witness) }
        : { state: "skipped" as const, emplId: input.signer.emplId,
          reason: input.witness.state === "no-record" ? "no-crm-record" as const : "oath-not-signed" as const };
      ctx.recordData(Object.entries<unknown>(output).map(([field, value]) => ({ direction: "read" as const, field, value })));
      return output;
    } catch (error) {
      if (error instanceof OathRefusalError) return ctx.fail(error.code, error.message, { cause: error });
      throw error;
    }
  },
});
