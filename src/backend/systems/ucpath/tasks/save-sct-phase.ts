import type { z } from "zod";
import { assertSctProofTarget, sctSelectionOf } from "../../../../rules/salary-cost-transfer/plan.js";
import { SaveSctDraft, CreateSctRedistribution, SaveSctValidation, SubmitSct } from "../../../../models/systems/ucpath/save-sct-phase.js";
import type { UcpathStoreDriver } from "../../../../models/ui/ucpath-driver.js";
import { defineTask, type CommitTaskImpl } from "../../../../workflow-kit/task.js";
import { ucpathDriver } from "../driver-declaration.js";

const sessions = [{ system: "ucpath", access: "transaction", session: "reuse-worker" }] as const;
type CommitArgs = Parameters<CommitTaskImpl<typeof SaveSctDraft, UcpathStoreDriver>["run"]>[0];

async function save<T extends z.ZodType>({ input, ctx }: CommitArgs, output: T) {
  if (input.expectedName !== sctSelectionOf(input.target).expectedName) return ctx.fail("subject-mismatch", "The transfer employee changed.");
  const receipt = await ctx.driver.commitSalaryCostTransfer(input.target, ctx.mutation);
  assertSctProofTarget(input.target, receipt);
  const result = output.parse({ receipt });
  ctx.recordData({ direction: "read", field: "receipt", value: receipt });
  return result;
}

export const sctCommits = {
  draft: defineTask(ucpathDriver, SaveSctDraft, { sessions, run: args => save(args, SaveSctDraft.output) }),
  run: defineTask(ucpathDriver, CreateSctRedistribution, { sessions, run: args => save(args, CreateSctRedistribution.output) }),
  validate: defineTask(ucpathDriver, SaveSctValidation, { sessions, run: args => save(args, SaveSctValidation.output) }),
  submit: defineTask(ucpathDriver, SubmitSct, { sessions, run: args => save(args, SubmitSct.output) }),
};
