import type { RerunValuesSnapshot } from "../../../models/dashboard/rerun-values.js";
import type { StepOmissionForm } from "../../../models/workflow/step-omission.js";
import type { TypedInputDraft } from "../../../models/workflow/ingress.js";
import type { RunStartWorkflow } from "./run-start.js";
import { selectedStepKeys, typedDeclarationOf, withSteps, type LaunchDraft } from "./run-launch-draft-model.js";
import { initialStepOmissionDraft, toggleStepSelection, typedControlAvailable, type StepOmissionFactDraft } from "./run-start-model.js";
import { childStepViews, factDraft, retainedRowSteps, sourceTypedFacts, startRowsOf, type StepRow } from "./run-steps-model.js";

type RowSource = Readonly<{ workflow: RunStartWorkflow; snapshot: RerunValuesSnapshot | null }>;
type OmittedCopy = Readonly<{ index: number; rowKey: string; form: StepOmissionForm }>;
type FactEdit = Readonly<{ form: StepOmissionForm; field: string; next: StepOmissionFactDraft }>;

export function copyOmittedValue(draft: LaunchDraft, snapshot: RerunValuesSnapshot | null, copy: OmittedCopy): LaunchDraft {
  const { index, rowKey, form } = copy;
  const candidate = snapshot?.values[index];
  if (candidate === undefined || candidate.state !== "available") throw new Error("RERUN_OMISSION_FIELD_UNAVAILABLE");
  const field = form.fields.find(entry => entry.key === candidate.targetFieldPath);
  if (field === undefined) throw new Error("RERUN_OMISSION_FIELD_UNAVAILABLE");
  return { ...draft, stepDrafts: { ...draft.stepDrafts, [rowKey]: { ...(draft.stepDrafts[rowKey] ?? initialStepOmissionDraft(form)), [field.key]: factDraft(field, candidate.value) } },
    copiedOmissions: { ...draft.copiedOmissions, [index]: true } };
}

function prefillRow(draft: LaunchDraft, snapshot: RerunValuesSnapshot | null, row: StepRow): LaunchDraft {
  const form = row.form;
  if (snapshot === null || form === undefined || draft.stepDrafts[row.key] !== undefined) return draft;
  const typed = sourceTypedFacts(row, snapshot);
  if (typed !== undefined) {
    const values = Object.fromEntries(form.fields.flatMap(field => field.key in typed ? [[field.key, factDraft(field, typed[field.key])]] : []));
    return { ...draft, stepDrafts: { ...draft.stepDrafts, [row.key]: { ...initialStepOmissionDraft(form), ...values } } };
  }
  let next = draft;
  snapshot.values.forEach((candidate, index) => {
    if (candidate.state === "available" && row.stepKey !== undefined && candidate.targetStepKey === row.stepKey
      && form.fields.some(field => field.key === candidate.targetFieldPath)) next = copyOmittedValue(next, snapshot, { index, rowKey: row.key, form });
  });
  return next;
}

function toggleRetainedRow(draft: LaunchDraft, source: Readonly<{ workflow: RunStartWorkflow; snapshot: RerunValuesSnapshot }>, row: StepRow, next: boolean): LaunchDraft {
  const { workflow, snapshot } = source;
  const retained = retainedRowSteps(row, snapshot);
  if (!retained.length || retained.some(step => !step.repeatable)) return draft;
  const keys = new Set(selectedStepKeys(draft, workflow));
  for (const { key } of retained) if (next) keys.add(key); else keys.delete(key);
  return withSteps(draft, workflow.workflowId, workflow.steps.map(step => step.key).filter(key => keys.has(key)));
}

export function toggleRow(draft: LaunchDraft, source: RowSource, row: StepRow, next: boolean): LaunchDraft {
  const { workflow, snapshot } = source;
  if (snapshot?.retainedSteps !== undefined) return toggleRetainedRow(draft, { workflow, snapshot }, row, next);
  if (row.kind !== "switch") return draft;
  let changed: LaunchDraft;
  if (row.stepKey !== undefined) changed = withSteps(draft, workflow.workflowId, toggleStepSelection(workflow.steps, selectedStepKeys(draft, workflow), row.stepKey, next));
  else {
    const children = childStepViews(startRowsOf(workflow));
    const keys = children.map(({ key }) => key);
    const selected = toggleStepSelection(children, keys.filter(key => !draft.manualRows.includes(key)), row.key, next);
    changed = { ...draft, manualRows: [...draft.manualRows.filter(key => !keys.includes(key)), ...keys.filter(key => !selected.includes(key))] };
  }
  return next ? changed : prefillRow(changed, snapshot, row);
}

export function toggleManual(draft: LaunchDraft, snapshot: RerunValuesSnapshot | null, row: StepRow, next: boolean): LaunchDraft {
  if (row.kind !== "locked-manual") return draft;
  const changed = { ...draft, manualRows: next ? [...new Set([...draft.manualRows, row.key])] : draft.manualRows.filter(key => key !== row.key) };
  return next ? prefillRow(changed, snapshot, row) : changed;
}

export function changeFact(draft: LaunchDraft, snapshot: RerunValuesSnapshot | null, row: StepRow, edit: FactEdit): LaunchDraft {
  const { form, field, next } = edit;
  const copiedOmissions = Object.fromEntries(Object.entries(draft.copiedOmissions).filter(([index]) => {
    const candidate = snapshot?.values[Number(index)];
    return candidate === undefined || candidate.targetStepKey !== row.stepKey || candidate.targetFieldPath !== field;
  }));
  return { ...draft, copiedOmissions, stepDrafts: { ...draft.stepDrafts, [row.key]: { ...(draft.stepDrafts[row.key] ?? initialStepOmissionDraft(form)), [field]: next } } };
}

export function rowInputDriven(workflow: RunStartWorkflow | undefined, typedValues: TypedInputDraft, row: StepRow): boolean {
  const declaration = typedDeclarationOf(workflow);
  const control = row.stepKey === undefined ? undefined : workflow?.steps.find(step => step.key === row.stepKey)?.control;
  return declaration !== undefined && control?.state === "selectable"
    && (declaration.controls.some(field => field.field === control.inputField && field.placement === "input") || !typedControlAvailable(declaration, typedValues, control.inputField));
}
