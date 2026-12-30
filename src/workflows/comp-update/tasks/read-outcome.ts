import { evidenceLeaves } from "../../../models/trust/evidence-classification.js";
import { ReadCompensationOutcome } from "../../../models/workflows/comp-update/read-outcome.js";
import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import { compensationProofMatchesTarget } from "../../../rules/comp-update/transaction.js";
import { defineTask } from "../../../workflow-kit/task.js";

export const readCompensationOutcomeTask = defineTask(ReadCompensationOutcome, { sessions: [], async run({ input, ctx }) {
  ctx.signal.throwIfAborted();
  if ((input.state === "saved" || input.state === "already-filed") && !compensationProofMatchesTarget(input.target, input.receipt)) {
    return ctx.fail("COMPENSATION_RECONCILE_REQUIRED", ERROR_CATALOG.COMPENSATION_RECONCILE_REQUIRED.text);
  }
  ctx.recordData(evidenceLeaves(input).map(({ path, value }) => ({ direction: "read" as const, field: path, value })));
  return input;
} });
