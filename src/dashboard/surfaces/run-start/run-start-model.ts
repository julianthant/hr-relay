import { createErrorCatalogFailure, formatErrorCatalogFailure } from "../../../models/failures/error-catalog.js";
import type { RerunValuesSnapshot } from "../../../models/dashboard/rerun-values.js";
import type { RunStartWorkflow } from "./run-start.js";
import type { StartPlanWire } from "../../../models/dashboard/start-plan.js";
import type { RunInputPreview } from "./run-start-input-preview.js";
import type { StepOmissionDraft } from "./run-start-omission-model.js";

export const START_DOOR_ABSENCE = Object.freeze({
  "no-typed-input": "This dialog cannot start the workflow from typed values.",
});

export type StartPriority = "interactive" | "bulk";
export type BrowserMode = "headless" | "headed";

export interface StartRequestShape {
  workflowId: string;
  text: string;
  dryRun: boolean;
  browserMode: BrowserMode;
  captureBrowserScreenshots: boolean;
  priority: StartPriority | undefined;
  selectedStepKeys: readonly string[];
  stepOmissionDrafts: readonly Readonly<{ step: string; draft: StepOmissionDraft }>[];
}

export function startRequestFingerprint(request: StartRequestShape): string {
  return JSON.stringify([
    request.workflowId,
    request.text,
    request.dryRun,
    request.browserMode,
    request.captureBrowserScreenshots,
    request.priority,
    [...request.selectedStepKeys].sort(),
    request.stepOmissionDrafts.map(({ step, draft }) => [
      step,
      Object.keys(draft).sort().map((key) => [key, draft[key]]),
    ]),
  ]);
}

type RunControlGroupKey = "queue" | "safety";

interface RunControlGroupSpec {
  key: RunControlGroupKey;
  step: string;
  title: string;
  description: string;
}

const RUN_CONTROL_GROUP_COPY: Readonly<Record<RunControlGroupKey, { title: string; description: string }>> =
  Object.freeze({
    queue: {
      title: "Queue behavior",
      description: "Choose how this work enters the browser queue.",
    },
    safety: {
      title: "Safety & mode",
      description: "Apply optional limits before the run starts.",
    },
  });

export function runControlGroups(supportsDryRun: boolean): readonly RunControlGroupSpec[] {
  const keys: readonly RunControlGroupKey[] = supportsDryRun
    ? ["queue", "safety"]
    : ["queue"];
  return keys.map((key, index) => ({
    key,
    step: String(index + 1).padStart(2, "0"),
    ...RUN_CONTROL_GROUP_COPY[key],
  }));
}

type PlanRefusal = StartPlanWire["refused"][number];

function refusedName(refused: StartPlanWire["refused"], entry: PlanRefusal, sources: RunInputPreview["entries"] | undefined): string {
  const source = sources?.find(candidate => candidate.index + 1 === entry.entry)?.sourceText;
  return source ?? (refused.length > 1 || entry.entry > 1 ? `Entry ${String(entry.entry)}` : "this item");
}

export const DRY_RUN_GONE = "Dry run is unavailable, use Start run for a live run";

const DRY_RUN_UNSUPPORTED = "Dry run is unavailable for this workflow";

export function launchBlocked(hold: RunStartWorkflow["launchHold"], dryRun: boolean): boolean {
  return hold !== undefined && (!dryRun || hold.state === "unverified");
}

export function launchHoldFor(hold: RunStartWorkflow["launchHold"], submissions: readonly unknown[], snapshot: RerunValuesSnapshot | null) {
  if (hold?.state !== "preview-only" || hold.liveInputMode === undefined) return hold;
  const source = snapshot?.sourceInput;
  const inputs = snapshot?.retainedSteps === undefined ? submissions
    : source?.state === "available" || source?.state === "partial" ? [source.value] : [];
  const matches = inputs.length > 0 && inputs.every(input =>
    typeof input === "object" && input !== null && "mode" in input && input.mode === hold.liveInputMode);
  return matches ? undefined : hold;
}

function refusedSentence(entry: PlanRefusal, name: string, rerun: boolean) {
  if (entry.code === "active-run-exists") {
    if (entry.message.includes("already in this plan")) return { sentence: "is listed twice", name };
    return { sentence: "already has a run in progress", name, queue: true };
  }
  if (rerun && entry.code === "input-invalid") return { sentence: formatErrorCatalogFailure(createErrorCatalogFailure("RERUN_SOURCE_INPUT_PROTECTED", {})).text };
  if (entry.code === "input-invalid") return name === "this item" ? { sentence: "Cannot use this item" } : { sentence: "Cannot use", name, prefix: true };
  if (entry.code === "dry-run-unsupported") return { sentence: rerun ? DRY_RUN_GONE : DRY_RUN_UNSUPPORTED };
  return { sentence: entry.message.replace(/\.$/u, "") };
}

export function submittedPreviewEntries(preview: RunInputPreview): RunInputPreview["entries"] {
  const refused = preview.refusedIndexes;
  if (refused === undefined) return preview.entries;
  const skipped = new Set(refused);
  return preview.entries.filter(entry => !skipped.has(entry.index)).map((entry, index) => ({ index, sourceText: entry.sourceText }));
}

export function previewSubjectCount(preview: RunInputPreview): number {
  return preview.refusedIndexes === undefined ? preview.entries.length : preview.submissions.length;
}

export function planRefusalNotice(refused: StartPlanWire["refused"], sources?: RunInputPreview["entries"], rerun = false, checkFailed = false) {
  const entry = checkFailed ? refused.find(({ code }) => code !== "preflight-failed") : refused[0];
  if (entry === undefined) return null;
  return refusedSentence(entry, refusedName(refused, entry, sources), rerun);
}

export function workflowById<T extends Readonly<{ workflowId: string }>>(workflows: readonly T[], workflowId: string | undefined): T | undefined {
  return workflows.find(entry => entry.workflowId === workflowId);
}

export function refuseHeldLaunch(workflows: readonly RunStartWorkflow[], start: Pick<StartPlanWire, "workflowId" | "dryRun">,
  submissions: readonly unknown[], snapshot: RerunValuesSnapshot | null): void {
  const workflow = workflowById(workflows, start.workflowId);
  const hold = launchHoldFor(workflow?.launchHold, submissions, snapshot);
  if (launchBlocked(hold, start.dryRun)) throw new Error(hold?.reason);
}
