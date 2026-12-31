import type { StableRecordId } from "../rules/identity/ids.js";
import type { DryRunBinding } from "../models/workflow/dry-run.js";
import type { z } from "zod";
import type { RetryPolicy } from "../models/sessions/session.js";
import type { AnyCommitTaskContract, AnyPrepareTaskContract, AnyReadTaskContract } from "../models/task/task-contract.js";
import type { CompletionProgram } from "../models/workflow/completion.js";
import type { DelegationPolicy } from "../models/workflow/delegation-policy.js";
import type { AnyWorkflowRef, ChildRunIdentityContext, RuntimeFlowNode } from "../models/workflow/graph.js";
import type { NodeConditionSpec } from "../models/workflow/node-condition.js";
import type { ItemId } from "../rules/identity/ids.js";
import type { AnyNodeEntry, BuiltFlow } from "./flow.js";
import { flow } from "./flow.js";
import { CompareReferenceFields, REFERENCE_LOOKUP_NODE, referenceComparisonForGate, referenceReviewId } from "../models/processing/workbooks/reference-fields.js";
import type { TransactionEntry, ParallelEntry, RuntimeEntry, WorkflowTimelineTuple } from "./workflow-entries.js";
import type { WorkflowDefinition } from "./workflow-definition.js";
import { flattenEntries, entryNodeIds, dependencyOrderedIds } from "./workflow-entry-graph.js";

import { REFERENCE_CHECK_STEP, isReferenceStage, referenceStageSource } from "./workflow-reference-stages.js";
import { workflowContractFingerprint } from "./fingerprints.js";

type CompiledFlow<InputSchema extends z.ZodType, ResultSchema extends z.ZodType> = BuiltFlow<
  InputSchema,
  ResultSchema,
  readonly RuntimeFlowNode[],
  Readonly<Record<string, AnyNodeEntry>>,
  readonly string[]
>;
interface RuntimeFlowBuilder {
  step(id: string, contract: AnyReadTaskContract, opts: Readonly<{
    label?: string;
    dependsOn: readonly string[];
    bind: (scope: unknown) => unknown;
    when?: NodeConditionSpec;
    replay: "checkpoint" | "always-rerun";
    dryRun?: "stop-before-publish";
  }>): RuntimeFlowBuilder;
  branch(id: string, opts: Readonly<{
    label?: string;
    dependsOn: readonly string[];
    cases: Readonly<Record<string, readonly string[]>>;
    choose: (scope: unknown) => string;
  }>): RuntimeFlowBuilder;
  transaction(id: string, pair: Readonly<{
    label?: string;
    dependsOn: readonly string[];
    previewBind?: (scope: unknown) => DryRunBinding | undefined;
    prepare: Readonly<{ uses: AnyPrepareTaskContract; bind: (scope: unknown) => unknown }>;
    commit: Readonly<{ uses: AnyCommitTaskContract; bind: (scope: unknown) => unknown }>;
    dryRun: "stop-after-prepare" | "unsupported";
    probePolicy: "always" | "retries-and-recovery-only";
    onAbsence?: "stay-parked";
    probeToFenceMaxMs: number;
    retryBeforeFence?: RetryPolicy;
  }>): RuntimeFlowBuilder;
  gate(id: string, decl: Readonly<{
    dependsOn: readonly string[];
    label: string;
    statusKey?: string;
    resolvedBy: "operator";
    when?: NodeConditionSpec;
    result: z.ZodType;
  }>): RuntimeFlowBuilder;
  parallel(
    id: string,
    branches: readonly Readonly<{ id: string; nodes: readonly string[] }>[],
    opts: Readonly<{ join: "all" | "all-settled"; dependsOn?: readonly string[] }>,
  ): RuntimeFlowBuilder;
  childRun(id: string, target: AnyWorkflowRef, opts: Readonly<{
    label?: string;
    dependsOn: readonly string[];
    edgeId: string;
    cardinality: "one" | "many";
    bind: (scope: unknown) => unknown;
    sourceRecordIds?: (scope: unknown) => readonly (readonly StableRecordId[])[];
    deriveChildItemId: (input: unknown, context: ChildRunIdentityContext) => ItemId;
    await: "none" | "terminal";
    join: "one" | "all" | "all-settled" | "none";
    policy: DelegationPolicy;
  }>): RuntimeFlowBuilder;
  build(result: Readonly<{
    schema: z.ZodType;
    dependsOn: readonly string[];
    derive: (scope: unknown) => unknown;
  }>): unknown;
}

function emitTransaction(builder: RuntimeFlowBuilder, entry: TransactionEntry<string, unknown>, dependsOn: readonly string[]): void {
  builder.transaction(entry.id, {
    ...(entry.label === undefined ? {} : { label: entry.label }),
    dependsOn,
    prepare: { uses: entry.prepareContract, bind: entry.prepareBind },
    ...(entry.previewBind === undefined ? {} : { previewBind: entry.previewBind }),
    commit: { uses: entry.commitContract, bind: entry.commitBind },
    dryRun: entry.dryRun,
    probePolicy: entry.probePolicy,
    ...(entry.onAbsence === undefined ? {} : { onAbsence: entry.onAbsence }),
    probeToFenceMaxMs: entry.probeToFenceMaxMs,
    ...(entry.retryBeforeFence === undefined ? {} : { retryBeforeFence: entry.retryBeforeFence }),
  });
}

function emitNode(builder: RuntimeFlowBuilder, entry: Exclude<RuntimeEntry, ParallelEntry<string, unknown>>, dependsOn: readonly string[]): void {
  if (entry.kind === "task") {
    builder.step(entry.id, entry.contract, {
      ...(entry.label === undefined ? {} : { label: entry.label }),
      dependsOn,
      bind: entry.bind,
      ...(entry.when === undefined ? {} : { when: entry.when }),
      replay: entry.replay,
      ...(entry.dryRun === undefined ? {} : { dryRun: entry.dryRun }),
    });
    return;
  }
  if (entry.kind === "branch") {
    builder.branch(entry.id, { dependsOn, cases: entry.cases, choose: entry.choose,
      ...(entry.label === undefined ? {} : { label: entry.label }) });
    return;
  }
  if (entry.kind === "transaction") {
    return emitTransaction(builder, entry, dependsOn);
  }
  if (entry.kind === "delegate") {
    builder.childRun(entry.id, entry.target, {
      ...(entry.label === undefined ? {} : { label: entry.label }),
      dependsOn,
      edgeId: entry.edgeId,
      cardinality: entry.cardinality,
      bind: entry.bind,
      ...(entry.sourceRecordIds === undefined ? {} : { sourceRecordIds: entry.sourceRecordIds }),
      deriveChildItemId: entry.deriveChildItemId,
      await: entry.await,
      join: entry.join,
      policy: entry.policy,
    });
    return;
  }
  builder.gate(entry.id, {
    dependsOn,
    label: entry.label,
    ...(entry.statusKey === undefined ? {} : { statusKey: entry.statusKey }),
    resolvedBy: "operator",
    ...(entry.when === undefined ? {} : { when: entry.when }),
    result: entry.result,
  });
}

class WorkflowExecutionOrderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkflowExecutionOrderError";
  }
}

export function executionEntries(definition: WorkflowDefinition): readonly RuntimeEntry[] {
  const { steps, referenceCheck } = definition;
  const authored = flattenEntries(steps) as readonly RuntimeEntry[];
  if (referenceCheck === undefined || steps.length === 1) return authored;
  const generated = steps.find(([group, entries]) => group.key === REFERENCE_CHECK_STEP.key && entries.every(({ id }) => isReferenceStage(id)));
  if (generated === undefined) return authored;
  const stages = Map.groupBy(generated[1] as readonly RuntimeEntry[], entry => referenceStageSource(entry.id));
  const order = [
    ...(stages.get(undefined) ?? []),
    ...(referenceCheck.lookupName === undefined ? [] : stages.get(REFERENCE_LOOKUP_NODE) ?? []),
    ...steps.filter(step => step !== generated).flatMap(([, entries]) => (entries as readonly RuntimeEntry[]).flatMap(entry => {
      const operation = entry.kind === "parallel" ? [entry, ...entry.branches.flatMap(branch => branch.leaves)] : [entry];
      return [...operation, ...operation.flatMap(node => stages.get(node.id) ?? [])] as readonly RuntimeEntry[];
    })),
  ];
  if (order.length !== authored.length) {
    const emitted = new Set(order.map(({ id }) => id));
    const omitted = authored.find(({ id }) => !emitted.has(id));
    throw new WorkflowExecutionOrderError(`workflow ${definition.id} omitted generated stage "${omitted?.id ?? "unknown"}"`);
  }
  return order;
}

function assertExecutionOrder(
  definition: WorkflowDefinition, order: readonly RuntimeEntry[], dependencies: (entry: RuntimeEntry) => readonly string[],
): void {
  const owners = new Map(definition.steps.flatMap(([group, entries]) =>
    entries.flatMap(entry => entryNodeIds(entry).map(id => [id, group.key] as const))));
  const seen = new Set<string>();
  for (const entry of order) {
    for (const dependency of dependencies(entry)) {
      if (seen.has(dependency)) continue;
      const step = owners.get(entry.id), upstream = owners.get(dependency);
      const later = step === upstream ? "later substep" : `later step "${upstream}" node`;
      throw new Error(`workflow ${definition.id} step "${step}" node "${entry.id}" depends on ${later} "${dependency}"`);
    }
    seen.add(entry.id);
  }
}

export function compileFlow<InputSchema extends z.ZodType, ResultSchema extends z.ZodType>(
  definition: WorkflowDefinition<InputSchema, ResultSchema, CompletionProgram | undefined>,
  order: readonly RuntimeEntry[],
  dependencies: (entry: RuntimeEntry) => readonly string[],
): CompiledFlow<InputSchema, ResultSchema> {
  assertExecutionOrder(definition, order, dependencies);
  const builder = flow(definition.input) as unknown as RuntimeFlowBuilder;
  for (const entry of order) {
    const dependsOn = dependencies(entry);
    if (entry.kind === "parallel") {
      builder.parallel(entry.id, entry.branches.map(branch => ({ id: branch.id, nodes: branch.leaves.map(leaf => leaf.id) })),
        { join: entry.join, dependsOn });
    } else {
      emitNode(builder, entry, dependsOn);
    }
  }
  return builder.build({
    schema: definition.result.schema,
    dependsOn: definition.result.references.map(({ id }) => id),
    derive: definition.result.derive,
  }) as CompiledFlow<InputSchema, ResultSchema>;
}

function entryDependencies(referenceDependencies: ReadonlyMap<string, string>, entry: RuntimeEntry) {
  const reference = referenceDependencies.get(entry.id);
  const authored = entry.references.map(({ id }) => id);
  return reference === undefined ? authored : [...authored, reference];
}

export function referenceBindings(order: readonly RuntimeEntry[], referenceCheck: WorkflowDefinition["referenceCheck"]) {
  const writeReview = referenceCheck?.writeReview;
  const referenceDependencies = new Map<string, string>();
  if (writeReview !== undefined) {
    const authority = order.findIndex(entry => entry.id === writeReview.source);
    const gate = referenceReviewId(writeReview.source);
    const gateIndex = order.findIndex(entry => entry.kind === "gate" && entry.id === gate);
    if (authority < 0 || gateIndex <= authority) throw new Error(`invalid reference write review at ${writeReview.source}`);
    const earlier = order.slice(0, authority).findLast(entry => entry.kind === "gate" && referenceComparisonForGate(entry.id) !== undefined);
    if (earlier !== undefined && referenceCheck?.manual !== "review-on-own-start") referenceDependencies.set(writeReview.source, earlier.id);
    for (const reader of writeReview.before) {
      if (order.findIndex(entry => entry.id === reader) <= gateIndex) throw new Error(`reference write review ${gate} must precede ${reader}`);
      referenceDependencies.set(reader, gate);
    }
  }
  return entryDependencies.bind(undefined, referenceDependencies);
}

function defaultEntryLabel(entry: RuntimeEntry): string | undefined {
  switch (entry.kind) {
    case "task": return entry.label ?? entry.contract.title;
    case "transaction": return entry.label ?? entry.commitContract.title;
    case "gate": return entry.label;
    case "parallel":
    case "delegate":
    case "branch":
      return undefined;
  }
}

export function compileTimeline(steps: readonly WorkflowTimelineTuple[], referenceCheck: WorkflowDefinition["referenceCheck"]) {
  const referenceComparisons = referenceCheck === undefined ? [] : flattenEntries(steps)
    .filter(entry => entry.kind === "task" && entry.contracts.includes(CompareReferenceFields));
  const timeline = steps.map(([group, entries]) => {
    const comparisonReaders = referenceComparisons.filter(entry => !entries.includes(entry)
      && entry.references.some(dependency => group.manual?.skips?.includes(dependency.id)))
      .map(entry => entry.id);
    const manual = group.manual === undefined || comparisonReaders.length === 0 ? group.manual : {
      ...group.manual, orderOnlyReaders: [...new Set([...(group.manual.orderOnlyReaders ?? []), ...comparisonReaders])],
    };
    return {
      key: group.key,
      label: group.label,
      ...(group.description === undefined ? {} : { description: group.description }),
      ...(group.system === undefined ? {} : { system: group.system }),
      nodes: entries.flatMap(entryNodeIds),
      ...(group.operatorFields === undefined ? {} : { operatorFields: group.operatorFields }),
      ...(group.selection === undefined ? {} : { selection: group.selection }),
      ...(manual === undefined ? {} : { manual }),
      ...(group.locked === undefined ? {} : { locked: group.locked }),
    };
  });
  const usesDefaultTimeline = steps.every(([group, entries]) => {
    const [entry] = entries as readonly RuntimeEntry[];
    if (entry === undefined || entries.length !== 1 || group.manual !== undefined || group.locked !== undefined || group.selection !== undefined || group.operatorFields !== undefined || group.system !== undefined || group.description !== undefined) return false;
    const label = defaultEntryLabel(entry);
    return label !== undefined && group.key === entry.id && group.label === label;
  });
  return { timeline, usesDefaultTimeline };
}

export function definitionFingerprint<Input extends z.ZodType, Result extends z.ZodType, Completion extends CompletionProgram | undefined>(
  definition: WorkflowDefinition<Input, Result, Completion>,
  order: readonly RuntimeEntry[],
  dependencies: (entry: RuntimeEntry) => readonly string[],
  contracts: readonly (AnyReadTaskContract | AnyPrepareTaskContract | AnyCommitTaskContract)[],
) {
  const authored = flattenEntries(definition.steps) as readonly RuntimeEntry[];
  const previous = dependencyOrderedIds(authored);
  return workflowContractFingerprint({
    ...(order.length === previous.length && order.every((entry, index) => entry.id === previous[index]) ? {} : { executionOrder: order.map(entry => entry.id) }),
    id: String(definition.id),
    version: definition.version,
    input: definition.input,
    canonicalInput: definition.canonicalInput,
    result: definition.result.schema,
    graph: authored.map((entry) => ({ id: entry.id, kind: entry.kind, dependsOn: dependencies(entry) })),
    contracts,
    requiredWorkbookFields: definition.requiredWorkbookFields,
    workbookReference: definition.workbookReference,
    workbookCheck: definition.workbookCheck,
    referenceFields: definition.referenceCheck,
  });
}
