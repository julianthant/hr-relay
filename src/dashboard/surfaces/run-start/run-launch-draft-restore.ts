import type { RerunValuesSnapshot } from "../../../models/dashboard/rerun-values.js";
import { createErrorCatalogFailure, formatErrorCatalogFailure } from "../../../models/failures/error-catalog.js";
import type { TypedInputSurface } from "../../../models/workflow/ingress.js";
import { freshLaunchDraft, selectedStepKeys, typedDeclarationOf, typedDraftOf, withSteps, type CheckPick, type LaunchDraft } from "./run-launch-draft-model.js";
import { rowInputDriven, toggleManual, toggleRow } from "./run-launch-draft-rows.js";
import type { RunStartWorkflow } from "./run-start.js";
import { defaultRerunSteps, initialRerunValueDrafts, partialRerunTypedInput, plainRerunInputText, rerunsInOneClick } from "./run-start-rerun-model.js";
import { foldStepOmissionFacts, initialStepOmissionDraft, restoreTypedInput, stoppedStepOmissions, typedInputText } from "./run-start-model.js";
import { includedRowCount, preselectionBadge, rowFieldsOpen, rowIncluded, startRowsOf, type StepRow } from "./run-steps-model.js";

type Preselection = Readonly<{
  workflow: RunStartWorkflow;
  snapshot: RerunValuesSnapshot;
  rows: readonly StepRow[];
  badges: readonly ReturnType<typeof preselectionBadge>[];
  leavesOut: (index: number) => boolean;
}>;

const refusal = (code: Parameters<typeof createErrorCatalogFailure>[0]): Error =>
  new Error(formatErrorCatalogFailure(createErrorCatalogFailure(code, {})).text);

function spreadsheetPicks(snapshot: RerunValuesSnapshot, workflow: RunStartWorkflow): Pick<LaunchDraft, "referenceSelections" | "referenceDrafts" | "checkPicks"> {
  const picked = (typeId: string | undefined) => (snapshot.spreadsheets ?? []).filter(pick => pick.typeId === typeId);
  const [required, ...others] = picked(workflow.workbookReference?.id);
  const checkPicks: Record<string, CheckPick> = {};
  for (const { libraryId, sheetId } of picked(workflow.workbookCheck?.id))
    checkPicks[libraryId] = { sheetIds: [...(checkPicks[libraryId]?.sheetIds ?? []), sheetId] };
  if (required === undefined || others.some(other => other.libraryId !== required.libraryId))
    return { referenceSelections: {}, referenceDrafts: {}, checkPicks };
  const { typeId, libraryId } = required;
  return { referenceSelections: { [typeId]: { libraryId, sheetIds: [required, ...others].map(pick => pick.sheetId) } }, referenceDrafts: { [typeId]: { libraryId } }, checkPicks };
}

function includedSteps(choice: LaunchDraft, workflow: RunStartWorkflow): readonly string[] {
  const requested = selectedStepKeys(choice, workflow), stopped = stoppedStepOmissions(workflow.steps, requested);
  return requested.filter(key => !stopped.has(key));
}

function acceptsLeaveOut(ctx: Preselection, next: LaunchDraft, candidate: LaunchDraft): boolean {
  const before = includedSteps(next, ctx.workflow), after = includedSteps(candidate, ctx.workflow);
  const losesLater = ctx.rows.some((other, position) => !ctx.leavesOut(position) && rowIncluded(other, before, next.manualRows) && !rowIncluded(other, after, candidate.manualRows));
  const complete = ctx.rows.every(other => other.form === undefined || !rowFieldsOpen(other, after, candidate.manualRows)
    || foldStepOmissionFacts(other.form, candidate.stepDrafts[other.key] ?? initialStepOmissionDraft(other.form)).state === "facts");
  return !losesLater && complete && includedRowCount(ctx.rows, after, candidate.manualRows) > 0;
}

function leaveOutCandidate(ctx: Preselection, next: LaunchDraft, index: number, row: StepRow): LaunchDraft {
  if (row.kind === "switch") return toggleRow(next, { workflow: ctx.workflow, snapshot: ctx.snapshot }, row, false);
  return ctx.badges[index] === "skipped" ? toggleManual(next, ctx.snapshot, row, true) : next;
}

function preselectRerunSteps(draft: LaunchDraft, snapshot: RerunValuesSnapshot, workflow: RunStartWorkflow): LaunchDraft {
  if (snapshot.retainedSteps !== undefined) {
    const retained = new Set(snapshot.retainedSteps.map(step => step.key));
    return withSteps(draft, workflow.workflowId, workflow.steps.map(step => step.key).filter(key => !retained.has(key)));
  }
  const rows = startRowsOf(workflow), badges = rows.map(row => preselectionBadge(row, snapshot));
  const failed = badges.indexOf("failed"), restart = failed >= 0 ? failed : rerunsInOneClick(snapshot) ? 0 : Math.max(0, badges.indexOf("not-started"));
  const leavesOut = (index: number) => badges[index] === "skipped" || badges[index] === "completed" && index < restart;
  const ctx: Preselection = { workflow, snapshot, rows, badges, leavesOut };
  let next = draft;
  for (const [index, row] of rows.entries()) {
    if (!leavesOut(index) || rowInputDriven(workflow, typedDraftOf(next, workflow.workflowId, workflow), row)) continue;
    const candidate = leaveOutCandidate(ctx, next, index, row);
    if (acceptsLeaveOut(ctx, next, candidate)) next = candidate;
  }
  return next;
}

function correctedInputDraft(next: LaunchDraft, workflow: RunStartWorkflow, snapshot: RerunValuesSnapshot, text: string): LaunchDraft {
  if (workflow.inputRun.state !== "present" || workflow.inputRun.surface.typedInput !== undefined
    || snapshot.source.outcome !== "failed" || snapshot.transactions.length !== 0) throw refusal("COMMAND_REFUSED");
  return withSteps({ ...next, text, valueDrafts: {} }, workflow.workflowId, workflow.steps.map(step => step.key));
}

function typedSourceDraft(next: LaunchDraft, workflow: RunStartWorkflow, snapshot: RerunValuesSnapshot, declaration: TypedInputSurface): LaunchDraft {
  if (snapshot.sourceInput.state === "unavailable") throw refusal("RERUN_SOURCE_INPUT_PROTECTED");
  const input = snapshot.sourceInput.value;
  const partial = snapshot.sourceInput.state === "partial" ? partialRerunTypedInput(declaration, snapshot.sourceInput) : undefined;
  const restored = partial?.draft ?? restoreTypedInput(declaration, input);
  const typed = { ...next, typed: { workflowId: workflow.workflowId, draft: restored }, text: partial?.text ?? typedInputText(declaration, input),
    sourceInputUnchanged: partial === undefined || snapshot.sourceInput.state === "partial" && snapshot.sourceInput.identityCopied, valueDrafts: {} };
  const keys = workflow.steps.filter(step => step.control.state !== "selectable" || restored[step.control.inputField] === true).map(step => step.key);
  return preselectRerunSteps(withSteps(typed, workflow.workflowId, keys), snapshot, workflow);
}

export function restoreRerunDraft(snapshot: RerunValuesSnapshot, workflow: RunStartWorkflow, rerunInputText?: string): LaunchDraft {
  const id = workflow.workflowId, { browserMode } = snapshot.source;
  if (browserMode === undefined) throw refusal("RERUN_BROWSER_MODE_UNKNOWN");
  const base = { ...freshLaunchDraft(workflow), dryRunRequested: snapshot.source.dryRun, priority: snapshot.source.priority, browserMode };
  const defaults = defaultRerunSteps(snapshot, workflow);
  if (snapshot.retainedSteps !== undefined) {
    return preselectRerunSteps(withSteps({ ...base, interruptedRerun: true }, id, defaults), snapshot, workflow);
  }
  const next = withSteps({ ...base, ...spreadsheetPicks(snapshot, workflow), valueDrafts: initialRerunValueDrafts(snapshot, workflow) }, id, defaults);
  if (rerunInputText !== undefined) return correctedInputDraft(next, workflow, snapshot, rerunInputText);
  const declaration = typedDeclarationOf(workflow);
  if (declaration !== undefined) return typedSourceDraft(next, workflow, snapshot, declaration);
  const text = workflow.inputRun.state === "present" ? plainRerunInputText(workflow.inputRun.surface, snapshot.sourceInput) : undefined;
  return preselectRerunSteps(text === undefined ? next : { ...next, text }, snapshot, workflow);
}
