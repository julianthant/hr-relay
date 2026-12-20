import { evidenceLeaves } from "../../../../models/trust/evidence-classification.js";
import { UcpathMatchCompensation } from "../../../../models/systems/ucpath/match-compensation.js";
import { compensationVerdict } from "../../../../rules/comp-update/transaction.js";
import { defineTask } from "../../../../workflow-kit/task.js";
import { ucpathDriver } from "../driver-declaration.js";

export const matchCompensationTask = defineTask(ucpathDriver, UcpathMatchCompensation, {
  sessions: [{ system: "ucpath", access: "read", session: "reuse-worker" }],
  async run({ input, ctx }) {
    ctx.signal.throwIfAborted();
    const read = await ctx.driver.probeCompensation(input);
    ctx.signal.throwIfAborted();
    const verdict = compensationVerdict(input, read, false);
    ctx.recordData(evidenceLeaves(verdict).map(({ path, value }) => ({ direction: "read" as const, field: path, value })));
    return verdict;
  },
});
