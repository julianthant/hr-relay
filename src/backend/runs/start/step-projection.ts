import { descriptorRuntimeNodes, workflowDelegatedDescriptor, type AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import type { WorkflowStartWire } from "../../../models/dashboard/bootstrap.js";
import { stepOmissionCascade, type StartRowKind, type StartRowLockReason, type StartRowMember, type StartRowOff, type StartRowTarget, type StepOmissionForm, type StepOmissionGraphView, type StepOmissionSpec } from "../../../models/workflow/step-omission.js";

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

const REQUIRED_REASON = "This workflow requires every node in this step.";

export function manualKind(descriptor: AnyWorkflowDescriptor, spec: StepOmissionSpec): "switch" | "locked-manual" {
  if (spec.off !== undefined) return "switch";
  const step = descriptor.timeline.find(({ key }) => key === spec.step);
  if (step === undefined) throw new Error(`${descriptor.id} manual entry names step ${spec.step}, which is not on its timeline`);
  const replaced = new Set([...Object.keys(spec.produces), ...spec.skips ?? []]);
  return step.nodes.every(({ id }) => replaced.has(String(id))) ? "switch" : "locked-manual";
}

export function stepOmissionGraphView(descriptor: AnyWorkflowDescriptor): StepOmissionGraphView {
  return {
    nodes: descriptorRuntimeNodes(descriptor).map((node) => ({
      id: String(node.id),
      kind: node.kind,
      dependsOn: node.dependsOn.map(String),
    })),
    timeline: descriptor.timeline,
    stepOmissions: descriptor.stepOmissions,
  };
}

export function projectStartSteps(descriptor: AnyWorkflowDescriptor): readonly StartStepProjection[] {
  const nodes = new Map(descriptorRuntimeNodes(descriptor).map((node) => [String(node.id), node]));
  const constants = descriptor.surfaces.inputRun?.parser.constants ?? [];
  const specByStep = new Map(descriptor.stepOmissions.map((spec) => [spec.step, spec]));
  const cascade = stepOmissionCascade(stepOmissionGraphView(descriptor));
  const timelineOrder = descriptor.timeline.map((step) => String(step.key));
  const labelOf = (key: string): string => {
    const step = descriptor.timeline.find((entry) => String(entry.key) === key);
    if (step === undefined) {
      throw new Error(`${descriptor.id} omission cascade names step ${key}, which is not on its timeline`);
    }
    return step.label;
  };
  return Object.freeze(descriptor.timeline.map((step): StartStepProjection => {
    const key = String(step.key);
    const selectable = stepSelection(descriptor, step, nodes, constants);
    const spec = specByStep.get(key);
    if (spec !== undefined && selectable === undefined && manualKind(descriptor, spec) === "locked-manual") {
      return Object.freeze({
        key, label: step.label, includedByDefault: true,
        control: Object.freeze({ state: "required" as const, reason: REQUIRED_REASON }),
      });
    }
    if (spec !== undefined && selectable === undefined) {
      const row = cascade.get(key);
      if (row === undefined) throw new Error(`${descriptor.id} start step ${key} declares an omission with no cascade row`);
      const forces = Object.freeze(timelineOrder.filter((other) => row.forces.includes(other)));
      return Object.freeze(row.state === "omittable"
        ? {
          key, label: step.label, includedByDefault: true,
          control: Object.freeze({ state: "omittable" as const, form: spec.form, forces, ...(spec.stop === undefined ? {} : { stop: spec.stop }) }),
        }
        : {
          key, label: step.label, includedByDefault: true,
          control: Object.freeze({
            state: "required" as const,
            reason: row.by === key
              ? "A gate in this step reads what omitting it would leave unread, so this step must run."
              : `Omitting this step would also require omitting "${labelOf(row.by)}", which must run.`,
          }),
        });
    }
    return selectableStep(step, selectable, constants);
  }));
}

type TimelineStep = AnyWorkflowDescriptor["timeline"][number];
type Defaults = NonNullable<AnyWorkflowDescriptor["surfaces"]["inputRun"]>["parser"]["constants"];

function stepSelection(descriptor: AnyWorkflowDescriptor, step: TimelineStep,
  nodes: ReadonlyMap<string, ReturnType<typeof descriptorRuntimeNodes>[number]>, constants: NonNullable<Defaults>) {
  const key = String(step.key);
  const members = step.nodes.map(({ id }) => {
    const node = nodes.get(String(id));
    if (node === undefined) throw new Error(`${descriptor.id} start step ${key} names missing node ${String(id)}`);
    return node;
  });
  const inferredSelection = inferSelection(members);
  const selectable = step.selection ?? inferredSelection;
  if (step.selection !== undefined) {
    const constant = constants.find(constant => constant.field === step.selection?.inputField);
    if (constant?.value.kind !== "boolean") throw new Error(`${descriptor.id} start step ${key} selection has no boolean default`);
    if (inferredSelection !== undefined && JSON.stringify(inferredSelection) !== JSON.stringify(step.selection)) throw new Error(`${descriptor.id} start step ${key} contradicts its input condition`);
  }
  return selectable;
}

function inferSelection(members: ReturnType<typeof descriptorRuntimeNodes>) {
  const first = members[0];
  const condition = first?.kind === "task" ? first.when : undefined;
  const sameCondition = condition !== undefined
    && members.every((node) => node.kind === "task" && JSON.stringify(node.when) === JSON.stringify(condition));
  const inferredSelection = sameCondition
    && (condition.kind === "is-true" || condition.kind === "is-false")
    && condition.of.from === "input"
    && !String(condition.of.path).includes(".")
    ? { inputField: String(condition.of.path), selectedWhen: condition.kind === "is-true" }
    : undefined;
  return inferredSelection;
}

function selectableStep(step: TimelineStep, selectable: ReturnType<typeof stepSelection>, constants: NonNullable<Defaults>): StartStepProjection {
  const key = String(step.key);
  if (selectable !== undefined) {
    const declared = constants.find((entry) => String(entry.field) === selectable.inputField)?.value;
    if (declared?.kind === "boolean") {
      return Object.freeze({
        key, label: step.label,
        includedByDefault: declared.value === selectable.selectedWhen,
        control: Object.freeze({ state: "selectable" as const, ...selectable }),
      });
    }
  }
  return Object.freeze({
    key, label: step.label, includedByDefault: true,
    control: Object.freeze({ state: "required" as const, reason: REQUIRED_REASON }),
  });
}

export function projectStartRows(descriptor: AnyWorkflowDescriptor): readonly StartRowProjection[] {
  const views = new Map<string | undefined, ReturnType<typeof rowView>>();
  const viewOf = (workflow: string | undefined) => {
    const known = views.get(workflow);
    if (known !== undefined) return known;
    const view = rowView(workflow === undefined ? descriptor : workflowDelegatedDescriptor(descriptor, workflow));
    views.set(workflow, view);
    return view;
  };
  return Object.freeze(descriptor.startRows.map(row => projectRow(descriptor, row, viewOf)));
}

type ViewOf = (workflow: string | undefined) => ReturnType<typeof rowView>;

function lockReason(members: readonly StartRowMember[], viewOf: ViewOf): StartRowLockReason | undefined {
  const declared = members.map(({ workflow, step }) => viewOf(workflow).lockOf.get(step)).find((reason) => reason !== undefined);
  if (declared !== undefined) return declared;
  const shown = members.flatMap((member) => {
    const view = viewOf(member.workflow);
    const step = view.descriptor.timeline.find(({ key }) => key === member.step);
    if (step === undefined) throw new Error(`${view.descriptor.id} start row names step ${member.step}, which is not on its timeline`);
    return (member.nodes ?? step.nodes.map(({ id }) => String(id))).map((id) => {
      const node = view.nodes.get(id);
      if (node === undefined) throw new Error(`${view.descriptor.id} start row names missing node ${id}`);
      return { node, view, ownStartOnly: view.specByStep.get(member.step)?.ownStartOnly === true };
    });
  });
  if (shown.some(({ node }) => node.kind === "transaction" || node.kind === "task" && node.dryRun === "stop-before-publish")) return "form-action";
  if (shown.some(({ node, view, ownStartOnly }) => ownStartOnly && node.kind === "task"
    && [...view.nodes.values()].some(other => other.kind === "transaction" && other.dependsOn.includes(node.id)))) return "bound-read";
  if (shown.some(({ node }) => node.kind === "gate")) return "approval";
  return undefined;
}

function projectRow(descriptor: AnyWorkflowDescriptor, row: AnyWorkflowDescriptor["startRows"][number], viewOf: ViewOf): StartRowProjection {
  const view = row.target === undefined ? undefined : viewOf(row.target.workflow);
  const step = row.target === undefined ? undefined : view?.steps.get(row.target.step);
  const spec = row.target === undefined ? undefined : view?.specByStep.get(row.target.step);
  const requiresStep = row.target?.workflow === undefined ? undefined : delegatedStopStep(descriptor, row.target.workflow);
  const kind = rowKind(step, view, spec);
  const reason = kind === "switch" ? undefined : lockReason(row.members, viewOf);
  const forces = step?.control.state === "omittable" ? step.control.forces : Object.freeze([]);
  checkChildTarget(descriptor, row, step, { kind, forces });
  return rowProjection(row, { step, kind, spec, reason, requiresStep, forces, alone: descriptor.timeline.length === 1 });
}

type Row = AnyWorkflowDescriptor["startRows"][number];
type View = ReturnType<typeof rowView>;

function rowKind(step: StartStepProjection | undefined, view: View | undefined, spec: StepOmissionSpec | undefined) {
  const kind: StartRowKind = step === undefined || view === undefined ? "locked"
    : step.control.state === "selectable" || step.control.state === "omittable" ? "switch"
      : spec !== undefined && manualKind(view.descriptor, spec) === "locked-manual" ? "locked-manual" : "locked";
  return kind;
}

function checkChildTarget(descriptor: AnyWorkflowDescriptor, row: Row, step: StartStepProjection | undefined,
  { kind, forces }: { kind: StartRowKind; forces: readonly string[] }) {
  const target = row.target;
  if (target?.workflow !== undefined && (step?.control.state === "selectable" || kind === "locked" || forces.some(forced =>
    !descriptor.startRows.some(other => other.target?.workflow === target.workflow && other.target?.step === forced)))) {
    throw new Error(`${descriptor.id} start row ${row.key} targets child step ${target.workflow}/${target.step}, which only its own typed values can switch`);
  }
}

function rowProjection(row: Row, { step, kind, spec, reason, requiresStep, forces, alone }: {
  step?: StartStepProjection; kind: StartRowKind; spec?: StepOmissionSpec; reason?: StartRowLockReason;
  requiresStep?: string; forces: readonly string[]; alone: boolean;
}): StartRowProjection {
  const startWithValuesAlone = () => kind === "switch" && row.target?.workflow === undefined && alone && spec !== undefined
    && (spec.bindInput !== undefined || spec.off === "values" && Object.keys(spec.produces).length > 0);
  const controls = () => ({
    ...(spec === undefined || kind === "locked" ? {} : { manual: Object.freeze({ form: spec.form, forces }) }),
    ...(step?.control.state === "selectable" ? { selection: Object.freeze({ inputField: step.control.inputField }) } : {}),
  });
  return Object.freeze({
    key: row.key,
    label: row.label,
    includedByDefault: step?.includedByDefault ?? true,
    kind,
    ...(kind === "switch" && spec?.off !== undefined ? { off: spec.off } : {}),
    ...(spec?.stop === undefined ? {} : { stop: spec.stop }),
    ...(requiresStep === undefined ? {} : { requiresStep }),
    ...(startWithValuesAlone() ? { startWithValuesAlone: true as const } : {}),
    ...(reason === undefined ? {} : { lockReason: reason }),
    members: row.members,
    ...(row.target === undefined ? {} : { target: row.target }),
    ...controls(),
  });
}

export function delegatedStopStep(descriptor: AnyWorkflowDescriptor, workflow: string): string | undefined {
  const delegates = descriptorRuntimeNodes(descriptor).filter(node => node.kind === "child-run" && node.target.id === workflow);
  const stop = descriptor.stepOmissions.find(spec => spec.stop !== undefined && delegates.length > 0
    && delegates.every(node => spec.skips?.includes(node.id) === true));
  return stop?.step;
}

function rowView(descriptor: AnyWorkflowDescriptor) {
  return {
    descriptor,
    steps: new Map(projectStartSteps(descriptor).map((step) => [step.key, step])),
    specByStep: new Map(descriptor.stepOmissions.map((spec) => [spec.step, spec])),
    nodes: new Map(descriptorRuntimeNodes(descriptor).map((node) => [String(node.id), node])),
    lockOf: new Map(descriptor.stepLocks.map(({ step, reason }) => [step, reason])),
  };
}

export function startStepWireControl(
  control: StartStepProjection["control"],
): WorkflowStartWire["steps"][number]["control"] {
  switch (control.state) {
    case "selectable": return { state: "selectable", inputField: control.inputField };
    case "omittable": return { state: "omittable", form: control.form, forces: [...control.forces], ...(control.stop === undefined ? {} : { stop: control.stop }) };
    case "required": return { state: "required", reason: control.reason };
  }
}

export function startRowWire(row: StartRowProjection): NonNullable<WorkflowStartWire["rows"]>[number] {
  return {
    key: row.key, label: row.label, includedByDefault: row.includedByDefault, kind: row.kind,
    ...(row.off === undefined ? {} : { off: row.off }),
    ...(row.stop === undefined ? {} : { stop: row.stop }),
    ...(row.requiresStep === undefined ? {} : { requiresStep: row.requiresStep }),
    ...(row.startWithValuesAlone === undefined ? {} : { startWithValuesAlone: row.startWithValuesAlone }),
    ...(row.lockReason === undefined ? {} : { lockReason: row.lockReason }),
    members: row.members.map((member) => ({ ...member, ...(member.nodes === undefined ? {} : { nodes: [...member.nodes] }) })),
    ...(row.target === undefined ? {} : { target: { ...row.target } }),
    ...(row.manual === undefined ? {} : { manual: { form: row.manual.form, forces: [...row.manual.forces] } }),
    ...(row.selection === undefined ? {} : { selection: { ...row.selection } }),
  };
}
