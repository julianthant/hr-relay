export interface DryRunPreviewStage {
  id: string;
  label: string;
  state: "exercised" | "not-clicked" | "done" | "unavailable" | "skipped";
  detail: string;
}

const SYSTEM_COMPLETION_DETAILS: ReadonlySet<string> = new Set([
  "Already in UCPath; the form was not staged.",
  "Already filed in OnBase; the import was not staged.",
]);

export function previewStageState(stage: { state: "exercised" | "unavailable" | "skipped"; detail: string; submitNotClicked?: true }): DryRunPreviewStage["state"] {
  if (stage.submitNotClicked) return "not-clicked";
  return stage.state === "exercised" && SYSTEM_COMPLETION_DETAILS.has(stage.detail) ? "done" : stage.state;
}
