import type { RerunValuesSnapshot } from "../../../models/dashboard/rerun-values.js";
import type { UploadRunSurface } from "../../../models/workflow/ingress.js";
import type { StartPlanResponse } from "../../client/commands/start-commands.js";
import { runChecksBlocked, type RunChecksState } from "./run-checks-model.js";
import type { LaunchGates } from "./run-dialog-model.js";
import type * as launchDraft from "./run-launch-draft-model.js";
import { MISSING_REFERENCE_REASON } from "./run-start-references.js";
import { type RunInputPreview } from "./run-start-input-preview.js";
import { DRY_RUN_GONE, previewSubjectCount } from "./run-start-model.js";
import { pdfRunOfferedFields, unpickedPdfRunField, type usePdfRunInput } from "./run-start-pdfs.js";
import type { runStartSpreadsheetReadiness, useRunStartSpreadsheets, useRunStartWorkbookRows } from "./run-start-spreadsheets-model.js";
import { adjacentRunStartStage, type RunStartStage, type runStartStages } from "./run-start-timeline.js";
import type { RunStartWorkflow } from "./run-start.js";
import { firstStepsFailure, type OpenStepRow, type stepEntries } from "./run-steps-model.js";

type GateFacts = Readonly<{
  draft: launchDraft.LaunchDraft;
  spreadsheets: ReturnType<typeof useRunStartSpreadsheets>;
  savedRows: ReturnType<typeof useRunStartWorkbookRows>;
  readiness: ReturnType<typeof runStartSpreadsheetReadiness>;
  workflowId: string;
  workflow: RunStartWorkflow | undefined;
  inputRun: RunStartWorkflow["inputRun"];
  pdfSurface: UploadRunSurface | undefined;
  pdfInput: ReturnType<typeof usePdfRunInput>;
  preview: RunInputPreview;
  declaredInput: boolean;
  openRows: readonly OpenStepRow[];
  customizeSteps: boolean;
  stepOmissions: ReturnType<typeof stepEntries>;
  handOffReason: string | null;
  plan: StartPlanResponse | null;
  snapshot: RerunValuesSnapshot | null;
  supportsDryRun: boolean;
  dryRun: boolean;
  checks: { state: RunChecksState; readOnlyReason?: string | undefined };
  installed: boolean;
  launchStages: ReturnType<typeof runStartStages>;
  currentStage: RunStartStage;
}>;

function sameStepKeys(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  const sortedLeft = [...left].sort();
  const sortedRight = [...right].sort();
  return sortedLeft.every((key, index) => key === sortedRight[index]);
}

function pdfBlockedReason(pdfInput: GateFacts["pdfInput"], preview: RunInputPreview, referenceMissing: boolean): string | null {
  if (pdfInput.loading) return "Reading PDFs…";
  if (pdfInput.error !== null) return "Fix the refused PDF selection first.";
  if (preview.entries.length === 0) return "Choose at least one PDF.";
  return referenceMissing ? MISSING_REFERENCE_REASON : null;
}

function problemReason(preview: RunInputPreview): string {
  if (preview.dateProblems !== undefined) return "Fix the date first.";
  return preview.rowProblems === undefined ? "Correct the marked entry." : "No row can start. Correct a skipped row in the spreadsheet.";
}

function inputBlockedReason({ draft, spreadsheets, savedRows, pdfSurface, pdfInput, preview, inputRun }: GateFacts): string | null {
  const referenceMissing = spreadsheets.requiredTypes.some(typeId => draft.referenceSelections[typeId] === undefined);
  if (pdfSurface !== undefined) {
    if (spreadsheets.rosterChoice && unpickedPdfRunField(pdfSurface, pdfInput.picks)) return "Choose a form";
    return pdfBlockedReason(pdfInput, preview, referenceMissing);
  }
  if (inputRun.state !== "present") return inputRun.reason;
  if (preview.problem !== null && (savedRows.rowCapability === undefined || preview.submissions.length === 0))
    return problemReason(preview);
  if (preview.entries.length === 0) return savedRows.rowCapability === undefined ? "Type at least one value." : "Select at least one saved row.";
  return referenceMissing ? MISSING_REFERENCE_REASON : null;
}

function rerunInputBlockedOf({ pdfSurface, preview, declaredInput }: GateFacts, blockedReason: string | null): boolean {
  if (pdfSurface !== undefined) return blockedReason !== null;
  return preview.problem !== null || previewSubjectCount(preview) > 1 || (declaredInput && previewSubjectCount(preview) === 0);
}

function stepsFailureOf({ customizeSteps, handOffReason, preview, openRows }: GateFacts) {
  if (!customizeSteps) return null;
  if (handOffReason !== null) return { text: handOffReason, rowKey: "", fieldKey: "" };
  const subjectCount = previewSubjectCount(preview);
  if (subjectCount > 1 && openRows.some(({ form }) => form.fields.length > 0)) {
    return { text: `Typed values fit one person; ${String(subjectCount)} are entered.`, rowKey: "", fieldKey: "" };
  }
  return firstStepsFailure(openRows);
}

function rerunInputGoneOf({ draft, readiness, snapshot, workflowId, declaredInput, preview }: GateFacts, rerunInputBlocked: boolean): boolean {
  if (snapshot === null || snapshot.retainedSteps !== undefined || snapshot.source.workflow !== workflowId) return false;
  return readiness.spreadsheetGone || rerunInputBlocked || declaredInput && preview.submissions.length !== 1
    || preview.entries.length === 0 && Object.keys(draft.valueDrafts).length === 0;
}

function omittedStepsOf({ customizeSteps, stepOmissions, plan, snapshot }: GateFacts) {
  const sentOmittedSteps = customizeSteps && stepOmissions !== null ? stepOmissions.map(({ step }) => step) : [];
  const planOmittedSteps = plan?.omittedSteps ?? [];
  const omissionMismatch = snapshot?.retainedSteps === undefined && plan !== null && !sameStepKeys(planOmittedSteps, sentOmittedSteps);
  return { sentOmittedSteps, planOmittedSteps, omissionMismatch };
}

function pdfLaunchFields({ pdfSurface, pdfInput }: GateFacts) {
  if (pdfSurface === undefined) return { launchFields: [], optionsBlockedReason: null };
  const unpickedField = unpickedPdfRunField(pdfSurface, pdfInput.picks);
  return { launchFields: pdfRunOfferedFields(pdfSurface, pdfInput.draft), optionsBlockedReason: unpickedField === null ? null : `Pick ${unpickedField.label}.` };
}

function allInputsMatch({ snapshot, preview }: GateFacts, mode: string | undefined) {
  const input = snapshot?.sourceInput;
  const values = snapshot?.retainedSteps === undefined ? preview.submissions : [input?.state === "unavailable" ? null : input?.value];
  return mode !== undefined && values.length > 0
    && values.every(value => typeof value === "object" && value !== null && "mode" in value && value.mode === mode);
}

function launchHold(facts: GateFacts) {
  const { workflow, dryRun } = facts;
  const modes = workflow?.launchModes;
  if (modes?.state === "unverified") return modes.reason;
  if (modes?.state !== "preview-only") return dryRun && !modes?.supportsDryRun ? DRY_RUN_GONE : undefined;
  return allInputsMatch(facts, modes.liveInputMode) ? undefined : dryRun ? modes.stopPoint : modes.reason;
}

function rerunGatesOf({ snapshot, readiness }: GateFacts, inputRefused: boolean) {
  const interrupted = snapshot?.retainedSteps !== undefined;
  const refused = inputRefused || readiness.spreadsheetsError || readiness.spreadsheetsReading;
  return { rerunInputBlocked: !interrupted && refused, referencesUnavailable: !interrupted && readiness.referencesUnavailable };
}

export function runStartGates(facts: GateFacts) {
  const { spreadsheets, plan, supportsDryRun, dryRun, checks, launchStages, currentStage } = facts;
  const blockedReason = inputBlockedReason(facts);
  const pdfFields = pdfLaunchFields(facts);
  const hold = launchHold(facts);
  const modeBlocked = dryRun ? !supportsDryRun : hold !== undefined;
  const inputRefused = rerunInputBlockedOf(facts, blockedReason);
  const stepsFailure = stepsFailureOf(facts);
  const stepsBlockedReason = stepsFailure?.text ?? null;
  const { omissionMismatch, ...omitted } = omittedStepsOf(facts);
  const rerunInputGone = rerunInputGoneOf(facts, inputRefused);
  const rerunGates = rerunGatesOf(facts, inputRefused || rerunInputGone);
  const next = adjacentRunStartStage(launchStages, currentStage, "next");
  const gates: LaunchGates = {
    next, inputBlocked: blockedReason !== null || spreadsheets.checkPending,
    stepsBlocked: stepsBlockedReason !== null, optionsBlocked: modeBlocked || pdfFields.optionsBlockedReason !== null,
    ...rerunGates,
    checksBlocked: checks.readOnlyReason === undefined ? !facts.installed || runChecksBlocked(checks.state) : next === null,
    path: launchStages.map(stage => stage.label),
    omissionMismatch, plannedCount: plan?.planned.length ?? 0, ...(supportsDryRun ? { dryRun } : {}),
  };
  return { gates, hold, blockedReason, ...pdfFields, multiSubject: previewSubjectCount(facts.preview) > 1, stepsFailure, stepsBlockedReason,
    ...omitted, rerunInputGone };
}
