import { StageInquiry } from "../../../../models/systems/servicenow/stage-inquiry.js";
import { defineTask } from "../../../../workflow-kit/task.js";
import { servicenowDriver } from "../driver-declaration.js";

export const stageInquiryTask = defineTask(servicenowDriver, StageInquiry, {
  sessions: [{ system: "servicenow", access: "transaction", session: "reuse-worker" }],
  async run({ input, ctx }) {
    await ctx.driver.stage(input);
    const staged = StageInquiry.output.parse({ ...input, stagedPageState: "servicenow.inquiry.ready" });
    ctx.recordData(Object.entries<unknown>(staged).map(([field, value]) => ({ direction: "read" as const, field, value })));
    return staged;
  },
});
