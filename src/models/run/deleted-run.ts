import { z } from "zod";
import {
  CommandIdSchema,
  IsoInstantSchema,
  ItemIdSchema,
  PositiveIntSchema,
  RunIdSchema,
  TraceIdSchema,
  WorkflowIdSchema,
} from "../../rules/identity/ids.js";
import type { RunEnvelope } from "./envelope.js";

export const DeletedRunOriginSchema = z.enum(["queue", "storage"]);

export const DeletedRunTableSchema = z.enum([
  "delegation_dependencies", "run_delegations", "diagnostic_files", "diagnostic_snapshots",
  "run_receipts", "run_results", "run_failures", "run_state_facts", "run_evidence", "timeline_events", "gate_results",
  "run_checkpoints", "dryrun_results", "notifications", "run_search", "runs",
]);

export const DeletedRunRecordSchema = z.strictObject({
  runId: RunIdSchema,
  workflow: WorkflowIdSchema,
  traceId: TraceIdSchema,
  itemId: ItemIdSchema,
  attempt: PositiveIntSchema,
  runNumber: PositiveIntSchema.nullable(),
  sourceRunId: RunIdSchema.optional(),
  ordinalSource: z.literal("tombstone"),
  origin: DeletedRunOriginSchema,
  commandId: CommandIdSchema,
  deletedAt: IsoInstantSchema,
  tallyVersion: z.literal(3),
  removed: z.array(z.strictObject({
    table: DeletedRunTableSchema,
    rows: z.number().int().nonnegative(),
  })).superRefine((entries, context) => {
    if (new Set(entries.map(entry => entry.table)).size !== entries.length) context.addIssue({ code: "custom", message: "deletion tally tables must be unique" });
  }),
});
export type DeletedRunRecord = z.infer<typeof DeletedRunRecordSchema>;

export function sourceRunIdOf({ sourceBound, retryOf }: Pick<RunEnvelope, "sourceBound" | "retryOf">) {
  return sourceBound?.source.runId ?? retryOf;
}

export const RunDeleteInputSchema = z.strictObject({
  runId: RunIdSchema,
  origin: DeletedRunOriginSchema,
  commandId: CommandIdSchema,
  now: IsoInstantSchema,
  cascadeRunIds: z.array(RunIdSchema).min(1).superRefine((ids, context) => {
    if (new Set(ids).size !== ids.length) context.addIssue({ code: "custom", message: "deletion cascade identities must be unique" });
  }),
});
export type RunDeleteInput = z.infer<typeof RunDeleteInputSchema>;
