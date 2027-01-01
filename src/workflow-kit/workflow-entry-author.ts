import type { StableRecordId } from "../rules/identity/ids.js";
import type { DryRunBinding } from "../models/workflow/dry-run.js";
import type { z } from "zod";
import type { RetryPolicy } from "../models/sessions/session.js";
import type { AnyCommitTaskContract, AnyPrepareTaskContract, AnyReadTaskContract } from "../models/task/task-contract.js";
import type { ChildVisibility } from "../models/workflow/delegation-policy.js";
import { DelegationPolicySchema } from "../models/workflow/delegation-policy.js";
import type { ChildRunIdentityContext } from "../models/workflow/graph.js";
import type { NodeConditionSpec } from "../models/workflow/node-condition.js";
import type { ItemId } from "../rules/identity/ids.js";
import { DelegationEdgeIdSchema } from "../rules/identity/ids.js";
import type { ParallelEntryIdentity, ParallelEntryOutput, DelegateEntryIdentity, DelegateEntryOutput } from "./workflow-definition.js";
import {
  GROUP_OWNER,
  type WorkflowTimelineGroup,
  type WorkflowGroupOptions,
  type AnyWorkflowEntry,
  type StepOwned,
  type TaskEntryIdentity,
  type BranchEntryIdentity,
  type GateEntryIdentity,
  type TransactionEntryIdentity,
  type ParallelBranchDeclaration,
  type TaskEntry,
  type TransactionEntry,
  type GateEntry,
  type ParallelEntry,
  type DelegateEntry,
  type BranchEntry,
  type WorkflowAuthor,
} from "./workflow-entries.js";

const PARALLEL_JOINS = new Set(["all", "all-settled"]);

function withStep(identity: StepOwned): { step?: WorkflowTimelineGroup } {
  return identity.step === undefined ? {} : { step: identity.step };
}

function parallelBranches(identity: ParallelEntryIdentity, branches: readonly ParallelBranchDeclaration[]) {
  const branchIds = new Set<string>();
  const leafObjects = new Set<AnyWorkflowEntry>();
  const compiledBranches = branches.map((branch) => {
    if (branchIds.has(branch.id)) {
      throw new Error(`parallel entry "${identity.id}" repeats branch id "${branch.id}"`);
    }
    branchIds.add(branch.id);
    if (branch.leaves.length === 0) {
      throw new Error(`parallel entry "${identity.id}" branch "${branch.id}" runs no leaf`);
    }
    const leaves = branch.leaves.map((leaf) => {
      if (leaf.kind !== "task" && leaf.kind !== "delegate") {
        throw new Error(
          `parallel entry "${identity.id}" branch "${branch.id}" leaf "${leaf.id}" is a ${leaf.kind} entry; `
          + "a parallel leaf is a task or delegate entry with its own evidence",
        );
      }
      if (leafObjects.has(leaf)) {
        throw new Error(`parallel entry "${identity.id}" lists leaf "${leaf.id}" in more than one branch`);
      }
      leafObjects.add(leaf);
      return leaf as TaskEntry<string, unknown, boolean> | DelegateEntry<string, unknown>;
    });
    return Object.freeze({ id: branch.id, leaves: Object.freeze(leaves) });
  });
  const hasDelegates = compiledBranches.some(branch => branch.leaves.some(leaf => leaf.kind === "delegate"));
  if (hasDelegates && compiledBranches.some(branch => branch.leaves.some(leaf => leaf.references.some(reference => leafObjects.has(reference))))) {
    throw new Error(`parallel entry "${identity.id}" with delegates cannot depend on a sibling leaf; declare that work sequentially`);
  }
  const references = hasDelegates ? [...new Set(compiledBranches.flatMap(branch => branch.leaves.flatMap(leaf => leaf.references)))] : [];
  return { compiledBranches, references };
}

function group(step: WorkflowTimelineGroup, options: WorkflowGroupOptions) {
  return Object.freeze({ ...step, ...options, key: step.key, label: step.label, [GROUP_OWNER]: step });
}

function invokeEntryBinding<Output>(bind: (scope: never) => Output, scope: unknown): Output {
  return bind(scope as never);
}

const invokeBranchChoice = invokeEntryBinding<string>;
const invokeScopeBinding = invokeEntryBinding<unknown>;
const invokePreviewBinding = invokeEntryBinding<DryRunBinding | undefined>;
const invokeSourceRecordIds = invokeEntryBinding<readonly (readonly StableRecordId[])[]>;

function branch(
  identity: BranchEntryIdentity,
  references: readonly AnyWorkflowEntry[],
  choose: (scope: never) => string,
) {
  const entry: BranchEntry = {
    entryKind: "workflow-entry", kind: "branch", id: identity.id, ...withStep(identity),
    references, contracts: Object.freeze([]), cases: identity.cases,
    ...(identity.label === undefined ? {} : { label: identity.label }),
    choose: invokeBranchChoice.bind(undefined, choose),
  };
  return Object.freeze(entry);
}

function task(
  identity: TaskEntryIdentity,
  references: readonly AnyWorkflowEntry[],
  bind: (scope: never) => unknown,
) {
  const entry: TaskEntry<string, unknown, boolean> = {
    entryKind: "workflow-entry",
    kind: "task",
    id: identity.id,
    ...withStep(identity),
    references,
    contracts: Object.freeze([identity.contract]),
    contract: identity.contract,
    ...(identity.label === undefined ? {} : { label: identity.label }),
    replay: identity.replay,
    ...(identity.when === undefined ? {} : { when: identity.when }),
    ...(identity.dryRun === undefined ? {} : { dryRun: identity.dryRun }),
    bind: invokeScopeBinding.bind(undefined, bind),
  };
  return Object.freeze(entry);
}

function gate(
  identity: GateEntryIdentity,
  references: readonly AnyWorkflowEntry[],
) {
  const entry: GateEntry<string, unknown, boolean> = {
    entryKind: "workflow-entry",
    kind: "gate",
    id: identity.id,
    ...withStep(identity),
    references,
    contracts: Object.freeze([]),
    label: identity.label,
    ...(identity.statusKey === undefined ? {} : { statusKey: identity.statusKey }),
    result: identity.result,
    ...(identity.when === undefined ? {} : { when: identity.when }),
  };
  return Object.freeze(entry);
}

function bindPrepare(binds: { prepareBind: (scope: never) => unknown }, scope: unknown): unknown {
  return binds.prepareBind(scope as never);
}

function bindCommit(binds: { commitBind: (scope: never) => unknown }, scope: unknown): unknown {
  return binds.commitBind(scope as never);
}

function transaction(
  identity: TransactionEntryIdentity,
  references: readonly AnyWorkflowEntry[],
  binds: Readonly<{
    previewBind?: (scope: never) => DryRunBinding | undefined;
    prepareBind: (scope: never) => unknown;
    commitBind: (scope: never) => unknown;
  }>,
) {
  if (!Number.isInteger(identity.probeToFenceMaxMs) || identity.probeToFenceMaxMs <= 0) {
    throw new Error(`transaction entry "${identity.id}" requires a positive integer probeToFenceMaxMs budget`);
  }
  const previewBind = binds.previewBind;
  const entry: TransactionEntry<string, unknown> = {
    entryKind: "workflow-entry",
    kind: "transaction",
    id: identity.id,
    ...withStep(identity),
    references,
    contracts: Object.freeze([identity.prepare, identity.commit]),
    prepareContract: identity.prepare,
    commitContract: identity.commit,
    ...(identity.label === undefined ? {} : { label: identity.label }),
    dryRun: identity.dryRun,
    probePolicy: identity.probePolicy,
    ...(identity.onAbsence === undefined ? {} : { onAbsence: identity.onAbsence }),
    probeToFenceMaxMs: identity.probeToFenceMaxMs,
    ...(identity.retryBeforeFence === undefined ? {} : { retryBeforeFence: identity.retryBeforeFence }),
    ...(previewBind === undefined ? {} : { previewBind: invokePreviewBinding.bind(undefined, previewBind) }),
    prepareBind: bindPrepare.bind(undefined, binds),
    commitBind: bindCommit.bind(undefined, binds),
  };
  return Object.freeze(entry);
}

function parallel<const Branches extends readonly ParallelBranchDeclaration[]>(
  identity: ParallelEntryIdentity,
  branches: Branches,
) {
  if (!PARALLEL_JOINS.has(identity.join)) {
    throw new Error(`parallel entry "${identity.id}" declares unknown join "${String(identity.join)}"`);
  }
  if (identity.join !== "all") {
    throw new Error(
      `parallel entry "${identity.id}" declares join "${identity.join}", which the run executor does not `
      + "interpret (capability-unavailable); declare join \"all\" or wait for the owning milestone",
    );
  }
  if (identity.failure !== "fail-fast") {
    throw new Error(
      `parallel entry "${identity.id}" declares failure policy "${String(identity.failure)}"; `
      + "the executor implements exactly \"fail-fast\" (each leaf checkpoints independently and retries alone)",
    );
  }
  if (branches.length < 2) {
    throw new Error(`parallel entry "${identity.id}" requires at least two branches`);
  }
  const { compiledBranches, references } = parallelBranches(identity, branches);
  const entry: ParallelEntry<string, ParallelEntryOutput<Branches>> = {
    entryKind: "workflow-entry",
    kind: "parallel",
    id: identity.id,
    ...withStep(identity),
    references: Object.freeze(references),
    contracts: Object.freeze(compiledBranches.flatMap((branch) => branch.leaves.flatMap(({ contracts }) => contracts))),
    ...(identity.label === undefined ? {} : { label: identity.label }),
    join: "all",
    failure: "fail-fast",
    branches: Object.freeze(compiledBranches),
  };
  return Object.freeze(entry);
}

function bindDelegate(binds: { bind: (scope: never) => unknown }, scope: unknown): unknown {
  return binds.bind(scope as never);
}

function deriveDelegateChildItemId(
  binds: { deriveChildItemId: (input: never, context: ChildRunIdentityContext) => ItemId },
  input: unknown, context: ChildRunIdentityContext,
): ItemId {
  return binds.deriveChildItemId(input as never, context);
}

function delegate<const Identity extends DelegateEntryIdentity>(
  delegationDisplay: ChildVisibility,
  identity: Identity,
  references: readonly AnyWorkflowEntry[],
  binds: Readonly<{
    bind: (scope: never) => unknown;
    sourceRecordIds?: (scope: never) => readonly (readonly StableRecordId[])[];
    deriveChildItemId: (input: never, context: ChildRunIdentityContext) => ItemId;
  }>,
) {
  DelegationEdgeIdSchema.parse(identity.edgeId);
  const policy = DelegationPolicySchema.parse({ ...identity.policy,
    visibility: identity.policy.visibility === undefined ? delegationDisplay : identity.policy.visibility });
  const shape = `${identity.cardinality}/${identity.await}/${identity.join}`;
  const admitted = identity.await === "none"
    ? identity.join === "none"
    : identity.cardinality === "one"
      ? identity.join === "one"
      : identity.join === "all" || identity.join === "all-settled";
  if (!admitted) {
    throw new Error(
      `delegate entry "${identity.id}" declares cardinality/await/join ${shape}, which is not one of the `
      + "typed child-run shapes: one/terminal/one, many/terminal/all, many/terminal/all-settled, or */none/none",
    );
  }
  const sourceRecordIds = binds.sourceRecordIds;
  const entry: DelegateEntry<string, DelegateEntryOutput<Identity["target"], Identity>> = {
    entryKind: "workflow-entry",
    kind: "delegate",
    id: identity.id,
    ...withStep(identity),
    references,
    contracts: Object.freeze([]),
    ...(identity.label === undefined ? {} : { label: identity.label }),
    target: identity.target,
    edgeId: identity.edgeId,
    cardinality: identity.cardinality,
    await: identity.await,
    join: identity.join,
    policy,
    bind: bindDelegate.bind(undefined, binds),
    ...(sourceRecordIds === undefined ? {} : { sourceRecordIds: invokeSourceRecordIds.bind(undefined, sourceRecordIds) }),
    deriveChildItemId: deriveDelegateChildItemId.bind(undefined, binds),
  };
  return Object.freeze(entry);
}

function result(
  schema: z.ZodType,
  references: readonly AnyWorkflowEntry[],
  derive: (scope: never) => unknown,
) {
  return Object.freeze({
    schema,
    references,
    derive: invokeScopeBinding.bind(undefined, derive),
  });
}

export function workflowAuthor<InputSchema extends z.ZodType>(delegationDisplay: ChildVisibility = "inline"): WorkflowAuthor<InputSchema> {
  const author = {
    group, branch, task, gate, transaction, parallel,
    delegate: delegate.bind(undefined, delegationDisplay),
    result,
  };
  return Object.freeze(author) as unknown as WorkflowAuthor<InputSchema>;
}

type WithWhen<Identity> = Identity extends { readonly when: NodeConditionSpec }
  ? { readonly when: NodeConditionSpec }
  : Record<never, never>;

type TaskOptions = Readonly<{
  label?: string;
  replay: "checkpoint" | "always-rerun";
  when?: NodeConditionSpec;
  dryRun?: "stop-before-publish";
}>;
type GateOptions = Readonly<{ label: string; statusKey?: string; result: z.ZodType; when?: NodeConditionSpec }>;
type TransactionOptions<Prepare extends AnyPrepareTaskContract, Commit extends AnyCommitTaskContract> = Readonly<{
  label: string;
  prepare: Prepare;
  commit: Commit;
  dryRun: "stop-after-prepare" | "unsupported";
  probePolicy: "always" | "retries-and-recovery-only";
  onAbsence?: "stay-parked";
  probeToFenceMaxMs: number;
  retryBeforeFence?: RetryPolicy;
}>;

function taskIdentity<
  const Id extends string,
  Contract extends AnyReadTaskContract,
  const Identity extends TaskOptions,
>(
  owner: WorkflowTimelineGroup,
  id: Id,
  contract: Contract,
  identity: Identity,
): Omit<TaskEntryIdentity<Id, Contract>, "when"> & WithWhen<Identity> {
  const value = {
    step: owner,
    id,
    contract,
    ...(identity.label === undefined ? {} : { label: identity.label }),
    replay: identity.replay,
    ...(identity.when === undefined ? {} : { when: identity.when }),
    ...(identity.dryRun === undefined ? {} : { dryRun: identity.dryRun }),
  };
  return Object.freeze(value) as Omit<TaskEntryIdentity<Id, Contract>, "when"> & WithWhen<Identity>;
}

function transactionIdentity<
  const Id extends string,
  Prepare extends AnyPrepareTaskContract,
  Commit extends AnyCommitTaskContract,
>(
  owner: WorkflowTimelineGroup,
  id: Id,
  identity: TransactionOptions<Prepare, Commit>,
): TransactionEntryIdentity<Id, Prepare, Commit> {
  return Object.freeze({
    step: owner,
    id,
    label: identity.label,
    prepare: identity.prepare,
    commit: identity.commit,
    dryRun: identity.dryRun,
    probePolicy: identity.probePolicy,
    ...(identity.onAbsence === undefined ? {} : { onAbsence: identity.onAbsence }),
    probeToFenceMaxMs: identity.probeToFenceMaxMs,
    ...(identity.retryBeforeFence === undefined ? {} : { retryBeforeFence: identity.retryBeforeFence }),
  });
}

function operatorGateIdentity<
  const Id extends string,
  const Identity extends GateOptions,
>(
  owner: WorkflowTimelineGroup,
  id: Id,
  identity: Identity,
): Omit<GateEntryIdentity<Id, Identity["result"]>, "when"> & WithWhen<Identity> {
  const value = {
    step: owner,
    id,
    label: identity.label,
    ...(identity.statusKey === undefined ? {} : { statusKey: identity.statusKey }),
    result: identity.result,
    ...(identity.when === undefined ? {} : { when: identity.when }),
  };
  return Object.freeze(value) as Omit<GateEntryIdentity<Id, Identity["result"]>, "when"> & WithWhen<Identity>;
}

export function defineStepEntries<const Key extends string>(step: Readonly<{ key: Key; label: string }>) {
  const owner: WorkflowTimelineGroup = step;
  return Object.freeze({
    task: <const Id extends string, Contract extends AnyReadTaskContract, const Identity extends TaskOptions>(
      id: Id, contract: Contract, identity: Identity,
    ) => taskIdentity(owner, id, contract, identity),
    transaction: <const Id extends string, Prepare extends AnyPrepareTaskContract, Commit extends AnyCommitTaskContract>(
      id: Id, identity: TransactionOptions<Prepare, Commit>,
    ) => transactionIdentity(owner, id, identity),
    operatorGate: <const Id extends string, const Identity extends GateOptions>(id: Id, identity: Identity) =>
      operatorGateIdentity(owner, id, identity),
  });
}
