import { descriptorRuntimeNodes, workflowDelegatedDescriptor, type AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import { workbookStartChildInput } from "../workbooks.js";
import { JsonValueSchema, type JsonValue } from "../../../rules/validation/canonical-json.js";
import { delegatedStepOmissions, planStepOmissions, stepOmissionFactsSchema, typedStepFactsSchema, StepOmissionsSchema, type StartRowKind, type StartRowLockReason, type StartRowMember,
  type StartRowOff, type StartRowTarget, type StepOmissionForm, type StepOmissionInput, type StepOmissions, type StepOmissionSpec } from "../../../models/workflow/step-omission.js";
import { manualKind, delegatedStopStep, stepOmissionGraphView, projectStartSteps } from "./step-projection.js";

export interface StartStepProjection {
  readonly key: string;
  readonly label: string;
  readonly includedByDefault: boolean;
  readonly control:
    | Readonly<{ state: "selectable"; inputField: string; selectedWhen: boolean }>
    | Readonly<{ state: "omittable"; form: StepOmissionForm; forces: readonly string[]; stop?: string }>
    | Readonly<{ state: "required"; reason: string }>;
}

export interface StartRowProjection {
  readonly key: string;
  readonly label: string;
  readonly includedByDefault: boolean;
  readonly kind: StartRowKind;
  readonly off?: StartRowOff;
  readonly stop?: string;
  readonly requiresStep?: string;
  readonly startWithValuesAlone?: true;
  readonly lockReason?: StartRowLockReason;
  readonly members: readonly StartRowMember[];
  readonly target?: StartRowTarget;
  readonly manual?: Readonly<{ form: StepOmissionForm; forces: readonly string[] }>;
  readonly selection?: Readonly<{ inputField: string }>;
}

export class StartStepOmissionRefusedError extends Error {
  readonly code:
    | "selection-required"
    | "unknown-step"
    | "step-not-omittable"
    | "step-not-omitted"
    | "duplicate-step"
    | "facts-missing"
    | "facts-invalid"
    | "cascade-refused"

    | "single-subject-only"

    | "selection-invalid";

  constructor(code: StartStepOmissionRefusedError["code"], message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "StartStepOmissionRefusedError";
    this.code = code;
  }
}

export function resolveStartStepOmissions(
  descriptor: AnyWorkflowDescriptor,
  selectedStepKeys: readonly string[] | undefined,
  stepOmissions: StepOmissions | undefined,
  submission?: JsonValue,
): StepOmissions | undefined {
  if (selectedStepKeys === undefined) {
    if (stepOmissions !== undefined) {
      throw new StartStepOmissionRefusedError(
        "selection-required",
        `${descriptor.id} step omissions require an explicit step selection; none was submitted`,
      );
    }
    return undefined;
  }
  const steps = projectStartSteps(descriptor);
  const { selected, children, submitted, specByStep } = collectOmissions(descriptor, steps, selectedStepKeys, stepOmissions);
  const resolved: (ReturnType<typeof checkedEntry> & { workflow?: string })[] = [];
  for (const step of steps) {
    const spec = specByStep.get(step.key);
    if (spec === undefined) continue;
    const facts = submitted.get(step.key);
    if (facts === undefined) {
      if (step.control.state === "omittable" && !selected.has(step.key)) {
        throw new StartStepOmissionRefusedError(
          "facts-missing",
          `${descriptor.id} start step ${step.key} is omitted and carries no typed facts`,
        );
      }
      continue;
    }
    resolved.push(checkedEntry(descriptor, spec, facts, { submission }));
  }
  if (resolved.length > 0) refuseCascade(descriptor, resolved);
  resolveChildren(descriptor, selected, children, resolved);
  if (resolved.length === 0) return undefined;
  return StepOmissionsSchema.parse(resolved);
}

type ChildEntries = Map<string, Readonly<{ workflow: string; step: string; facts: Record<string, unknown> }>>;

function collectOmissions(descriptor: AnyWorkflowDescriptor, steps: readonly StartStepProjection[], selectedStepKeys: readonly string[], stepOmissions?: StepOmissions) {
  const byKey = new Map(steps.map((step) => [step.key, step]));
  const specByStep = new Map(descriptor.stepOmissions.map((spec) => [spec.step, spec]));
  const selected = new Set(selectedStepKeys);
  const submitted = new Map<string, Record<string, unknown>>();
  const children: ChildEntries = new Map();
  for (const entry of stepOmissions ?? []) {
    if (entry.workflow !== undefined) {
      collectChild(descriptor, children, entry.workflow, entry);
      continue;
    }
    const step = byKey.get(entry.step);
    if (step === undefined) {
      throw new StartStepOmissionRefusedError("unknown-step", `${descriptor.id} has no start step ${entry.step}`);
    }
    const spec = specByStep.get(entry.step);
    if (spec === undefined || step.control.state === "required" && manualKind(descriptor, spec) === "switch") {
      throw new StartStepOmissionRefusedError(
        "step-not-omittable",
        `${descriptor.id} start step ${entry.step} declares no omission; it must run`,
      );
    }
    if (selected.has(entry.step) && manualKind(descriptor, spec) === "switch") {
      throw new StartStepOmissionRefusedError(
        "step-not-omitted",
        `${descriptor.id} start step ${entry.step} is selected to run; it carries no omission facts`,
      );
    }
    if (submitted.has(entry.step)) {
      throw new StartStepOmissionRefusedError(
        "duplicate-step",
        `${descriptor.id} start step ${entry.step} is omitted twice`,
      );
    }
    submitted.set(entry.step, entry.facts);
  }
  return { selected, children, submitted, specByStep };
}

function collectChild(descriptor: AnyWorkflowDescriptor, children: ChildEntries, workflow: string, entry: StepOmissions[number]) {
  if (!descriptor.startRows.some(({ target }) => target?.workflow === workflow && target.step === entry.step)) {
    throw new StartStepOmissionRefusedError("unknown-step", `${descriptor.id} has no start row for ${workflow}/${entry.step}`);
  }
  const key = JSON.stringify([workflow, entry.step]);
  if (children.has(key)) {
    throw new StartStepOmissionRefusedError("duplicate-step", `${descriptor.id} start step ${workflow}/${entry.step} is omitted twice`);
  }
  children.set(key, { workflow, step: entry.step, facts: entry.facts });
}

function resolveChildren(descriptor: AnyWorkflowDescriptor, selected: ReadonlySet<string>, children: ChildEntries,
  resolved: (ReturnType<typeof checkedEntry> & { workflow?: string })[]) {
  const byChild = new Map<string, ReturnType<typeof checkedEntry>[]>();

  for (const row of descriptor.startRows) {
    const workflow = row.target?.workflow;
    if (workflow === undefined || row.target === undefined) continue;
    const entry = children.get(JSON.stringify([workflow, row.target.step]));
    if (entry === undefined) continue;
    const required = delegatedStopStep(descriptor, workflow);
    if (required !== undefined && !selected.has(required)) {
      throw new StartStepOmissionRefusedError("cascade-refused", `${descriptor.id} step "${required}" is off, so ${workflow}/${entry.step} will not run.`);
    }
    const child = workflowDelegatedDescriptor(descriptor, workflow);
    const spec = child.stepOmissions.find(({ step }) => step === entry.step);
    if (spec === undefined) throw new Error(`${descriptor.id} start row ${row.key} targets ${workflow}/${entry.step}, which declares no manual entry`);
    const checked = checkedEntry(child, spec, entry.facts);
    const entries = byChild.get(workflow) ?? [];
    entries.push(checked);
    byChild.set(workflow, entries);
    resolved.push({ workflow, ...checked });
  }
  for (const [workflow, entries] of byChild) refuseCascade(workflowDelegatedDescriptor(descriptor, workflow), entries);
}

function checkedEntry(descriptor: AnyWorkflowDescriptor, spec: StepOmissionSpec, facts: Record<string, unknown>,
  { submission, input }: { submission?: JsonValue; input?: StepOmissionInput } = {}) {
  const step = spec.step;
  const parsed = typedStepFactsSchema(spec.form, input).safeParse(facts);

  const issues = parsed.success
    ? (spec.refine?.(parsed.data, submission) ?? []).map(({ field }) => field)
    : parsed.error.issues.map((issue) => issue.path.map(String).join(".") || "(form)");
  if (issues.length > 0) {
    const reason = input !== undefined && !parsed.success ? parsed.error.issues[0]?.message : undefined;
    throw new StartStepOmissionRefusedError(
      "facts-invalid",
      `${descriptor.id} start step ${step} omission facts are invalid at: ${[...new Set(issues)].join(", ")}${reason === undefined ? "" : ` (${reason})`}`,
      parsed.success ? undefined : { cause: parsed.error },
    );
  }
  return {
    step,
    facts: parsed.data ?? {},
    labels: Object.fromEntries(spec.form.fields.map((field) => [field.key, field.label])),
  };
}

export function assertStartStepOmissionInputs(descriptor: AnyWorkflowDescriptor, omissions: StepOmissions | undefined, canonicalInput: unknown): void {
  for (const workflow of new Set(omissions?.flatMap(entry => entry.workflow === undefined ? [] : [entry.workflow]))) {
    const child = workflowDelegatedDescriptor(descriptor, workflow);
    if (!child.stepOmissions.some(spec => spec.bindInput !== undefined)) continue;
    const bound = bindSingleStartChild(descriptor, workflow, canonicalInput);
    for (const entry of delegatedStepOmissions(omissions, workflow) ?? []) {
      const spec = child.stepOmissions.find(({ step }) => step === entry.step);
      if (spec === undefined) throw new Error(`${child.id} declares no typed values for ${entry.step}`);
      checkedEntry(child, spec, entry.facts, { submission: bound });
    }
  }
  for (const entry of omissions ?? []) {
    if (entry.workflow !== undefined) continue;
    const spec = descriptor.stepOmissions.find(({ step }) => step === entry.step);
    if (spec?.form.fields.some(field => field.kind === "text" && field.format !== undefined)) {
      checkedEntry(descriptor, spec, entry.facts, { input: { canonicalInput } });
    }
  }
}

export function bindSingleStartChild(descriptor: AnyWorkflowDescriptor, workflow: string, canonicalInput: unknown): JsonValue {
  const delegates = descriptorRuntimeNodes(descriptor).filter(node => node.kind === "child-run" && node.target.id === workflow);
  const [node] = delegates;
  if (delegates.length !== 1 || node?.kind !== "child-run") {
    throw new Error(`${descriptor.id} needs one initial delegation to bind typed ${workflow} input`);
  }
  const beforeRosterChoice = workbookStartChildInput(descriptor.canonicalInput, node.target.input, canonicalInput);
  if (beforeRosterChoice !== undefined) return JsonValueSchema.parse(beforeRosterChoice);
  if (node.dependsOn.length !== 0) throw new Error(`${descriptor.id} needs one initial delegation to bind typed ${workflow} input`);
  const input = node.bind({ input: JsonValueSchema.parse(canonicalInput), outputs: {} });
  if (node.cardinality === "one") return JsonValueSchema.parse(input);
  if (!Array.isArray(input) || input.length !== 1) {
    throw new StartStepOmissionRefusedError("single-subject-only", `Start with one document to enter typed ${workflow} values.`);
  }
  return JsonValueSchema.parse(input[0]);
}

function refuseCascade(descriptor: AnyWorkflowDescriptor, entries: StepOmissions | readonly ReturnType<typeof checkedEntry>[]): void {
  const plan = planStepOmissions(stepOmissionGraphView(descriptor), StepOmissionsSchema.parse(entries));
  if (plan.refusals.length > 0) {
    throw new StartStepOmissionRefusedError(
      "cascade-refused",
      `${descriptor.id} refuses this omission: `
      + plan.refusals.map((refusal) => `[${refusal.code}]: ${refusal.message}`).join("; "),
    );
  }
}

export function applyStartStepSelection(
  descriptor: AnyWorkflowDescriptor,
  rawInput: JsonValue,
  selectedStepKeys: readonly string[] | undefined,
  stepOmissions?: StepOmissions,
): JsonValue {
  if (selectedStepKeys === undefined) return rawInput;
  const steps = projectStartSteps(descriptor);
  const selected = selectedSteps(descriptor, steps, selectedStepKeys);
  if (rawInput === null || Array.isArray(rawInput) || typeof rawInput !== "object") {
    throw new StartStepOmissionRefusedError("selection-invalid", `${descriptor.id} step customization requires an object submission`);
  }
  const typed = new Set((stepOmissions ?? []).filter((entry) => entry.workflow === undefined).map(({ step }) => step));
  const customized: Record<string, JsonValue> = {};
  for (const [key, value] of Object.entries(rawInput)) customized[key] = value;
  for (const step of steps) {
    if (step.control.state !== "selectable") continue;
    customized[step.control.inputField] = selected.has(step.key) || typed.has(step.key)
      ? step.control.selectedWhen
      : !step.control.selectedWhen;
  }
  return applyStepOmissionInputs(descriptor, JsonValueSchema.parse(customized), stepOmissions);
}

function selectedSteps(descriptor: AnyWorkflowDescriptor, steps: readonly StartStepProjection[], selectedStepKeys: readonly string[]) {
  const known = new Set(steps.map(({ key }) => key));
  const selected = new Set(selectedStepKeys);
  if (selected.size !== selectedStepKeys.length) {
    throw new StartStepOmissionRefusedError("selection-invalid", `${descriptor.id} start step selection repeats a step key`);
  }
  for (const key of selected) {
    if (!known.has(key)) throw new StartStepOmissionRefusedError("selection-invalid", `${descriptor.id} has no start step ${key}`);
  }
  for (const step of steps) {
    if (step.control.state === "required" && !selected.has(step.key)) {
      throw new StartStepOmissionRefusedError("selection-invalid", `${descriptor.id} start step ${step.key} is required and cannot be omitted`);
    }
  }
  return selected;
}

export function applyStepOmissionInputs(descriptor: AnyWorkflowDescriptor, input: JsonValue, omissions?: StepOmissions): JsonValue {
  let bound = input;
  for (const spec of descriptor.stepOmissions) {
    const entry = omissions?.find(({ workflow, step }) => workflow === undefined && step === spec.step);
    if (entry === undefined || spec.bindInput === undefined) continue;
    try {
      bound = spec.bindInput(bound, stepOmissionFactsSchema(spec.form).parse(entry.facts));
    } catch {
      throw new StartStepOmissionRefusedError("facts-invalid", `${descriptor.id} start step ${spec.step} cannot bind its typed values to the input`);
    }
  }
  return bound;
}

export { projectStartSteps, projectStartRows, stepOmissionGraphView, startStepWireControl, startRowWire } from "./step-projection.js";
