import { deriveCheckpointOutputDigest } from "../../../models/run/result.js";
import type { RunEnvelope } from "../../../models/run/envelope.js";
import { RunCheckpointRecordSchema, checkpointRecordKey } from "../../../models/workflow/checkpoint.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";

type CopySeedColumnValue = string | number;

export function copySeedCheckpointRow(input: unknown, { runId, workflow, itemId, attempt }: RunEnvelope): Record<string, CopySeedColumnValue> {
  const checkpoint = RunCheckpointRecordSchema.parse(input);
  if (checkpoint.runId !== runId || checkpoint.workflowId !== workflow || checkpoint.itemId !== itemId || checkpoint.attempt !== attempt) {
    throw new Error("copy-seed-checkpoint-owner-mismatch");
  }
  return {
    id: checkpointRecordKey(checkpoint), workflow, item_id: itemId, node_id: checkpoint.nodeId,
    attempt, claim_generation: checkpoint.claimGeneration, run_id: runId,
    output_digest: deriveCheckpointOutputDigest(checkpoint.output), payload_json: canonicalJsonStringify(checkpoint),
    created_at: checkpoint.writtenAt,
  };
}
