import type { ReactNode } from "react";
import type { RerunValuesSnapshot } from "../../../models/dashboard/rerun-values.js";
import { RunList, RunListRow } from "../../ds/primitives/run-list.js";
import { Badge, Switch, Tooltip } from "../../ds/ui.js";
import type * as launchDraft from "./run-launch-draft-model.js";
import * as launchRows from "./run-launch-draft-rows.js";
import { StepOmissionFactsForm } from "./run-start-kit.js";
import { forcedStepOmissions, type StepOmissionFactDraft } from "./run-start-omission-model.js";
import type { RunStartWorkflow } from "./run-start.js";
import { LOCK_REASON } from "./run-steps-rows.js";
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
  omittedNote: string | undefined;
  oneSubjectOnly: boolean;
}>;

function omittedNoteOf({ requiresStep, stepKey, key, child }: StepRow, { view: { rows, selectedStepKeys, forcedByStep }, forcedByChild, stepLabels }: StepsScope): string | undefined {
  if (requiresStep !== undefined && !selectedStepKeys.includes(requiresStep)) return `Omitted with ${stepLabels([requiresStep])}.`;
  const forced = (stepKey === undefined ? forcedByChild.get(key) : forcedByStep.get(stepKey)) ?? [];
  if (forced.length === 0) return undefined;
  return `Omitted with ${child === undefined ? stepLabels(forced) : rows.filter(other => forced.includes(other.key)).map(other => other.label).join(", ")}.`;
}

function rowFactsOf(row: StepRow, scope: StepsScope): RowFacts {
  const { snapshot, selectedStepKeys, manualRows, multiSubject } = scope.view;
  const included = rowIncluded(row, selectedStepKeys, manualRows, snapshot);
  return { included, retained: snapshot?.retainedSteps === undefined ? undefined : retainedRowSteps(row, snapshot), omittedNote: omittedNoteOf(row, scope),
    oneSubjectOnly: multiSubject && (row.form?.fields.length ?? 0) > 0 && included };
}

function stoppedNote(row: StepRow, stop: string): string {
  return row.note === undefined ? stop : `${row.note.replace(/\.?$/u, ".")} ${stop}`;
}

function stepNote(row: StepRow, { included, retained, omittedNote, oneSubjectOnly }: RowFacts, { view, stepLabels }: StepsScope): string | undefined {
  if (retained !== undefined) return included ? undefined : "Uses the earlier result.";
  if (omittedNote !== undefined) return omittedNote;
  const needs = row.stepKey === undefined ? [] : view.handOffByStep.get(row.stepKey) ?? [];
  if (needs.length > 0) return `Needs ${stepLabels(needs)}. Turn off if done by hand.`;
  if (oneSubjectOnly) return "One person only.";
  if (included) return row.note;
  if (row.stop !== undefined) return stoppedNote(row, row.stop);
  return row.form?.fields.length === 0 ? "Done outside Relay." : row.note;
}

function rowDescription(row: StepRow, note: string | undefined): ReactNode {
  const reason = row.lockReason === undefined ? undefined : LOCK_REASON[row.lockReason];
  if (reason === undefined || note !== row.note) return note;
  return <Tooltip content={reason} variant="wrap"><span>{note}<span className="sr-only">: {reason}</span></span></Tooltip>;
}

function rowSwitchDisabled(row: StepRow, facts: RowFacts, { view, sending }: StepsScope): boolean {
  const { rows, selectedStepKeys, manualRows, inputDriven } = view;
  return facts.omittedNote !== undefined || inputDriven(row) || sending || lastIncludedSwitch(row, rows, selectedStepKeys, manualRows) || facts.oneSubjectOnly;
}

function rowCheck(row: StepRow, facts: RowFacts, scope: StepsScope) {
  const { included: checked, retained } = facts;
  if (retained === undefined && row.kind !== "switch") return undefined;
  return {
    checked,
    disabled: retained === undefined ? rowSwitchDisabled(row, facts, scope) : scope.sending || retained.length === 0 || retained.some(step => !step.repeatable),
    onChange: (next: boolean) => scope.update(current => launchRows.toggleRow(current, { workflow: scope.workflow, snapshot: scope.view.snapshot }, row, next)),
  };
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

function stepOmissionBelow(row: StepRow, { view, sending, update }: StepsScope) {
  const open = view.openRows.find(candidate => candidate.row.key === row.key);
  if (open === undefined) return undefined;
  const failure = view.stepsFailure !== null && view.stepsFailure.rowKey === row.key ? { [view.stepsFailure.fieldKey]: view.stepsFailure.text } : {};
  const onChange = (field: string, next: StepOmissionFactDraft) => update(current => launchRows.changeFact(current, view.snapshot, row, { form: open.form, field, next }));
  return <StepOmissionFactsForm step={row.label} form={open.form} draft={open.draft} errors={failure} copied={copiedFields(row, view)} onChange={onChange} disabled={sending} />;
}

function ManualSwitch({ row, scope }: { row: StepRow; scope: StepsScope }) {
  const { view: { manualRows, multiSubject, snapshot }, sending, update } = scope;
  const manual = manualRows.includes(row.key);
  return <Switch label={<>Enter manually<span className="sr-only"> for {row.label}</span></>} checked={manual} disabled={sending || multiSubject && !manual}
    onCheckedChange={next => update(current => launchRows.toggleManual(current, snapshot, row, next))} className="!min-h-0 !w-auto !py-0" />;
}

function StepListRow({ row, scope }: { row: StepRow; scope: StepsScope }) {
  const { isRerun, view: { snapshot } } = scope;
  const facts = rowFactsOf(row, scope);
  const check = rowCheck(row, facts, scope);
  const badge = isRerun && snapshot !== null ? sourceBadge(row, snapshot) : undefined;
  return <RunListRow title={row.label} description={rowDescription(row, stepNote(row, facts, scope))}
    {...(check === undefined ? { locked: true } : { check })}
    below={stepOmissionBelow(row, scope)}>
    {badge !== undefined && <Badge tone={badgeTone(badge)} className="launch-step-status" data-status={badge}>{SOURCE_LABELS[badge]}</Badge>}
    {facts.retained === undefined && row.kind === "locked-manual" && <ManualSwitch row={row} scope={scope} />}
  </RunListRow>;
}

export function RunStartSteps(props: Omit<StepsScope, "stepLabels" | "forcedByChild"> & { stepLabel: (key: string) => string }) {
  const { view, isRerun, stepLabel } = props;
  const { rows, selectedStepKeys, manualRows, snapshot, stepsFailure } = view;
  const stepLabels = (keys: readonly string[]): string => keys.map(key => rows.find(row => row.stepKey === key)?.label ?? stepLabel(key)).join(", ");
  const children = childStepViews(rows);
  const forcedByChild = forcedStepOmissions(children, children.map(({ key }) => key).filter(key => !manualRows.includes(key)));
  const scope: StepsScope = { ...props, stepLabels, forcedByChild };
  return (
    <section aria-labelledby="run-start-steps" className="launch-section">
      <div className="launch-section-head">
        <div><h4 id="run-start-steps">Steps</h4><span>{includedRowCount(rows, selectedStepKeys, manualRows, snapshot)} of {rows.length} included</span></div>
        <p>{isRerun ? "Status is from the earlier run." : "Turn off steps done by hand."}</p>
      </div>
      <RunList label="Steps">
        {rows.map(row => <StepListRow key={row.key} row={row} scope={scope} />)}
      </RunList>
      {stepsFailure !== null && stepsFailure.rowKey === "" && <p role="alert" className="text-caption text-ui-danger">{stepsFailure.text}</p>}
    </section>
  );
}
