import { createElement, type ReactNode, type RefObject } from "react";
import { ListChecks } from "lucide-react";
import { dsIcon } from "../../ds/ui.js";
import type { useRunChecks } from "./run-checks-model.js";
import { runDialogView, type RunDialogPrimaryInput } from "./run-dialog-model.js";
import * as launchDraft from "./run-launch-draft-model.js";
import { RERUN_INPUT_GONE, type useRunStartLifecycle } from "./run-start-lifecycle-model.js";
import { runStartGates } from "./run-start-gates.js";
import { runStartPlanRequest, type useRunStartInputPreview } from "./run-start-request-model.js";
import { runStartSpreadsheetReadiness } from "./run-start-spreadsheets-model.js";
import type { OpenStepRow, stepEntries } from "./run-steps-model.js";

type Lifecycle = ReturnType<typeof useRunStartLifecycle>;
type Checks = ReturnType<typeof useRunChecks>;
type Notice = { sentence: string; action?: { label: string; onClick: () => void; icon?: ReactNode } };

type NoticeInputs = Readonly<{
  planRefusal: ReturnType<typeof runDialogView>["planRefusal"];
  gates: ReturnType<typeof runStartGates>;
  spreadsheetsError: boolean;
  lifecycle: Lifecycle;
}>;

function pdfNotice({ currentStage, pdfSurface, pdfInput, sending }: Lifecycle): Notice | null {
  if (currentStage !== "Input" || pdfSurface === undefined || pdfInput.error === null) return null;
  return { sentence: pdfInput.error, ...(pdfInput.retryable && !sending ? { action: { label: "Retry", onClick: pdfInput.retry } } : {}) };
}

function launchNotice({ planRefusal, gates, spreadsheetsError, lifecycle }: NoticeInputs): Notice | null {
  const { sending, closeAndReset, spreadsheets: { library } } = lifecycle;
  if (planRefusal !== null) {
    return { sentence: planRefusal.sentence, ...(planRefusal.goesToQueue ? { action: { label: "Go to queue", icon: createElement(ListChecks, { "aria-hidden": true, className: dsIcon.md }), onClick: () => closeAndReset(false) } } : {}) };
  }
  if (gates.rerunInputGone) return { sentence: RERUN_INPUT_GONE };
  if (gates.dryRunGone) return { sentence: "No dry run here; use Start run." };
  if (spreadsheetsError) return { sentence: "Spreadsheets can't be checked.", ...(sending ? {} : { action: { label: "Retry", onClick: () => void library.adapter.refreshCatalog() } }) };
  return pdfNotice(lifecycle);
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
  stepOmissions: ReturnType<typeof stepEntries>;
  typedOcr: boolean;
  typedInputRef: RefObject<HTMLTextAreaElement | null>;
}>;

export function runStartDerived({ lifecycle, checks, preview, openRows, stepOmissions, typedOcr, typedInputRef }: DerivedInputs) {
  const { workflow, workflowId, inputRun, pdfSurface, pdfInput, draft, typedValues, busy, sending, recovery, spreadsheets, savedRows,
    snapshot, acknowledgment, selectedStepKeys, customizeSteps, dryRun, captureBrowserScreenshots, isRerun, declaredInput, plan,
    supportsDryRun, launchStages, currentStage, rows, forcedByStep, handOffByStep, inputDriven, workflows, steps, defaultStepKeys,
    dryRunDescription, typedDeclaration, sourceError, recoveryError, readback, error, view, fingerprint, authority, launchService } = lifecycle;
  const priority = launchDraft.effectivePriority(draft.priority, preview.entries.length);
  const buildPlanRequest = runStartPlanRequest(draft, spreadsheets, savedRows, { workflowId, snapshot, acknowledgment,
    pdfSurface, preview, selectedStepKeys, customizeSteps, openRows, stepOmissions, dryRun, captureBrowserScreenshots, priority });
  const spreadsheetReadiness = runStartSpreadsheetReadiness(spreadsheets, draft.referenceSelections, isRerun, snapshot);
  const gates = runStartGates({ draft, spreadsheets, savedRows, readiness: spreadsheetReadiness, facts: { workflowId, inputRun, pdfSurface, pdfInput, preview, declaredInput,
    openRows, customizeSteps, stepOmissions, handOffReason: handOffReasonOf(lifecycle), plan, snapshot, supportsDryRun, dryRun, checks, launchStages, currentStage } });
  const dialogView = runDialogView(view, gates.gates, fingerprint, {
    input: { workflow, workflowId, inputRun, pdfSurface, pdfInput, draft, typedValues, typedInputRef, preview, busy, sending, recovery, spreadsheets, savedRows },
    stepsView: { snapshot, rows, selectedStepKeys, manualRows: draft.manualRows, forcedByStep, handOffByStep, openRows, multiSubject: gates.multiSubject,
      inputDriven, stepsFailure: gates.stepsFailure, copiedOmissions: draft.copiedOmissions },
    isRerun, workflows, steps, customizeSteps, defaultStepKeys, priority, typedOcr, browserMode: draft.browserMode, supportsDryRun,
    dryRunDescription, dryRun, launchFields: gates.launchFields, checks: checks.state, typedDeclaration, sourceError, recoveryError, readback, error,
    sentOmittedSteps: gates.sentOmittedSteps, planOmittedSteps: gates.planOmittedSteps, blockedReason: gates.blockedReason,
    stepsBlockedReason: gates.stepsBlockedReason, optionsBlockedReason: gates.optionsBlockedReason,
  });
  const notice = launchNotice({ planRefusal: dialogView.planRefusal, gates, spreadsheetsError: spreadsheetReadiness.spreadsheetsError, lifecycle });
  const primaryInput: RunDialogPrimaryInput = { gates: gates.gates, authority: authority(), planRequest: buildPlanRequest, prepare: target => launchService.prepareFinal(target) };
  return { gates, dialogView, notice, primaryInput, spreadsheetReadiness };
}
