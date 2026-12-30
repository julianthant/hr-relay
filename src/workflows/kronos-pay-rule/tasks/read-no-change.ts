import { evidenceLeaves } from "../../../models/trust/evidence-classification.js";
import { ReadNoChange } from "../../../models/workflows/kronos-pay-rule/read-no-change.js";
import { defineTask } from "../../../workflow-kit/task.js";

export const readNoChangeTask = defineTask(ReadNoChange, {
  sessions: [],
  async run({ input, ctx }) {
    const output = { state: "skipped" as const, plan: input };
    ctx.recordData(evidenceLeaves(output).map(({ path, value }) => ({ direction: "read" as const, field: path, value })));
    return output;
  },
});
