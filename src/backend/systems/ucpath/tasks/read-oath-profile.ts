import { OathRefusalError } from "../../../../models/workflows/oath-signature/refusal.js";
import { UcpathReadOathProfile } from "../../../../models/systems/ucpath/read-oath-profile.js";
import { assertOathSubject } from "../../../../rules/ucpath/oath-signature.js";
import { defineTask } from "../../../../workflow-kit/task.js";
import { ucpathDriver } from "../driver-declaration.js";

export const readOathProfileTask = defineTask(ucpathDriver, UcpathReadOathProfile, {
  sessions: [{ system: "ucpath", access: "read", session: "reuse-worker" }],
  async run({ input, ctx }) {
    try {
      const profile = await ctx.driver.readOathProfile(input);
      assertOathSubject(profile, input);
      ctx.recordData({ direction: "read", field: "profile", value: profile });
      return { profile };
    } catch (error) {
      if (error instanceof OathRefusalError) return ctx.fail(error.code, error.message, { cause: error });
      throw error;
    }
  },
});
