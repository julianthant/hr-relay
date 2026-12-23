import { defineTask } from "../../../workflow-kit/task.js";
import { OnboardingReadOtherHires } from "../../../models/workflows/onboarding/read-other-hires.js";
import { readOtherHires } from "../../../rules/onboarding/other-hires.js";

export const readOtherHiresTask = defineTask(OnboardingReadOtherHires, {
  sessions: [],
  run({ input, ctx }) {
    const output = readOtherHires(input);
    ctx.recordData([{ direction: "read", field: "review", value: output.review }, { direction: "read", field: "transactions", value: output.transactions }]);
    return Promise.resolve(output);
  },
});
