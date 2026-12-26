import { ReadSelection } from "../../../models/workflows/salary-cost-transfer/read-selection.js";
import { evidenceLeaves } from "../../../models/trust/evidence-classification.js";
import { planSctSelection } from "../../../rules/salary-cost-transfer/plan.js";
import { defineTask } from "../../../workflow-kit/task.js";

export const readSelectionTask = defineTask(ReadSelection, {
  sessions: [],
  async run({ input, ctx }) {
    let plan: ReturnType<typeof planSctSelection>;
    try { plan = planSctSelection(input.request, input.job, input.payroll); }
    catch (cause) { return ctx.fail("INCONSISTENT_INPUTS", "The employee, position, employment record or payroll dates do not match.", { cause }); }
    ctx.recordData(evidenceLeaves(plan).map(({ path, value }) => ({ direction: "read" as const, field: path, value })));
    return plan;
  },
});
