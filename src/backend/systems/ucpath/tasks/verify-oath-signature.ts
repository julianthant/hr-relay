import { OathRefusalError } from "../../../../models/workflows/oath-signature/refusal.js";
import { UcpathVerifyOathSignature } from "../../../../models/systems/ucpath/verify-oath-signature.js";
import { defineTask } from "../../../../workflow-kit/task.js";
import { ucpathDriver } from "../driver-declaration.js";
import { oathSignatureVerdict } from "../oath-verdict.js";

export const verifyOathSignatureTask = defineTask(ucpathDriver, UcpathVerifyOathSignature, {
  sessions: [{ system: "ucpath", access: "read", session: "reuse-worker" }],
  async run({ input, ctx }) {
    try {
      const verdict = oathSignatureVerdict(input, await ctx.driver.readOathProfile(input));
      ctx.recordData(Object.entries<unknown>(verdict).map(([field, value]) => ({ direction: "read" as const, field, value })));
      return verdict;
    } catch (error) {
      if (error instanceof OathRefusalError) return ctx.fail(error.code, error.message, { cause: error });
      throw error;
    }
  },
});
