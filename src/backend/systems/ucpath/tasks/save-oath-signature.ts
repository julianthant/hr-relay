import { OathRefusalError } from "../../../../models/workflows/oath-signature/refusal.js";
import { UcpathSaveOathSignature } from "../../../../models/systems/ucpath/save-oath-signature.js";
import { defineTask } from "../../../../workflow-kit/task.js";
import { ucpathDriver } from "../driver-declaration.js";
import { oathSignatureVerdict } from "../oath-verdict.js";

export const saveOathSignatureTask = defineTask(ucpathDriver, UcpathSaveOathSignature, {
  sessions: [{ system: "ucpath", access: "transaction", session: "reuse-worker" }],
  async run({ input, ctx }) {
    try {
      const verdict = oathSignatureVerdict(input, await ctx.driver.saveOathSignature(input, ctx.mutation));
      if (verdict.state !== "present") return ctx.fail("saved-effect-mismatch", "UCPath did not persist the exact Oath Signature row.");
      ctx.recordData({ direction: "read", field: "proof", value: verdict.proof });
      return { proof: verdict.proof };
    } catch (error) {
      if (error instanceof OathRefusalError) return ctx.fail(error.code, error.message, { cause: error });
      throw error;
    }
  },
});
