import { launchModes } from "../start/launch-modes.js";
import type { ExplorerNodeWire } from "../../../models/dashboard/explorer.js";
import { ExplorerReviewSpecSchema, type ExplorerReviewSpec } from "../../../models/dashboard/explorer-review-spec.js";
import { WorkflowStepReviewSchema } from "../../../models/workflow/review-spec.js";
import { descriptorRuntimeNodes } from "../../../workflow-kit/workflow.js";
import type { ExplorerModuleView } from "./explorer.js";
import { both, either, gated, simplify, DRY_RUN, type When } from "./explorer-review-gates.js";
import { runOptions } from "./explorer-review-options.js";
import { reviewDecisions } from "./explorer-review-decisions.js";
import { reviewPages } from "./explorer-review-pages.js";

type Spec = ExplorerReviewSpec;
type Step = Spec["steps"][number];
type Block = Step["blocks"][number];
type StepReview = ReturnType<typeof WorkflowStepReviewSchema.parse>;
type RuntimeNode = ReturnType<typeof descriptorRuntimeNodes>[number];
type Group = ExplorerModuleView["descriptor"]["timeline"][number];
type Review = ReturnType<typeof reviewContext>;
export type ReviewStep = Review & { group: Group; index: number; review: StepReview | undefined; blocks: Block[] };

function reviewContext(module: ExplorerModuleView, modules: readonly ExplorerModuleView[], nodes: readonly ExplorerNodeWire[]) {
  const { descriptor } = module;
  const runtimeNodes = descriptorRuntimeNodes(descriptor);
  const reviews = new Map<string, StepReview>(descriptor.timeline.flatMap(group => {
    const authored = module.definition?.steps.find(([candidate]) => candidate.key === group.key)?.[0].review;
    return authored === undefined ? [] : [[group.key, WorkflowStepReviewSchema.parse(authored)] as const];
  }));
  const run = runOptions(module, modules);
  const known = new Map(run.choices);
  const nodeWire = (id: string): ExplorerNodeWire => {
    const node = nodes.find(candidate => candidate.id === id);
    if (node === undefined) throw new Error(`workflow ${descriptor.id} review names unknown node ${id}`);
    return node;
  };
  const nodeGate = (id: string): When | undefined => {
    const { shape } = nodeWire(id);
    const branches = nodes.flatMap((node): When[] => {
      if (node.shape.kind !== "branch") return [];
      const selected = node.shape.cases.filter(branch => branch.nodes.some(member => member === id)).map(branch => branch.name);
      return selected.length === 0 ? [] : [[{ [node.id]: selected }]];
    });
    return both(known, run.conditionGate(shape.kind === "task" || shape.kind === "gate" ? shape.condition : undefined), ...branches);
  };
  const previewsOnDryRun = (node: ExplorerNodeWire): boolean => "leaseScope" in node.shape && node.shape.dryRun === "stop-after-prepare" && known.has(DRY_RUN);
  const runtimeNode = (id: string): RuntimeNode => {
    const node = runtimeNodes.find(candidate => candidate.id === id);
    if (node === undefined) throw new Error(`workflow ${descriptor.id} review names unknown node ${id}`);
    return node;
  };
  const omitted = new Set(descriptor.stepOmissions.map(omission => omission.step));
  const stepGates = descriptor.timeline.map(group => both(known,
    group.selection === undefined ? undefined : run.selectionGate(group.selection.inputField, group.selection.selectedWhen),
    omitted.has(group.key) ? [{ [`skip-${group.key}`]: ["run"] }] : undefined,
    either(known, group.nodes.map(member => nodeGate(member.id))),
    reviews.get(group.key)?.when));
  const continueText = (index: number): string => {
    const next = descriptor.timeline[index + 1];
    return next === undefined ? "The run finishes." : stepGates[index + 1] === undefined ? `Continues to ${next.label}.` : "Continues to the next step.";
  };
  const decisionReads = new Map<string, { decision: string; values: readonly string[] }>();
  const sources: Spec["sources"] = {};
  const systemOf = stepSystemLookup(descriptor, modules, nodeWire);
  return { descriptor, modules, nodeWire, nodeGate, previewsOnDryRun, runtimeNode, stepGates, continueText,
    decisionReads, sources, systemOf, reviews, run, known };
}

function stepSystemLookup(descriptor: ExplorerModuleView["descriptor"], modules: readonly ExplorerModuleView[], nodeWire: (id: string) => ExplorerNodeWire) {
  const stepSystems = new Map(descriptor.timeline.map(group => {
    const systems = new Set<NonNullable<Step["system"]>>();
    for (const member of group.nodes) {
      const node = nodeWire(member.id);
      for (const task of node.tasks) if (task.binding.state === "bound" && task.binding.driverSystem !== undefined) systems.add(task.binding.driverSystem);
      if (node.shape.kind !== "child-run") continue;
      const target = node.shape.targetWorkflowId;
      const child = modules.find(candidate => candidate.descriptor.id === target);
      if (child === undefined) throw new Error(`workflow ${descriptor.id} delegates to ${target}, which is absent from the catalog`);
      for (const store of child.stores) if (store.kind === "browser") systems.add(store.driver.system);
    }
    return [group.key, group.system ?? (systems.size === 1 ? [...systems][0] : undefined)] as const;
  }));
  const systemOf = (stepKey: string) => stepSystems.get(stepKey);
  return systemOf;
}

function reviewStep(context: Review, group: Group, index: number): Step {
  const { reviews, stepGates, nodeGate, known, systemOf } = context;
  const review = reviews.get(group.key);
  const stepGate = stepGates[index];
  const description: Step["description"] = group.description === undefined ? [] : [{ text: group.description }];
  const checks: Step["checks"] = [];
  const blocks: Block[] = [];
  const step = { ...context, group, index, review, blocks };
  reviewPages(step, description, checks);
  for (const { nodeId, when, ...pick } of review?.picks ?? []) {
    blocks.push({ kind: "pick", ...pick, ...gated(both(known, when, nodeGate(nodeId))) });
  }
  reviewDecisions(step);
  const system = systemOf(group.key);
  return { id: group.key, title: group.label, ...(system === undefined ? {} : { system }), ...gated(stepGate), description, checks, blocks };
}

function recordSessions(current: ExplorerModuleView, node: RuntimeNode, gate: () => When | undefined,
  sessions: Map<string, (When | undefined)[]>) {
  const contracts = node.kind === "task" ? [node.uses] : "prepare" in node ? [node.prepare.uses, node.commit.uses] : [];
  for (const contract of contracts) for (const store of current.stores) {
    recordStoreSessions(store, contract, gate, sessions);
  }
}

function recordStoreSessions(store: ExplorerModuleView["stores"][number], contract: unknown, gate: () => When | undefined,
  sessions: Map<string, (When | undefined)[]>) {
  for (const task of Object.values(store.tasks)) {
    if (task.contract !== contract || store.kind !== "browser") continue;
    for (const need of task.impl.sessions) sessions.set(need.system, [...sessions.get(need.system) ?? [], gate()]);
  }
}

function reviewSessions(module: ExplorerModuleView, context: Review) {
  const { modules, known, run, stepGates, nodeGate } = context;
  const sessions = new Map<string, (When | undefined)[]>();
  const visit = (current: ExplorerModuleView, gate: (stepIndex: number, nodeId: string) => When | undefined, ancestry: readonly string[]): void => {
    const workflowId = current.descriptor.id;
    if (ancestry.includes(workflowId)) throw new Error(`workflow ${workflowId} review session delegation cycle`);
    const nodesOf = descriptorRuntimeNodes(current.descriptor);
    for (const [stepIndex, group] of current.descriptor.timeline.entries()) for (const member of group.nodes) {
      const node = nodesOf.find(candidate => candidate.id === member.id);
      if (node === undefined) throw new Error(`workflow ${workflowId} review session names unknown node ${member.id}`);
      recordSessions(current, node, () => gate(stepIndex, node.id), sessions);
      if (node.kind !== "child-run") continue;
      const child = modules.find(candidate => candidate.descriptor.id === node.target.id);
      if (child === undefined) throw new Error(`workflow ${workflowId} delegates to ${node.target.id}, which is absent from the catalog`);
      const delegated = gate(stepIndex, node.id);
      visit(child, stepIndex => {
        const childGroup = child.definition?.steps[stepIndex]?.[0];
        return both(known, delegated, childGroup?.review?.when);
      }, [...ancestry, workflowId]);
    }
  };
  visit(module, (stepIndex, nodeId) => both(known, stepGates[stepIndex], nodeGate(nodeId)), []);

  const optionsOnly = (gate: When | undefined): When | undefined => gate === undefined ? undefined
    : simplify(gate.map(condition => Object.fromEntries(Object.entries(condition).filter(([key]) => run.choices.has(key)))), run.choices);
  return [...sessions].map(([system, gates]) => ({ system, ...gated(either(run.choices, gates.map(optionsOnly))) }));
}

function modeLaunchHold({ descriptor, definition }: ExplorerModuleView, run: Review["run"]): Spec["launchHold"] {
  if (definition?.modeSkipsTransaction === undefined) return undefined;
  const modes = launchModes(descriptor);
  if (modes.state !== "preview-only" || modes.liveInputMode === undefined) return undefined;
  const modeField = descriptor.surfaces.inputRun?.typedInput?.modeField;
  const choices = modeField === undefined ? undefined : run.choices.get(modeField);
  if (modeField === undefined || !choices?.includes(modes.liveInputMode) || !run.choices.get(DRY_RUN)?.includes("false")) {
    throw new Error(`workflow ${descriptor.id} review omits its live launch option`);
  }
  const blocked = choices.filter(choice => choice !== modes.liveInputMode);
  return blocked.length === 0 ? undefined : {
    when: [{ [modeField]: blocked, [DRY_RUN]: ["false"] }], reason: modes.reason, stopPoint: modes.stopPoint,
  };
}

export function buildExplorerReviewSpec(module: ExplorerModuleView, modules: readonly ExplorerModuleView[], nodes: readonly ExplorerNodeWire[]): ExplorerReviewSpec {
  const context = reviewContext(module, modules, nodes);
  const { descriptor, run, sources } = context;
  const steps = descriptor.timeline.map((group, index) => reviewStep(context, group, index));
  const launchHold = modeLaunchHold(module, run);
  return ExplorerReviewSpecSchema.parse({
    unlistedFailure: "If a run meets anything not listed here, it stops and shows a failure card.",
    options: run.options,
    ...(launchHold === undefined ? {} : { launchHold }),
    sessions: reviewSessions(module, context),
    steps, sources,
  });
}
