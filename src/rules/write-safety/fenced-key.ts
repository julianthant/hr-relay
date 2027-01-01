import { repeatOccurrenceKey } from "../../models/run/rerun.js";
import { deriveIdempotencyKeyDigest, type WriteIntentRecord } from "./write-safety.js";

export function matchesFencedKey(key: string, node: Readonly<{ id: string }>, intent: WriteIntentRecord): boolean {
  const digest = deriveIdempotencyKeyDigest(intent.system, key);
  const occurrence = intent.status === "observed-present" ? undefined : intent.occurrence;
  if (occurrence === undefined) return key === intent.idempotencyKey && digest === intent.idempotencyKeyDigest;
  return digest === occurrence.businessKeyDigest && occurrence.nodeId === node.id
    && occurrence.taskId === intent.taskId && occurrence.system === intent.system
    && intent.idempotencyKey === repeatOccurrenceKey(digest, occurrence.confirmationCommandId, occurrence.nodeId)
    && intent.idempotencyKeyDigest === deriveIdempotencyKeyDigest(intent.system, intent.idempotencyKey);
}
