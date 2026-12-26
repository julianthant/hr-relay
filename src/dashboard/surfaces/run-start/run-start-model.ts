import { createErrorCatalogFailure, formatErrorCatalogFailure } from "../../../models/failures/error-catalog.js";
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

function refusedSentence(entry: PlanRefusal, name: string, rerun: boolean): { sentence: string; goesToQueue: boolean } {
  if (entry.code === "active-run-exists") {
    if (entry.message.includes("already in this plan")) return { sentence: `${name} is listed twice`, goesToQueue: false };
    return { sentence: `${name} already has a run in progress`, goesToQueue: true };
  }
  if (rerun && entry.code === "input-invalid") return { sentence: formatErrorCatalogFailure(createErrorCatalogFailure("RERUN_SOURCE_INPUT_PROTECTED", {})).text, goesToQueue: false };
  if (entry.code === "input-invalid") return { sentence: `Cannot use ${name}`, goesToQueue: false };
  if (entry.code === "dry-run-unsupported") return { sentence: rerun ? "Use Start run to start without a dry run" : "Turn off Dry run for this workflow", goesToQueue: false };
  return { sentence: entry.message.replace(/\.$/u, ""), goesToQueue: false };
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

export function planRefusalNotice(refused: StartPlanWire["refused"], sources?: RunInputPreview["entries"], rerun = false, checkFailed = false): { sentence: string; goesToQueue: boolean } | null {
  const entry = checkFailed ? refused.find(({ code }) => code !== "preflight-failed") : refused[0];
  if (entry === undefined) return null;
  return refusedSentence(entry, refusedName(refused, entry, sources), rerun);
}

export function workflowById<T extends Readonly<{ workflowId: string }>>(workflows: readonly T[], workflowId: string | undefined): T | undefined {
  return workflows.find(entry => entry.workflowId === workflowId);
}
