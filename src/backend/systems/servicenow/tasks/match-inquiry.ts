import { MatchInquiry } from "../../../../models/systems/servicenow/match-inquiry.js";
import { sameInquiry } from "../../../../models/systems/servicenow/inquiry.js";
import { defineTask } from "../../../../workflow-kit/task.js";
import { servicenowDriver } from "../driver-declaration.js";

export const matchInquiryTask = defineTask(servicenowDriver, MatchInquiry, {
  sessions: [{ system: "servicenow", access: "read", session: "reuse-worker" }],
  async run({ input, ctx }) {
    const verdict = MatchInquiry.output.parse(await ctx.driver.lookup(input));
    if (verdict.state === "absent" || (verdict.state === "present" && !sameInquiry(input, verdict.proof))) {
      return ctx.fail("OATH_INQUIRY_UNPROVED", "A missing or mismatched attachment cannot authorize another inquiry.");
    }
    ctx.recordData(Object.entries<unknown>(verdict).map(([field, value]) => ({ direction: "read" as const, field, value })));
    return verdict;
  },
});
