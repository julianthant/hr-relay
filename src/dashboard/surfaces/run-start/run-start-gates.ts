import type { RerunValuesSnapshot } from "../../../models/dashboard/rerun-values.js";
import type { UploadRunSurface } from "../../../models/workflow/ingress.js";
import type { StartPlanResponse } from "../../client/commands/start-commands.js";
import { runChecksBlocked, type RunChecksState } from "./run-checks-model.js";
import type { LaunchGates } from "./run-dialog-model.js";
import type * as launchDraft from "./run-launch-draft-model.js";
import { MISSING_REFERENCE_REASON } from "./run-start-references.js";
import { type RunInputPreview } from "./run-start-input-preview.js";
import { pdfRunOfferedFields, unpickedPdfRunField, type usePdfRunInput } from "./run-start-pdfs.js";
import { pdfRosterMode } from "./run-start-roster-model.js";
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
  savedRosterUnavailable: boolean;
  freshRosterUnavailable: boolean;
  supportsDryRun: boolean;
  dryRun: boolean;
  checks: { state: RunChecksState; readOnlyReason?: string | undefined };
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

function inputBlockedReason({ draft, spreadsheets, savedRows, pdfSurface, pdfInput, preview, inputRun }: GateFacts): string | null {
  const referenceMissing = spreadsheets.requiredTypes.some(typeId => draft.referenceSelections[typeId] === undefined);
  if (pdfSurface !== undefined) return pdfBlockedReason(pdfInput, preview, referenceMissing);
  if (inputRun.state !== "present") return inputRun.reason;
  if (preview.problem !== null) return preview.dateProblems === undefined ? "Fix the refused entry first." : "Fix the date first.";
  if (preview.entries.length === 0) return savedRows.rowCapability === undefined ? "Type at least one value." : "Select at least one saved row.";
  return referenceMissing ? MISSING_REFERENCE_REASON : null;
}

function rerunInputBlockedOf({ pdfSurface, preview, declaredInput }: GateFacts, blockedReason: string | null): boolean {
  if (pdfSurface !== undefined) return blockedReason !== null;
  return preview.problem !== null || preview.entries.length > 1 || (declaredInput && preview.entries.length === 0);
}

function stepsFailureOf({ customizeSteps, handOffReason, preview, openRows }: GateFacts) {
  if (!customizeSteps) return null;
  if (handOffReason !== null) return { text: handOffReason, rowKey: "", fieldKey: "" };
  const subjectCount = preview.entries.length;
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

function rerunGatesOf({ snapshot, supportsDryRun, readiness }: GateFacts, inputRefused: boolean) {
  const dryRunGone = snapshot?.source.dryRun === true && !supportsDryRun;
  const interrupted = snapshot?.retainedSteps !== undefined;
  const refused = inputRefused || readiness.spreadsheetsError || readiness.spreadsheetsReading;
  return { dryRunGone, rerunInputBlocked: dryRunGone || !interrupted && refused, referencesUnavailable: !interrupted && readiness.referencesUnavailable };
}

function savedRosterBlocked({ freshRosterUnavailable, pdfSurface, pdfInput, readiness }: GateFacts): boolean {
  return freshRosterUnavailable || pdfRosterMode(pdfSurface, pdfInput.picks) === "saved"
    && (readiness.referencesUnavailable || readiness.spreadsheetGone);
}

export function runStartGates(facts: GateFacts) {
  const { spreadsheets, plan, supportsDryRun, dryRun, checks, launchStages, currentStage, savedRosterUnavailable } = facts;
  const blockedReason = inputBlockedReason(facts);
  const pdfFields = pdfLaunchFields(facts);
  const inputRefused = rerunInputBlockedOf(facts, blockedReason);
  const stepsFailure = stepsFailureOf(facts);
  const stepsBlockedReason = stepsFailure?.text ?? null;
  const { omissionMismatch, ...omitted } = omittedStepsOf(facts);
  const rerunInputGone = !savedRosterUnavailable && rerunInputGoneOf(facts, inputRefused);
  const { dryRunGone, ...rerunGates } = rerunGatesOf(facts, inputRefused || rerunInputGone);
  const next = adjacentRunStartStage(launchStages, currentStage, "next");
  const rerunInputBlocked = savedRosterUnavailable ? next === null || dryRunGone : rerunGates.rerunInputBlocked;
  const gates: LaunchGates = {
    next, inputBlocked: blockedReason !== null || spreadsheets.checkPending || savedRosterBlocked(facts),
    stepsBlocked: stepsBlockedReason !== null, optionsBlocked: pdfFields.optionsBlockedReason !== null,
    ...rerunGates,
    rerunInputBlocked,
    checksBlocked: checks.readOnlyReason === undefined ? runChecksBlocked(checks.state) : next === null,
    path: launchStages.map(stage => stage.label),
    omissionMismatch, plannedCount: plan?.planned.length ?? 0, ...(supportsDryRun ? { dryRun } : {}),
  };
  return { gates, blockedReason, ...pdfFields, multiSubject: facts.preview.entries.length > 1, stepsFailure, stepsBlockedReason,
    ...omitted, rerunInputGone, dryRunGone };
}
