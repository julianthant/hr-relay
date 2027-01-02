import { SubmitInquiry } from "../../../../models/systems/servicenow/submit-inquiry.js";
import { defineTask } from "../../../../workflow-kit/task.js";
import { assertMintedMutationCapability } from "../../../../workflow-kit/mutation-capability.js";
import { servicenowDriver } from "../driver-declaration.js";

export const submitInquiryTask = defineTask(servicenowDriver, SubmitInquiry, {
  sessions: [{ system: "servicenow", access: "transaction", session: "reuse-worker" }],
  async run({ input, ctx }) {
    ctx.signal.throwIfAborted();
    assertMintedMutationCapability(ctx.mutation);
    await ctx.driver.submit(input, ctx.mutation);
    return { kind: "submitted" as const };
  },
});
