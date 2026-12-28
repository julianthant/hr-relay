export interface DryRunPreviewStage {
  id: string;
  label: string;
  state: "exercised" | "not-clicked" | "done" | "unavailable" | "skipped";
  detail: string;
}

export type ServedPreviewStage = Readonly<{ state: "exercised" | "unavailable" | "skipped"; detail: string; submitNotClicked?: true }>;

const PREVIEWED_DETAILS: readonly string[] = ["Previewed child changes without saving.", "Prepared and checked without saving."];
const NEEDS_LIVE_RUN = "Needs a result from a live run";

const SYSTEM_COMPLETION_DETAILS: readonly string[] = [
  "Already in UCPath; the form was not staged.",
  "Already filed in OnBase; the import was not staged.",
];
const ALREADY_PRESENT_DETAILS: readonly string[] = [...SYSTEM_COMPLETION_DETAILS, "Existing completion observed; the form was not staged."];

export function previewStageState(stage: ServedPreviewStage): DryRunPreviewStage["state"] {
  if (stage.submitNotClicked) return "not-clicked";
  return stage.state === "exercised" && SYSTEM_COMPLETION_DETAILS.includes(stage.detail) ? "done" : stage.state;
}

export function previewCoverage(stage: ServedPreviewStage): "previewed" | "already-present" | "not-run" | "unrecorded" {
  const shows = (details: readonly string[]) => stage.state === "exercised" && details.some(detail => stage.detail.startsWith(detail));
  if (stage.submitNotClicked || shows(PREVIEWED_DETAILS)) return "previewed";
  if (shows(ALREADY_PRESENT_DETAILS)) return "already-present";
  return stage.state === "skipped" || stage.detail.startsWith(NEEDS_LIVE_RUN) ? "not-run" : "unrecorded";
}
