export interface DryRunPreviewStage {
  id: string;
  label: string;
  state: "exercised" | "not-clicked" | "done" | "unavailable" | "skipped";
  detail: string;
}

export type ServedPreviewStage = Readonly<{ state: "exercised" | "unavailable" | "skipped"; detail: string; submitNotClicked?: true }>;

const PREVIEWED_DETAILS: readonly string[] = ["Previewed child changes without saving.", "Prepared and checked without saving."];
const NEEDS_LIVE_RUN = "Needs a result from a live run";

const SYSTEM_COMPLETION_DETAILS: ReadonlySet<string> = new Set([
  "Already in UCPath; the form was not staged.",
  "Already filed in OnBase; the import was not staged.",
]);

export function previewStageState(stage: ServedPreviewStage): DryRunPreviewStage["state"] {
  if (stage.submitNotClicked) return "not-clicked";
  return stage.state === "exercised" && SYSTEM_COMPLETION_DETAILS.has(stage.detail) ? "done" : stage.state;
}

export function previewCoverage(stage: ServedPreviewStage): "previewed" | "not-run" | "unrecorded" {
  if (stage.submitNotClicked || stage.state === "exercised" && PREVIEWED_DETAILS.some(detail => stage.detail.startsWith(detail))) return "previewed";
  return stage.state === "skipped" || stage.detail.startsWith(NEEDS_LIVE_RUN) ? "not-run" : "unrecorded";
}
