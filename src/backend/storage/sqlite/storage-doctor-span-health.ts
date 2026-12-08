import { z } from "zod";
import { SpanAuthorityReconciliationSchema, StorageAuthorityStateSchema } from "../../../models/storage/storage-status.js";

const SpanAuthorityHealthSummarySchema = z.strictObject({
  state: StorageAuthorityStateSchema,
  summary: z.string().min(1),
});
type SpanAuthorityHealthSummary = z.infer<typeof SpanAuthorityHealthSummarySchema>;

export function summarizeSpanAuthorityReconciliation(input: unknown): SpanAuthorityHealthSummary {
  const reconciliation = SpanAuthorityReconciliationSchema.parse(input);
  if (reconciliation.state === "reconciled") {
    return SpanAuthorityHealthSummarySchema.parse({
      state: "healthy",
      summary: `span/authority identities reconcile (${String(reconciliation.liveRunCount)} current, `
        + `${String(reconciliation.deleted.length)} deleted)`,
    });
  }
  if (reconciliation.state === "degraded") {
    const kinds = [...new Set(reconciliation.problems.map(({ state }) => state))].sort();
    return SpanAuthorityHealthSummarySchema.parse({
      state: "degraded",
      summary: `span/authority reconciliation is degraded (${kinds.join(", ")})`,
    });
  }
  return SpanAuthorityHealthSummarySchema.parse({
    state: "degraded",
    summary: `span/authority reconciliation is unavailable: ${reconciliation.cause.code}`,
  });
}
