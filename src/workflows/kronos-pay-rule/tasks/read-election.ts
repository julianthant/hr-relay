import { evidenceLeaves } from "../../../models/trust/evidence-classification.js";
import { ReadElection } from "../../../models/workflows/kronos-pay-rule/read-election.js";
import { electionPlan } from "../../../rules/kronos/election.js";
import { readElectionRow } from "../../../rules/kronos/election-roster.js";
import { defineTask } from "../../../workflow-kit/task.js";

export const readElectionTask = defineTask(ReadElection, {
  sessions: [],
  async run({ input, ctx }) {
    let row: ReturnType<typeof readElectionRow>;
    try {
      row = readElectionRow(input);
    } catch (cause) {
      return ctx.fail("WORKBOOK_INVALID", "Check the election columns and select exactly one matching employee row.", { cause });
    }
    const plan = electionPlan(row);
    ctx.recordData(evidenceLeaves(plan).map(({ path, value }) => ({ direction: "read" as const, field: path, value })));
    return plan;
  },
});
