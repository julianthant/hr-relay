import { z } from "zod";
import { RunIdSchema } from "../../../rules/identity/ids.js";
import { FilingAttemptLinkSchema } from "../projection.js";

/** The ordered attempts of one Emergency Contact filing slot; the last is the current attempt. */
export const FilingAttemptsSchema = z.strictObject({
  currentRunId: RunIdSchema,
  attempts: z.array(FilingAttemptLinkSchema.pick({ runId: true, partitionDay: true, attempt: true, version: true })).min(1),
  /** Served for a post-finish replacement, bound to the current attempt revision. */
  stopAllowed: z.boolean().optional(),
}).refine(({ currentRunId, attempts }) => attempts.at(-1)?.runId === currentRunId
  && new Set(attempts.map(attempt => attempt.runId)).size === attempts.length
  && attempts.every((attempt, index) => index === 0 || attempt.attempt > (attempts[index - 1]?.attempt ?? 0)), "filing attempts must identify the ordered slot history");

type FilingDetail = {
  runId: string;
  rowRevision: number;
  header: { parentRunId?: string | undefined; status: string; workflowId: string; attempt: number };
  childRetry?: { expectedVersion: number } | undefined;
  filingAttempts?: z.infer<typeof FilingAttemptsSchema> | undefined;
};

/** Child Retry serves a failed child or the current stopped filing attempt; a filing history must name the selected attempt. */
export function refineChildRetryAndFiling(detail: FilingDetail, context: z.RefinementCtx): void {
  const { header, childRetry, filingAttempts } = detail;
  const retryable = header.status === "failed" || header.status === "cancelled" && filingAttempts?.currentRunId === detail.runId;
  if (childRetry !== undefined && (header.parentRunId === undefined || !retryable || childRetry.expectedVersion !== detail.rowRevision)) {
    context.addIssue({ code: "custom", path: ["childRetry"], message: "child retry requires the exact failed run or current stopped filing revision" });
  }
  if (filingAttempts !== undefined && (header.workflowId !== "onbase" || !filingAttempts.attempts.some(attempt =>
    attempt.runId === detail.runId && attempt.version === detail.rowRevision && attempt.attempt === header.attempt))) {
    context.addIssue({ code: "custom", path: ["filingAttempts"], message: "filing history must include the exact selected attempt" });
  }
}
