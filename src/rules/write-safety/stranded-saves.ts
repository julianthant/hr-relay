import type { WriteIntentRecord } from "./write-safety.js";

type SaveOwner = Readonly<{ status: WriteIntentRecord["status"]; runId?: string }>;

export function strandedSaves(saves: readonly SaveOwner[], claimedRunIds: ReadonlySet<string>): number {
  return saves.filter(({ status, runId }) => status !== "committed" && status !== "observed-present"
    && (runId === undefined || !claimedRunIds.has(runId))).length;
}
