import { UcpathStageOathSignature } from "../../../../models/systems/ucpath/stage-oath-signature.js";
import { OathRefusalError } from "../../../../models/workflows/oath-signature/refusal.js";
import { oathProfileState } from "../../../../rules/ucpath/oath-signature.js";
import { defineTask } from "../../../../workflow-kit/task.js";
import { ucpathDriver } from "../driver-declaration.js";

export const stageOathSignatureTask = defineTask(ucpathDriver, UcpathStageOathSignature, {
  sessions: [{ system: "ucpath", access: "transaction", session: "reuse-worker" }],
  async run({ input, ctx }) {
    try {
      const profile = await ctx.driver.stageOathSignature(input);
      if (profile.observation !== "staged" || oathProfileState(profile, input) !== "present") throw new OathRefusalError("OATH_DATE_CONFLICT");
      ctx.recordData({ direction: "write", field: "profile", value: profile });
      return { profile, stagedPageState: profile.pageStateId };
    } catch (error) {
      if (error instanceof OathRefusalError) return ctx.fail(error.code, error.message, { cause: error });
      throw error;
    }
  },
});
