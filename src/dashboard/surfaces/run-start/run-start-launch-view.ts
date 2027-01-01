import type { RefObject } from "react";
import { READ_ONLY_REASONS } from "../../state/dashboard-access-model.js";
import type { useRunChecks } from "./run-checks-model.js";
import { runDialogView, type RunDialogPrimaryInput, type RunDialogView } from "./run-dialog-view.js";
import { DRY_RUN_GONE, previewSubjectCount } from "./run-start-model.js";
import * as launchOptions from "./run-launch-draft-options.js";
import { RERUN_INPUT_GONE, type useRunStartLifecycle } from "./run-start-lifecycle-model.js";
import { runStartGates } from "./run-start-gates.js";
import { runStartPlanRequest, type useRunStartInputPreview } from "./run-start-request-model.js";
import { runStartSpreadsheetReadiness } from "./run-start-spreadsheets-model.js";
import { stepEntries, type OpenStepRow } from "./run-steps-model.js";

type Lifecycle = ReturnType<typeof useRunStartLifecycle>;
type Checks = ReturnType<typeof useRunChecks>;
type Gates = ReturnType<typeof runStartGates>;
export type RunStartNoticeText = { sentence: string; action?: { label: string; onClick: () => void } };

function pdfNotice({ currentStage, pdfSurface, pdfInput, sending }: Lifecycle): RunStartNoticeText | null {
  if (currentStage !== "Input" || pdfSurface === undefined || pdfInput.error === null) return null;
  return { sentence: pdfInput.error, ...(pdfInput.retryable && !sending ? { action: { label: "Retry", onClick: pdfInput.retry } } : {}) };
}

function launchNotice(lifecycle: Lifecycle, { rerunInputGone, dryRunGone }: Gates, spreadsheetsError: boolean): RunStartNoticeText | null {
  const { sending, workflow, spreadsheets: { library } } = lifecycle;
  if (rerunInputGone) return { sentence: RERUN_INPUT_GONE };
  if (dryRunGone && workflow?.launchHold === undefined) return { sentence: DRY_RUN_GONE };
  if (spreadsheetsError) return { sentence: "Spreadsheets cannot be checked", ...(sending ? {} : { action: { label: "Retry", onClick: () => void library.adapter.refreshCatalog() } }) };
  return pdfNotice(lifecycle);
}

function accessNotice({ readOnlyReason, state }: Checks, { gates }: Gates, { onLastStage, showChecks, expiredPlan, footer }: RunDialogView): RunStartNoticeText | null {
  if (readOnlyReason === READ_ONLY_REASONS.unavailable) return { sentence: readOnlyReason };
  const sample = readOnlyReason === undefined ? state.state === "sample-read-only" : readOnlyReason === READ_ONLY_REASONS.sample;
  const blockedHere = gates.checksBlocked && (onLastStage || showChecks);
  const specific = footer.stageHint !== null || footer.failedChecks !== undefined || onLastStage && expiredPlan;
  return sample && blockedHere && !specific ? { sentence: READ_ONLY_REASONS.sample } : null;
}

function handOffReasonOf({ draft, handOffByStep, rows, steps }: Lifecycle): string | null {
  const handOff = [...handOffByStep.keys()].map(key => rows.find(row => row.stepKey === key)?.label ?? steps.find(step => step.key === key)?.label ?? key);
  return draft.interruptedRerun || handOff.length === 0 ? null : `Turn off ${handOff.join(", ")} if done by hand.`;
}

type DerivedInputs = Readonly<{
  lifecycle: Lifecycle;
  checks: Checks;
  preview: ReturnType<typeof useRunStartInputPreview>;
  openRows: readonly OpenStepRow[];
  typedOcr: boolean;
  typedInputRef: RefObject<HTMLTextAreaElement | null>;
}>;

export function runStartDerived({ lifecycle, checks, preview, openRows, typedOcr, typedInputRef }: DerivedInputs) {
  const stepOmissions = stepEntries(openRows);
  const { draft, spreadsheets } = lifecycle;
  const priority = launchOptions.effectivePriority(draft.priority, previewSubjectCount(preview));
  const planRequest = runStartPlanRequest({ ...lifecycle, preview, openRows, stepOmissions, priority });
  const readiness = runStartSpreadsheetReadiness(spreadsheets, draft.referenceSelections, lifecycle.isRerun, lifecycle.snapshot);
  const gates = runStartGates({ ...lifecycle, readiness, preview, openRows, stepOmissions, handOffReason: handOffReasonOf(lifecycle), checks });
  const dialogView = runDialogView(lifecycle.view, gates.gates, lifecycle.fingerprint, {
    ...lifecycle, ...gates, priority, typedOcr, browserMode: draft.browserMode, checks: checks.state,
    input: { ...lifecycle, typedInputRef, preview },
    stepsView: { ...lifecycle, ...gates, openRows, manualRows: draft.manualRows, copiedOmissions: draft.copiedOmissions },
  });
  const notice = launchNotice(lifecycle, gates, readiness.spreadsheetsError) ?? accessNotice(checks, gates, dialogView);
  const primaryInput: RunDialogPrimaryInput = { gates: gates.gates, authority: lifecycle.authority(), planRequest, prepare: target => lifecycle.launchService.prepareFinal(target) };
  return { gates, dialogView, notice, primaryInput, spreadsheetsReading: readiness.spreadsheetsReading };
}
