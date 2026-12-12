import type { RerunValuesSnapshot } from "../../../models/dashboard/rerun-values.js";
import type { StepOmissionForm } from "../../../models/workflow/step-omission.js";
import { RunList, RunListRow } from "../../ds/primitives/run-list.js";
import { Badge, Switch } from "../../ds/ui.js";
import * as launchDraft from "./run-launch-draft-model.js";
import { StepOmissionFactsForm } from "./run-start-kit.js";
import { forcedStepOmissions, type StepOmissionFactDraft } from "./run-start-omission-model.js";
import type { RunStartWorkflow } from "./run-start.js";
import { childStepViews, includedRowCount, lastIncludedSwitch, retainedRowSteps, rowIncluded, sourceBadge, type OpenStepRow, type ManualRows, type SourceBadge, type StepRow, type StepsFailure } from "./run-steps-model.js";

const SOURCE_LABELS: Readonly<Record<SourceBadge, string>> = {
  completed: "Completed", skipped: "Skipped", failed: "Failed", cancelled: "Cancelled", interrupted: "Interrupted", "not-started": "Not started",
};

export type RunStartStepsView = {
  snapshot: RerunValuesSnapshot | null;
  rows: readonly StepRow[];
  selectedStepKeys: readonly string[];
  manualRows: ManualRows;
  forcedByStep: ReturnType<typeof forcedStepOmissions>;
  handOffByStep: ReturnType<typeof forcedStepOmissions>;
  openRows: readonly OpenStepRow[];
  multiSubject: boolean;
  inputDriven: (row: StepRow) => boolean;
  stepsFailure: StepsFailure | null;
  copiedOmissions: launchDraft.LaunchDraft["copiedOmissions"];
};
type StepsUpdate = (change: (current: launchDraft.LaunchDraft) => launchDraft.LaunchDraft) => void;
type StepsScope = Readonly<{
  view: RunStartStepsView;
  workflow: RunStartWorkflow;
  isRerun: boolean;
  sending: boolean;
  stepLabels: (keys: readonly string[]) => string;
  forcedByChild: ReturnType<typeof forcedStepOmissions>;
  update: StepsUpdate;
}>;
type RowFacts = Readonly<{
  included: boolean;
  retained: ReturnType<typeof retainedRowSteps> | undefined;
  missingPrerequisite: string | undefined;
  forcedBy: readonly string[];
  needs: readonly string[];
  oneSubjectOnly: boolean;
}>;

function rowFactsOf(row: StepRow, { view, forcedByChild }: StepsScope): RowFacts {
  const { snapshot, selectedStepKeys, manualRows, forcedByStep, handOffByStep, multiSubject } = view;
  const included = rowIncluded(row, selectedStepKeys, manualRows, snapshot);
  const retained = snapshot?.retainedSteps === undefined ? undefined : retainedRowSteps(row, snapshot);
  const missingPrerequisite = row.requiresStep !== undefined && !selectedStepKeys.includes(row.requiresStep) ? row.requiresStep : undefined;
  const forced = row.stepKey === undefined ? forcedByChild.get(row.key) : forcedByStep.get(row.stepKey);
  const forcedBy = missingPrerequisite === undefined ? forced ?? [] : [missingPrerequisite];
  const needs = row.stepKey === undefined ? [] : handOffByStep.get(row.stepKey) ?? [];
  const oneSubjectOnly = multiSubject && (row.form?.fields.length ?? 0) > 0 && included;
  return { included, retained, missingPrerequisite, forcedBy, needs, oneSubjectOnly };
}

function stoppedNote(row: StepRow, stop: string): string {
  return row.note === undefined ? stop : `${row.note.replace(/\.?$/u, ".")} ${stop}`;
}

function forcedNote(row: StepRow, facts: RowFacts, scope: StepsScope): string {
  const names = row.child === undefined || facts.missingPrerequisite !== undefined
    ? scope.stepLabels(facts.forcedBy)
    : scope.view.rows.filter(other => facts.forcedBy.includes(other.key)).map(other => other.label).join(", ");
  return `Omitted with ${names}.`;
}

function stepNote(row: StepRow, facts: RowFacts, scope: StepsScope): string | undefined {
  const { included, retained, forcedBy, needs, oneSubjectOnly } = facts;
  if (retained !== undefined) return included ? undefined : "Uses the earlier result.";
  if (forcedBy.length > 0) return forcedNote(row, facts, scope);
  if (needs.length > 0) return `Needs ${scope.stepLabels(needs)}. Turn off if done by hand.`;
  if (oneSubjectOnly) return "One person only.";
  if (!included && row.stop !== undefined) return stoppedNote(row, row.stop);
  const doneByHand = row.stop === undefined && row.form !== undefined && row.form.fields.length === 0;
  return doneByHand && !included ? "Done outside Relay." : row.note;
}

function rowSwitchDisabled(row: StepRow, facts: RowFacts, { view, sending }: StepsScope): boolean {
  const { rows, selectedStepKeys, manualRows, inputDriven } = view;
  return facts.forcedBy.length > 0 || inputDriven(row) || sending || lastIncludedSwitch(row, rows, selectedStepKeys, manualRows) || facts.oneSubjectOnly;
}

function rowCheck(row: StepRow, facts: RowFacts, scope: StepsScope) {
  const { workflow, view: { snapshot }, sending, update } = scope;
  const onChange = (next: boolean) => update(current => launchDraft.toggleRow(current, workflow, snapshot, row, next));
  if (facts.retained !== undefined) {
    return { checked: facts.included, disabled: sending || facts.retained.length === 0 || facts.retained.some(step => !step.repeatable), onChange };
  }
  return row.kind === "switch" ? { checked: facts.included, disabled: rowSwitchDisabled(row, facts, scope), onChange } : undefined;
}

function copiedFields(row: StepRow, { snapshot, copiedOmissions }: RunStartStepsView): ReadonlySet<string> {
  return new Set(Object.keys(copiedOmissions).flatMap(index => {
    const candidate = snapshot?.values[Number(index)];
    return candidate?.targetStepKey !== undefined && candidate.targetStepKey === row.stepKey ? [candidate.targetFieldPath] : [];
  }));
}

function badgeTone(badge: SourceBadge): "success" | "danger" | "neutral" {
  if (badge === "completed") return "success";
  return badge === "failed" ? "danger" : "neutral";
}

function StepOmissionBelow({ row, scope }: { row: StepRow; scope: StepsScope }) {
  const { view, sending, update } = scope;
  const open = view.openRows.find(candidate => candidate.row.key === row.key);
  if (open === undefined) return undefined;
  const failure = view.stepsFailure !== null && view.stepsFailure.rowKey === row.key ? { [view.stepsFailure.fieldKey]: view.stepsFailure.text } : {};
  const onChange = (field: string, next: StepOmissionFactDraft) => update(current => launchDraft.changeFact(current, view.snapshot, row, open.form, field, next));
  return <StepOmissionFactsForm step={row.label} form={open.form} draft={open.draft} errors={failure} copied={copiedFields(row, view)} onChange={onChange} disabled={sending} />;
}

function ManualSwitch({ row, scope }: { row: StepRow; scope: StepsScope }) {
  const { view: { manualRows, multiSubject, snapshot }, sending, update } = scope;
  const manual = manualRows.includes(row.key);
  return <Switch label={<>Enter manually<span className="sr-only"> for {row.label}</span></>} checked={manual} disabled={sending || multiSubject && !manual}
    onCheckedChange={next => update(current => launchDraft.toggleManual(current, snapshot, row, next))} className="!min-h-0 !w-auto !py-0" />;
}

function StepListRow({ row, scope }: { row: StepRow; scope: StepsScope }) {
  const { isRerun, view: { snapshot } } = scope;
  const facts = rowFactsOf(row, scope);
  const check = rowCheck(row, facts, scope);
  const badge = isRerun && snapshot !== null ? sourceBadge(row, snapshot) : undefined;
  return <RunListRow title={row.label} description={stepNote(row, facts, scope)}
    {...(check === undefined ? { locked: true } : { check })}
    below={<StepOmissionBelow row={row} scope={scope} />}>
    {badge !== undefined && <Badge tone={badgeTone(badge)} className="launch-step-status" data-status={badge}>{SOURCE_LABELS[badge]}</Badge>}
    {facts.retained === undefined && row.kind === "locked-manual" && <ManualSwitch row={row} scope={scope} />}
  </RunListRow>;
}

export function RunStartSteps({ view, workflow, isRerun, sending, stepLabel, update }: {
  view: RunStartStepsView;
  workflow: RunStartWorkflow;
  isRerun: boolean;
  sending: boolean;
  stepLabel: (key: string) => string;
  update: StepsUpdate;
}) {
  const { rows, selectedStepKeys, manualRows, snapshot, stepsFailure } = view;
  const stepLabels = (keys: readonly string[]): string => keys.map(key => rows.find(row => row.stepKey === key)?.label ?? stepLabel(key)).join(", ");
  const children = childStepViews(rows);
  const forcedByChild = forcedStepOmissions(children, children.map(({ key }) => key).filter(key => !manualRows.includes(key)));
  const scope: StepsScope = { view, workflow, isRerun, sending, stepLabels, forcedByChild, update };
  return (
    <section aria-labelledby="run-start-steps" className="launch-section">
      <div className="launch-section-head">
        <div><h4 id="run-start-steps">Steps</h4><span>{includedRowCount(rows, selectedStepKeys, manualRows, snapshot)} of {rows.length} included</span></div>
        <p>{isRerun ? "Choose steps. Status shows the earlier result." : "Turn off a step done by hand. Reads take manual values."}</p>
      </div>
      <RunList label="Steps">
        {rows.map(row => <StepListRow key={row.key} row={row} scope={scope} />)}
      </RunList>
      {stepsFailure !== null && stepsFailure.rowKey === "" && <p role="alert" className="text-caption text-ui-danger">{stepsFailure.text}</p>}
    </section>
  );
}
