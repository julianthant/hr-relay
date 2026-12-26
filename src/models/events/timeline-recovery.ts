import { z } from "zod";
import { FingerprintSchema, IsoInstantSchema, ItemIdSchema, NodeIdSchema, PositiveIntSchema, RunIdSchema, WorkflowIdSchema } from "../../rules/identity/ids.js";
import { WriteIntentRecordSchema } from "../../rules/write-safety/write-safety.js";
import { RecoveryActivitySchema } from "../run/recovery-activity.js";

export const TimelineCheckpointReferenceSchema = z.strictObject({
  workflowId: WorkflowIdSchema,
  itemId: ItemIdSchema,
  nodeId: NodeIdSchema,
  attempt: PositiveIntSchema,
  claimGeneration: PositiveIntSchema,
  runId: RunIdSchema,
  outputDigest: FingerprintSchema,
  writtenAt: IsoInstantSchema,
});

export const RecoveryEndedSchema = RecoveryActivitySchema.extend({ kind: z.literal("recovery-activity-ended"), endedAt: IsoInstantSchema,
    settlement: z.strictObject({ after: WriteIntentRecordSchema, proofDigest: FingerprintSchema,
      checkpoint: TimelineCheckpointReferenceSchema.optional(), checkpointDigest: FingerprintSchema.optional(), digest: FingerprintSchema }).optional() });
