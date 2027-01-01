import type { StartPlanRequest } from "../../../models/dashboard/start-plan.js";
import type { StartPlanResponse } from "../../client/commands/start-commands.js";
import type { TypedInputSurface } from "../../../models/workflow/ingress.js";
import { failedCheckSentence, type RunChecksState } from "./run-checks-model.js";
import type { AuthorityCheck, LaunchGates, RunDialogEvent, RunDialogState } from "./run-dialog-model.js";
import type { LaunchFinalCommand } from "./run-launch-readback.js";
import { continueRefusal, startRefusal } from "./run-dialog-refusals.js";
import { shownRepeatWarning, startUnanswered } from "./run-dialog-state.js";
import { planRefusalNotice, submittedPreviewEntries, type BrowserMode, type StartPriority } from "./run-start-model.js";
import type { RunStartInputView } from "./run-start-input.js";
import type { runStartGates } from "./run-start-gates.js";
import type { RunStartStepsView } from "./run-start-steps.js";
import type { RunStartWorkflow } from "./run-start.js";

export type RunDialogPrimaryInput = Readonly<{
  gates: LaunchGates; authority: AuthorityCheck; planRequest: () => StartPlanRequest;
  prepare: (plan: StartPlanResponse) => LaunchFinalCommand;
}>;
type RunDialogControls = Readonly<{
  primary: Readonly<{ label: string; enabled: boolean; loading: boolean; event: (input: RunDialogPrimaryInput) => RunDialogEvent }>;
}>;

export function runDialogControls(view: RunDialogState, gates: LaunchGates, fingerprint: string): RunDialogControls {
  const loading = view.activity.kind !== "idle";
  if (gates.next !== null) {
    const event = (input: RunDialogPrimaryInput) => ({ type: "continue", gates: input.gates }) as const;
    return { primary: { label: "Next", enabled: continueRefusal(view, gates) === undefined, loading, event } };
  }
  const plan = view.shown?.plan;
  const start = gates.dryRun === undefined ? "Start run" : (plan === undefined ? gates.dryRun : plan.dryRun) ? "Start dry run" : "Start live run";
  const label = shownRepeatWarning(view, fingerprint) === undefined ? start : `${start} again`;
  const event = (input: RunDialogPrimaryInput) => ({ type: "start", ...input }) as const;
  return { primary: { label, enabled: startRefusal(view, gates, view.shown) === undefined, loading, event } };
}

type RunDialogViewInput = Readonly<{
  input: RunStartInputView;
  stepsView: RunStartStepsView;
  isRerun: boolean;
  installed: boolean;
  steps: RunStartWorkflow["steps"];
  customizeSteps: boolean;
  defaultStepKeys: readonly string[];
  priority: StartPriority;
  typedOcr: boolean;
  browserMode: BrowserMode;
  launchHold?: RunStartWorkflow["launchHold"];
  supportsDryRun: boolean;
  dryRun: boolean;
  launchFields: ReturnType<typeof runStartGates>["launchFields"];
  checks: RunChecksState;
  typedDeclaration: TypedInputSurface | undefined;
  sourceError: string | null;
  error: string | null;
  sentOmittedSteps: readonly string[];
  planOmittedSteps: readonly string[];
  blockedReason: string | null;
  stepsBlockedReason: string | null;
  optionsBlockedReason: string | null;
}>;

export type RunDialogView = ReturnType<typeof runDialogView>;

type Reasons = readonly [blocked: string | null, steps: string | null, options: string | null];

function stageHint(stage: RunDialogState["stage"], onLastStage: boolean, [blocked, steps, options]: Reasons, { hideInput, rowFailure }: { hideInput: boolean; rowFailure: boolean }): string | null {
  if (stage === "Input") return hideInput ? null : blocked;
  if (stage === "Steps") return steps !== null && rowFailure ? "Finish the marked step." : steps;
  return options ?? (onLastStage ? steps : null);
}

function launchHint(display: RunDialogViewInput, stage: RunDialogState["stage"], onLastStage: boolean, expiredPlan: boolean) {
  const { installed, launchHold, supportsDryRun, dryRun, isRerun, stepsView } = display;
  if (onLastStage && expiredPlan) return null;
  if (!installed || launchHold?.state !== "preview-only" || !supportsDryRun || dryRun) return null;
  if (isRerun) return stepsView.snapshot?.source.dryRun === false ? "Use Start run for a dry run" : null;
  return stage === "Start" ? "Turn on Dry run to start" : null;
}

function visibleStages(stage: RunDialogState["stage"], display: Pick<RunDialogViewInput, "input" | "isRerun" | "customizeSteps" | "stepsView">) {
  const { input, isRerun, customizeSteps, stepsView } = display;
  const showSteps = stage === "Steps" && (isRerun ? stepsView.snapshot !== null : customizeSteps);
  const showInput = isRerun ? showSteps && Object.keys(input.draft.referenceSelections).length > 0 : stage === "Input";
  return { showSteps, showInput, showChecks: stage === "Start" };
}

const hideInputHint = ({ preview, pdfInput }: RunDialogViewInput["input"]): boolean =>
  preview.problem !== null ? preview.rowProblems === undefined : preview.entries.length === 0 && !pdfInput.loading;

function footerView(hint: string | null, inFooter: boolean, checks: RunChecksState, sending: boolean) {
  return {
    stageHint: hint, failedChecks: inFooter ? failedCheckSentence(checks) : undefined,
    loading: sending || inFooter && checks.state === "checking",
  };
}

export function runDialogView(view: RunDialogState, gates: LaunchGates, fingerprint: string, fields: RunDialogViewInput) {
  const { blockedReason, stepsBlockedReason, optionsBlockedReason, ...display } = fields;
  const { input, isRerun, checks } = display;
  const currentStage = view.stage;
  const onLastStage = gates.next === null;
  const stages = visibleStages(currentStage, display);
  const plan = view.shown?.plan ?? null;
  const planRefusal = typeof view.problem === "object"
    ? { name: `Entry ${view.problem.activeEntry}`, sentence: "is already running, so nothing started", queue: true, prefix: false }
    : onLastStage && plan !== null ? planRefusalNotice(plan.refused, submittedPreviewEntries(input.preview), isRerun, failedCheckSentence(checks) !== undefined) : null;
  const reasons: Reasons = [blockedReason, stepsBlockedReason, optionsBlockedReason];
  const expiredPlan = view.shown?.expired ?? false;
  const hint = stageHint(currentStage, onLastStage, reasons, {
    hideInput: input.spreadsheets.compatibilityMissing || input.savedRows.workbookRows.state === "error" || hideInputHint(input),
    rowFailure: (display.stepsView.stepsFailure?.rowKey ?? "") !== "",
  }) ?? launchHint(fields, currentStage, onLastStage, expiredPlan);
  const { primary } = runDialogControls(view, gates, fingerprint);
  return {
    ...display, currentStage, onLastStage, ...stages, plan, planRefusal,
    warning: shownRepeatWarning(view, fingerprint) ?? null, expiredPlan,
    omissionMismatch: gates.omissionMismatch, unanswered: startUnanswered(view), primary,
    footer: footerView(hint, onLastStage || stages.showChecks, checks, primary.loading),
  };
}
