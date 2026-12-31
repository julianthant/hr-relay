import { z } from "zod";

export const DashboardStopSchema = z.strictObject({ type: z.literal("relay-dashboard-stop") });
export const DashboardStoppedSchema = z.strictObject({
  type: z.literal("relay-dashboard-stopped"),
  state: z.enum(["clean", "backup-unavailable"]),
});
export const DashboardFailedSchema = z.strictObject({ type: z.literal("relay-dashboard-failed"), reason: z.string().min(1).max(1024) });

export const UNREADABLE_SAVE_QUIT_EFFECT = "If you quit, Relay cannot open this workspace again until the record is repaired.";

export function unreadableSaveMessage(action: "quit" | "delete your account" | "open the workspace" | "resume the run", runId: string): string {
  return `Could not ${action}: the Mark as failed record for run ${runId} is damaged.`;
}
