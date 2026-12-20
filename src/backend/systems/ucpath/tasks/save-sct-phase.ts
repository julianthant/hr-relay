import { assertSctProofTarget, sctSelectionOf } from "../../../../rules/salary-cost-transfer/plan.js";
import { SaveSctDraft, CreateSctRedistribution, SaveSctValidation, SubmitSct } from "../../../../models/systems/ucpath/save-sct-phase.js";
import type { UcpathStoreDriver } from "../../../../models/ui/ucpath-driver.js";
import { defineTask, type CommitTaskImpl } from "../../../../workflow-kit/task.js";
import { ucpathDriver } from "../driver-declaration.js";

const implementation = {
  sessions: [{ system: "ucpath", access: "transaction", session: "reuse-worker" }],
  async run({ input, ctx }) {
    if (input.expectedName !== sctSelectionOf(input.target).expectedName) return ctx.fail("subject-mismatch", "The transfer employee changed.");
    const receipt = await ctx.driver.commitSalaryCostTransfer(input.target, ctx.mutation);
    assertSctProofTarget(input.target, receipt);
    ctx.recordData({ direction: "read", field: "receipt", value: receipt });
    return { receipt };
  },
} satisfies CommitTaskImpl<typeof SaveSctDraft, UcpathStoreDriver>;
export const sctCommits = {
  draft: defineTask(ucpathDriver, SaveSctDraft, implementation),
  run: defineTask(ucpathDriver, CreateSctRedistribution, implementation),
  validate: defineTask(ucpathDriver, SaveSctValidation, implementation),
  submit: defineTask(ucpathDriver, SubmitSct, implementation),
};
