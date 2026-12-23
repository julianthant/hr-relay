import type { WriteIntentRecord } from "./write-safety.js";

export function strandedSaves(saves: readonly Pick<WriteIntentRecord, "runId" | "status">[], claimedRunIds: ReadonlySet<string>): number {
  return saves.filter(save => save.status !== "committed" && save.status !== "observed-present" && !claimedRunIds.has(save.runId)).length;
}
