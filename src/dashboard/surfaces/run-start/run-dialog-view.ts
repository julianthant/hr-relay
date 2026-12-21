import type { LaunchModes } from "../../../models/dashboard/bootstrap.js";
import type { StartPlanRequest } from "../../../models/dashboard/start-plan.js";
import type { StartPlanResponse } from "../../client/commands/start-commands.js";
import type { TypedInputSurface } from "../../../models/workflow/ingress.js";
import { failedCheckSentence, type RunChecksState } from "./run-checks-model.js";
import type { AuthorityCheck, LaunchGates, RunDialogEvent, RunDialogState } from "./run-dialog-model.js";
import type { LaunchFinalCommand } from "./run-launch-recovery.js";
import { continueRefusal, startRefusal } from "./run-dialog-refusals.js";
import { shownRepeatWarning } from "./run-dialog-state.js";
import { planRefusalNotice, type BrowserMode, type StartPriority } from "./run-start-model.js";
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
  workflows: readonly RunStartWorkflow[];
  steps: RunStartWorkflow["steps"];
  customizeSteps: boolean;
  defaultStepKeys: readonly string[];
  priority: StartPriority;
  typedOcr: boolean;
  browserMode: BrowserMode;
  launchModes: LaunchModes;
  supportsDryRun: boolean;
  dryRunDescription: string | undefined;
  readOnlyReason?: string | undefined;
  authorityReplaced?: boolean;
  dryRun: boolean;
  launchFields: ReturnType<typeof runStartGates>["launchFields"];
  checks: RunChecksState;
  typedDeclaration: TypedInputSurface | undefined;
  sourceError: string | null;
  recoveryError: string | null;
  readback: boolean;
  checkOnly?: boolean;
  checkingStart?: boolean;
  error: string | null;
  sentOmittedSteps: readonly string[];
  planOmittedSteps: readonly string[];
  blockedReason: string | null;
  stepsBlockedReason: string | null;
  optionsBlockedReason: string | null;
}>;

export type RunDialogView = ReturnType<typeof runDialogView>;

type Reasons = readonly [blocked: string | null, steps: string | null, options: string | null, plan: string | null];

function stageHint(stage: RunDialogState["stage"], onLastStage: boolean, [blocked, steps, options, plan]: Reasons, hideInput: boolean): string | null {
  if (stage === "Input") return hideInput ? null : blocked;
  if (stage === "Steps") return steps ?? (onLastStage ? plan : null);
  return options ?? (onLastStage ? steps ?? plan : null);
}

function visibleStages(stage: RunDialogState["stage"], display: Pick<RunDialogViewInput, "input" | "isRerun" | "customizeSteps" | "stepsView">) {
  const { input, isRerun, customizeSteps, stepsView } = display;
  const showSteps = stage === "Steps" && (isRerun ? stepsView.snapshot !== null : customizeSteps);
  const showInput = isRerun ? showSteps && Object.keys(input.draft.referenceSelections).length > 0 : stage === "Input";
  return { showSteps, showInput, showChecks: stage === "Start" };
}

const nothingEntered = ({ preview, pdfInput }: RunDialogViewInput["input"]): boolean =>
  preview.entries.length === 0 && preview.problem === null && !pdfInput.loading;

function footerView(hint: string | null, inFooter: boolean, checks: RunChecksState, sending: boolean) {
  return {
    stageHint: hint, failedChecks: inFooter ? failedCheckSentence(checks) : undefined,
    loading: sending || inFooter && checks.state === "checking",
  };
}

function modeBlocker({ launchModes, input, isRerun }: Pick<RunDialogViewInput, "launchModes" | "input" | "isRerun">, blocked: boolean | undefined): string | undefined {
  if (!blocked) return;
  if (launchModes.state === "unverified") {
    const next = isRerun ? "Use Start run to choose a workflow with verified launch support." : "Choose a workflow with verified launch support.";
    return `${launchModes.reason} ${next}`;
  }
  if (launchModes.state === "preview-only") {
    const next = input.draft.interruptedRerun ? "Use Start run for a new dry run." : "Turn on Dry run to continue.";
    return `${launchModes.reason} ${next}`;
  }
}

function launchReadiness(display: Pick<RunDialogViewInput, "launchModes" | "input" | "isRerun" | "readOnlyReason" | "authorityReplaced" | "checkOnly">, modeBlocked: boolean | undefined, onLastStage: boolean) {
  const modeReason = modeBlocker(display, modeBlocked);
  const accessReason = display.readOnlyReason;
  const launchBlocker = onLastStage ? [
    modeReason, accessReason === undefined ? undefined : `${accessReason} Open an available installed dashboard to start a run.`,
  ].filter(Boolean).join(" ") : "";
  return {
    modeReason, launchBlocker,
    preflightOnly: Boolean(modeBlocked || accessReason !== undefined || display.authorityReplaced || display.checkOnly),
  };
}

export function runDialogView(view: RunDialogState, gates: LaunchGates, fingerprint: string, {
  blockedReason, stepsBlockedReason, optionsBlockedReason, ...display
}: RunDialogViewInput) {
  const { input, isRerun, checks } = display;
  const currentStage = view.stage;
  const onLastStage = gates.next === null;
  const stages = visibleStages(currentStage, display);
  const plan = view.shown?.plan ?? null;
  const planRefusal = onLastStage && plan !== null ? planRefusalNotice(plan.refused, input.preview.entries, isRerun) : null;
  const reasons: Reasons = [blockedReason, stepsBlockedReason, optionsBlockedReason, planRefusal?.sentence.replace(/\. .*$/u, ".") ?? null];
  const hint = stageHint(currentStage, onLastStage, reasons, input.spreadsheets.compatibilityMissing || nothingEntered(input));
  const { primary } = runDialogControls(view, gates, fingerprint);
  return {
    ...display, currentStage, onLastStage, ...stages, plan, planRefusal,
    warning: shownRepeatWarning(view, fingerprint) ?? null, expiredPlan: view.shown?.expired ?? false,
    omissionMismatch: gates.omissionMismatch, primary,
    ...launchReadiness(display, gates.modeBlocked, onLastStage),
    footer: footerView(hint, onLastStage || stages.showChecks, checks, primary.loading),
  };
}
