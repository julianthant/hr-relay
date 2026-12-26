import { defineTask } from "../../../workflow-kit/task.js";
import { OnboardingReadOtherHires } from "../../../models/workflows/onboarding/read-other-hires.js";
import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import { readOtherHires } from "../../../rules/onboarding/other-hires.js";

export const readOtherHiresTask = defineTask(OnboardingReadOtherHires, {
  sessions: [],
  async run({ input, ctx }) {
    if (input.findings.state !== "complete") {
      return ctx.fail("ONBOARDING_WRITE_REVIEW_REFUSED", ERROR_CATALOG.ONBOARDING_WRITE_REVIEW_REFUSED.text);
    }
    const output = readOtherHires(input);
    ctx.recordData([{ direction: "read", field: "review", value: output.review }, { direction: "read", field: "transactions", value: output.transactions }]);
    return output;
  },
});
