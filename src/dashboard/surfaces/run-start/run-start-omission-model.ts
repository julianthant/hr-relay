import type { StepOmissionForm } from "../../../models/workflow/step-omission.js";

export type StepOmissionFactDraft = string | boolean;

export type StepOmissionDraft = Readonly<Record<string, StepOmissionFactDraft>>;

export interface StepOmissionStepView {
  readonly key: string;
  readonly label: string;
  readonly control:
    | Readonly<{ state: "selectable"; inputField: string }>
    | Readonly<{ state: "omittable"; form: StepOmissionForm; forces: readonly string[]; stop?: string }>
    | Readonly<{ state: "required"; reason: string }>;
}

export function initialStepOmissionDraft(form: StepOmissionForm): StepOmissionDraft {
  const draft: Record<string, StepOmissionFactDraft> = {};
  for (const field of form.fields) draft[field.key] = field.kind === "boolean" ? false : "";
  return Object.freeze(draft);
}

export function omittedStepViews<T extends StepOmissionStepView>(
  steps: readonly T[],
  selectedStepKeys: readonly string[],
): readonly T[] {
  return steps.filter((step) => step.control.state === "omittable" && !selectedStepKeys.includes(step.key));
}

function doneByHand(step: StepOmissionStepView | undefined): boolean {
  return step?.control.state === "omittable" && step.control.stop === undefined && step.control.form.fields.length === 0;
}

function registerForces(forcedBy: Map<string, string[]>, declared: ReadonlySet<string>, key: string, forces: readonly string[]): void {
  for (const forced of forces) {
    if (!declared.has(forced)) throw new Error(`step "${key}" forces "${forced}", which this workflow does not declare`);
    const owners = forcedBy.get(forced) ?? [];
    owners.push(key);
    forcedBy.set(forced, owners);
  }
}

function cascadeTargets(
  steps: readonly StepOmissionStepView[],
  selectedStepKeys: readonly string[],
): ReadonlyMap<string, readonly string[]> {
  const declared = new Set(steps.map((step) => step.key));
  const forcedBy = new Map<string, string[]>();
  for (const step of omittedStepViews(steps, selectedStepKeys)) {
    if (step.control.state === "omittable") registerForces(forcedBy, declared, step.key, step.control.forces);
  }
  return new Map([...forcedBy].map(([key, owners]) => [key, Object.freeze(owners)]));
}

export function forcedStepOmissions(
  steps: readonly StepOmissionStepView[],
  selectedStepKeys: readonly string[],
): ReadonlyMap<string, readonly string[]> {
  return new Map([...cascadeTargets(steps, selectedStepKeys)].filter(([key]) => !doneByHand(steps.find((step) => step.key === key))));
}

export function handOffStepOmissions(
  steps: readonly StepOmissionStepView[],
  selectedStepKeys: readonly string[],
): ReadonlyMap<string, readonly string[]> {
  return new Map([...cascadeTargets(steps, selectedStepKeys)]
    .filter(([key]) => selectedStepKeys.includes(key) && doneByHand(steps.find((step) => step.key === key))));
}

export function stoppedStepOmissions(
  steps: readonly StepOmissionStepView[],
  selectedStepKeys: readonly string[],
): ReadonlyMap<string, readonly string[]> {
  const stops = new Set(steps.flatMap(step => step.control.state === "omittable" && step.control.stop !== undefined ? [step.key] : []));
  return new Map([...cascadeTargets(steps, selectedStepKeys)].flatMap(([key, owners]) => {
    const stopping = owners.filter(owner => stops.has(owner));
    return stopping.length === 0 ? [] : [[key, stopping] as const];
  }));
}

function includeStep(steps: readonly StepOmissionStepView[], selected: Set<string>, step: StepOmissionStepView): void {
  selected.add(step.key);
  const forces = step.control.state === "omittable" && step.control.stop === undefined ? step.control.forces : [];
  for (const forced of forces) {
    if (!doneByHand(steps.find((candidate) => candidate.key === forced))) selected.add(forced);
  }
}

function dropStillForced(steps: readonly StepOmissionStepView[], selected: Set<string>): void {
  const stillForced = forcedStepOmissions(steps, [...selected]);
  const stopped = stoppedStepOmissions(steps, [...selected]);
  for (const forced of stillForced.keys()) {
    if (!stopped.has(forced)) selected.delete(forced);
  }
}

export function toggleStepSelection(
  steps: readonly StepOmissionStepView[],
  selectedStepKeys: readonly string[],
  key: string,
  next: boolean,
): readonly string[] {
  const step = steps.find((candidate) => candidate.key === key);
  if (step === undefined) throw new Error(`the Steps screen toggled "${key}", which this workflow does not declare`);
  if (step.control.state === "required") return selectedStepKeys;
  if (forcedStepOmissions(steps, selectedStepKeys).has(key)) return selectedStepKeys;
  const selected = new Set(selectedStepKeys);
  if (next) includeStep(steps, selected, step);
  else selected.delete(key);
  dropStillForced(steps, selected);
  return Object.freeze(steps.filter((candidate) => selected.has(candidate.key)).map((candidate) => candidate.key));
}
