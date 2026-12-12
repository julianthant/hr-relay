import type { ExplorerReviewSpec } from "../../../models/dashboard/explorer-review-spec.js";
import type { NodeCondition } from "../../../models/workflow/node-condition.js";
import { contractSchemaLeaves, contractSchemaLeavesForModes } from "../../../models/validation/contract-boundary.js";
import { workflowDryRunSupport } from "../../../workflow-kit/workflow.js";
import type { ExplorerModuleView } from "./explorer.js";
import { both, gated, DRY_RUN, type When, type Choices } from "./explorer-review-gates.js";

type Spec = ExplorerReviewSpec;
type Option = Spec["options"][number];
type RunOptions = {
  options: Option[]; choices: Choices;
  conditionGate(condition: NodeCondition | undefined): When | undefined;
  inputGate(path: string): When | undefined;
  selectionGate(field: string, selectedWhen: boolean): When | undefined;
};

const ON_OFF = [{ value: "true", label: "On" }, { value: "false", label: "Off" }];
type OptionState = {
  add: (option: Omit<Option, "when">, when: When | undefined) => void;
  choices: Choices;
  gates: Map<string, When | undefined>;
  emitted: Map<string, { option: string; value: string }>;
};
type Descriptor = ExplorerModuleView["descriptor"];
type Typed = NonNullable<NonNullable<Descriptor["surfaces"]["inputRun"]>["typedInput"]>;

function addControls(descriptor: Descriptor, typed: Typed, state: OptionState,
  mode: { modeOption: string | undefined; modeGate: (modes: readonly string[]) => When | undefined }) {
  const { choices, gates, add } = state;
  const { modeOption, modeGate } = mode;
  for (const control of typed.controls) {
    if (control.placement === "hidden" || "kind" in control) continue;
    const leaves = typed.submitsMode === false ? contractSchemaLeaves(descriptor.input)
      : contractSchemaLeavesForModes(descriptor.input, typed.modeField, control.modes);
    const leaf = leaves.find(candidate => candidate.path === control.field);
    if (leaf === undefined) throw new Error(`workflow ${descriptor.id} review control names unknown input field ${control.field}`);
    const offered = leaf.kind === "boolean" ? ON_OFF : leaf.options?.map(value => ({ value, label: value }));
    if (offered === undefined) continue;
    const initial = initialValue(typed, modeOption, control, offered[0]?.value ?? "");
    add({ id: control.field, label: control.label, choices: offered, initial },
      both(choices, modeGate(control.modes), ...control.requires.map(field => both(choices, [{ [field]: ["true"] }], gates.get(field)))));
  }
}

function initialValue(typed: Typed, modeOption: string | undefined, control: { field: string; modes: readonly string[] }, first: string) {
  const defaults = new Map(typed.modes.filter(mode => control.modes.includes(mode.value)).flatMap(mode => {
    const declared = mode.defaults.find(field => field.field === control.field)?.value;
    const value = declared === undefined ? undefined : declared.kind === "boolean" ? String(declared.value) : declared.kind === "text" ? declared.text : undefined;
    return value === undefined ? [] : [[mode.value, value] as const];
  }));
  const initialMode = typed.initialMode ?? typed.modes[0]?.value;
  const distinct = new Set(defaults.values());
  return distinct.size <= 1 || modeOption === undefined ? [...distinct][0] ?? first
    : { by: modeOption, values: Object.fromEntries(defaults), otherwise: (initialMode === undefined ? undefined : defaults.get(initialMode)) ?? first };
}

function addModes(descriptor: Descriptor, typed: Typed, state: OptionState, inputLabels: Map<string, string>) {
  const { add, emitted } = state;
  const modeOption = typed.submitsMode !== false && typed.modes.length > 1 ? typed.modeField : undefined;
  if (modeOption !== undefined) add({ id: modeOption, label: typed.modeLabel, choices: typed.modes.map(mode => ({ value: mode.value, label: mode.label })),
    initial: typed.initialMode ?? typed.modes[0]?.value ?? "" }, undefined);
  const modeGate = (modes: readonly string[]): When | undefined =>
    modeOption === undefined || typed.modes.every(mode => modes.includes(mode.value)) ? undefined : [{ [modeOption]: modes }];
  for (const mode of typed.modes) {
    if (mode.parser.kind !== "entries") continue;
    const fields = [...new Set(mode.parser.spec.rules.map(rule => rule.emit))];
    if (fields.length < 2) continue;
    const id = `${mode.value}-by`;
    add({ id, label: `${mode.label} by`, choices: fields.map(field => {
      const label = inputLabels.get(field);
      if (label === undefined) throw new Error(`workflow ${descriptor.id} option ${id} has no review row that reads input field ${field}`);
      return { value: field, label };
    }), initial: mode.parser.spec.rules.find(rule => rule.when.kind === "otherwise")?.emit ?? fields[0] ?? "" }, modeGate([mode.value]));
    for (const field of fields) emitted.set(field, { option: id, value: field });
  }
  addControls(descriptor, typed, state, { modeOption, modeGate });
}

function addInherited(module: ExplorerModuleView, modules: readonly ExplorerModuleView[], ancestry: readonly string[], add: OptionState["add"]) {
  const { descriptor } = module;
  for (const source of (module.definition?.steps ?? []).flatMap(([group]) => group.review?.optionsFrom ?? [])) {
    const parent = modules.find(candidate => candidate.descriptor.id === source.workflowId);
    if (parent === undefined) throw new Error(`workflow ${descriptor.id} review option source ${source.workflowId} is absent from the catalog`);
    const inherited = runOptions(parent, modules, [...ancestry, descriptor.id]);
    for (const field of source.fields) {
      const option = inherited.options.find(candidate => candidate.id === field);
      if (option === undefined) throw new Error(`workflow ${descriptor.id} inherits unknown review option ${source.workflowId}/${field}`);
      add(option, option.when);
    }
  }
}

function addUploadOptions(descriptor: Descriptor, add: OptionState["add"]) {
  for (const field of descriptor.surfaces.uploadRun?.fields ?? []) {
    if (field.kind === "text") continue;
    if (field.kind === "boolean") {
      add({ id: field.field, label: field.label, choices: ON_OFF, initial: String(field.initial) }, undefined);
    } else {
      if (field.options.some(option => option.value === "unselected")) throw new Error(`workflow ${descriptor.id} upload option ${field.field} uses reserved unselected value`);
      add({ id: field.field, label: field.label, choices: [{ value: "unselected", label: "Choose…" }, ...field.options], initial: "unselected" }, undefined);
    }
  }
}

function optionGates({ choices, gates, emitted }: OptionState) {
  const presenceGate = (path: string, present: boolean) => {
    const emit = emitted.get(path);
    if (emit === undefined) return undefined;
    const all = choices.get(emit.option) ?? [];
    return both(choices, [{ [emit.option]: present ? [emit.value] : all.filter(value => value !== emit.value) }], gates.get(emit.option));
  };
  const conditionGate = (condition: NodeCondition | undefined): When | undefined => {
    if (condition?.of.from !== "input") return undefined;
    const path = String(condition.of.path);
    const values = choices.get(path);
    const option = (picked: readonly string[]) => values === undefined ? undefined : both(choices, [{ [path]: picked }], gates.get(path));
    switch (condition.kind) {
      case "equals": return values?.includes(String(condition.value)) === true ? option([String(condition.value)]) : undefined;
      case "not-equals": return option(values?.filter(value => value !== String(condition.value)) ?? []);
      case "is-true": return option(["true"]);
      case "is-false": return option(["false"]);
      case "is-present": case "is-absent": {
        return presenceGate(path, condition.kind === "is-present");
      }
    }
  };
  const inputGate = (path: string): When | undefined => {
    const emit = emitted.get(path);
    return emit === undefined ? undefined : both(choices, [{ [emit.option]: [emit.value] }], gates.get(emit.option));
  };
  const selectionGate = (field: string, selectedWhen: boolean): When | undefined =>
    choices.get(field)?.includes(String(selectedWhen)) === true ? both(choices, [{ [field]: [String(selectedWhen)] }], gates.get(field)) : undefined;
  return { conditionGate, inputGate, selectionGate };
}

export function runOptions(module: ExplorerModuleView, modules: readonly ExplorerModuleView[], ancestry: readonly string[] = []): RunOptions {
  const { descriptor } = module;
  if (ancestry.includes(descriptor.id)) throw new Error(`workflow ${descriptor.id} review option source cycle`);
  const inputLabels = new Map<string, string>();
  for (const field of (module.definition?.steps ?? []).flatMap(([group]) => (group.review?.pages ?? []).flatMap(page => page.fields))) {
    if ("inputField" in field && !inputLabels.has(field.inputField)) inputLabels.set(field.inputField, field.label);
  }
  const typed = descriptor.surfaces.inputRun?.typedInput;
  const options: Option[] = [];
  const choices = new Map<string, readonly string[]>();
  const gates = new Map<string, When | undefined>();
  const emitted = new Map<string, { option: string; value: string }>();
  const add = (option: Omit<Option, "when">, when: When | undefined): void => {
    if (choices.has(option.id)) throw new Error(`workflow ${descriptor.id} repeats review option ${option.id}`);
    options.push({ ...option, ...gated(when) });
    choices.set(option.id, option.choices.map(choice => choice.value));
    gates.set(option.id, when);
  };
  const state = { choices, gates, emitted, add };
  if (typed !== undefined) addModes(descriptor, typed, state, inputLabels);
  addUploadOptions(descriptor, add);
  addInherited(module, modules, ancestry, add);
  if (workflowDryRunSupport(descriptor).state === "supported") add({ id: DRY_RUN, label: "Dry run", choices: ON_OFF, initial: "false" }, undefined);
  for (const omission of descriptor.stepOmissions) {
    const step = descriptor.timeline.find(group => group.key === omission.step);
    if (step === undefined) throw new Error(`workflow ${descriptor.id} review omission names unknown step ${omission.step}`);
    add({ id: `skip-${step.key}`, label: step.label, choices: [{ value: "run", label: "Runs" }, { value: "skip", label: "Skipped" }], initial: "run" }, undefined);
  }
  return { options, choices, ...optionGates(state) };
}
