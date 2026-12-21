import { createElement, type ReactNode, type RefObject } from "react";
import { ListChecks } from "lucide-react";
import { dsIcon } from "../../ds/theme/tokens.js";
import type { useRunChecks } from "./run-checks-model.js";
import { runDialogView, type RunDialogPrimaryInput } from "./run-dialog-view.js";
import * as launchOptions from "./run-launch-draft-options.js";
import { RERUN_INPUT_GONE, type useRunStartLifecycle } from "./run-start-lifecycle-model.js";
import { runStartGates } from "./run-start-gates.js";
import { runStartPlanRequest, type useRunStartInputPreview } from "./run-start-request-model.js";
import { currentSavedRoster, pdfRosterMode, rerunRosterMode, rerunRosterReferences } from "./run-start-roster-model.js";
import { runStartSpreadsheetReadiness } from "./run-start-spreadsheets-model.js";
import { stepEntries, type OpenStepRow } from "./run-steps-model.js";

type Lifecycle = ReturnType<typeof useRunStartLifecycle>;
type Checks = ReturnType<typeof useRunChecks>;
type PlanRefusal = ReturnType<typeof runDialogView>["planRefusal"];
type Gates = ReturnType<typeof runStartGates>;
type Notice = { sentence: string; action?: { label: string; onClick: () => void; icon?: ReactNode } };

function pdfNotice({ currentStage, pdfSurface, pdfInput, sending }: Lifecycle): Notice | null {
  if (currentStage !== "Input" || pdfSurface === undefined || pdfInput.error === null) return null;
  return { sentence: pdfInput.error, ...(pdfInput.retryable && !sending ? { action: { label: "Retry", onClick: pdfInput.retry } } : {}) };
}

function launchNotice(lifecycle: Lifecycle, { rerunInputGone, dryRunGone }: Gates, planRefusal: PlanRefusal, spreadsheetsError: boolean): Notice | null {
  const { sending, closeAndReset, spreadsheets: { library } } = lifecycle;
  if (planRefusal !== null) {
    if (!planRefusal.goesToQueue) return { sentence: planRefusal.sentence };
    const icon = createElement(ListChecks, { "aria-hidden": true, className: dsIcon.md });
    return { sentence: planRefusal.sentence, action: { label: "Go to queue", icon, onClick: () => closeAndReset(false) } };
  }
  if (rerunInputGone) return { sentence: RERUN_INPUT_GONE };
  if (dryRunGone) return { sentence: "No dry run here; use Start run." };
  if (spreadsheetsError) return { sentence: "Spreadsheets can't be checked.", ...(sending ? {} : { action: { label: "Retry", onClick: () => void library.adapter.refreshCatalog() } }) };
  return pdfNotice(lifecycle);
}

function handOffReasonOf({ draft, handOffByStep, rows, steps }: Lifecycle): string | null {
  const handOff = [...handOffByStep.keys()].map(key => rows.find(row => row.stepKey === key)?.label ?? steps.find(step => step.key === key)?.label ?? key);
  return draft.interruptedRerun || handOff.length === 0 ? null : `Turn off ${handOff.join(", ")} if done by hand.`;
}

const RESELECT_ROSTER = "The saved roster changed or is unavailable: Choose its worksheets again in Input.";

function reselectRosterNotice({ currentStage, sending, send, launchStages }: Lifecycle): Notice {
  if (currentStage === "Input" || sending) return { sentence: RESELECT_ROSTER };
  const path = launchStages.map(stage => stage.label);
  return { sentence: RESELECT_ROSTER, action: { label: "Go to Input", onClick: () => send({ type: "go-to", stage: "Input", path }) } };
}

function freshRosterStatus(lifecycle: Lifecycle) {
  const { draft, spreadsheets, isRerun, pdfInput, pdfSurface, currentStage } = lifecycle;
  const selection = draft.referenceSelections[spreadsheets.referenceId ?? ""];
  const unavailable = !isRerun && pdfRosterMode(pdfSurface, pdfInput.picks) === "saved" && !currentSavedRoster(spreadsheets, selection);
  const { catalogLoading, catalogRefreshing, catalogError } = spreadsheets.library;
  if (!unavailable || selection === undefined || catalogLoading || catalogRefreshing) return { unavailable, readFailed: false, notice: null };
  if (catalogError || spreadsheets.compatibilityMissing) return { unavailable, readFailed: currentStage !== "Input", notice: null };
  return { unavailable, readFailed: false, notice: reselectRosterNotice(lifecycle) };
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
  const { draft, spreadsheets, snapshot, isRerun } = lifecycle;
  const priority = launchOptions.effectivePriority(draft.priority, preview.entries.length);
  const readiness = runStartSpreadsheetReadiness(spreadsheets, draft.referenceSelections, isRerun, snapshot);
  const originalRosterMode = rerunRosterMode(lifecycle.workflow?.uploadRun, snapshot);
  const rosterReferences = rerunRosterReferences(snapshot, originalRosterMode, spreadsheets, draft.referenceSelections);
  const savedRosterUnavailable = rosterReferences === null;
  const { unavailable: freshRosterUnavailable, readFailed: rosterReadFailed, notice: freshRosterNotice } = freshRosterStatus(lifecycle);
  const planRequest = runStartPlanRequest({ ...lifecycle, preview, openRows, stepOmissions, priority, rosterReferences, freshRosterUnavailable });
  const gates = runStartGates({ ...lifecycle, readiness, savedRosterUnavailable, freshRosterUnavailable, preview, openRows, stepOmissions, handOffReason: handOffReasonOf(lifecycle), checks });
  const dialogView = runDialogView(lifecycle.view, gates.gates, lifecycle.fingerprint, {
    ...lifecycle, ...gates, originalRosterMode, savedRosterUnavailable, priority, typedOcr, browserMode: draft.browserMode, checks: checks.state,
    input: { ...lifecycle, typedInputRef, preview },
    stepsView: { ...lifecycle, ...gates, openRows, manualRows: draft.manualRows, copiedOmissions: draft.copiedOmissions },
  });
  const notice = launchNotice(lifecycle, gates, dialogView.planRefusal,
    readiness.spreadsheetsError || rosterReadFailed) ?? freshRosterNotice
    ?? (checks.readOnlyReason === undefined ? null : { sentence: checks.readOnlyReason });
  const primaryInput: RunDialogPrimaryInput = { gates: gates.gates, authority: lifecycle.authority(), planRequest, prepare: target => lifecycle.launchService.prepareFinal(target) };
  return { gates, dialogView, notice, primaryInput, spreadsheetsReading: readiness.spreadsheetsReading };
}
