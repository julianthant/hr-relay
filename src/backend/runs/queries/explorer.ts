
import { buildExplorerReviewSpec } from "./explorer-review-spec.js";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  workflowDryRunSupport,
  workflowProjections,
  workflowTerminalResultExecution,
} from "../../../workflow-kit/workflow.js";
import { descriptorRuntimeNodes, runtimeNodeLabel } from "../../../workflow-kit/workflow.js";
import type { AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import { workflowDefinitionOf, workflowExplorerDeclaration, type AnyWorkflowDefinition } from "../../../workflow-kit/workflow-definition.js";
import type { RegisteredTaskStore } from "../../../workflow-kit/task-registry.js";
import { ContractFieldPathSchema } from "../../../models/task/task-contract.js";
import { contractSchemaLeaves } from "../../../models/validation/contract-boundary.js";
import type { AnyTaskContract } from "../../../models/task/task-contract.js";
import type { Clock } from "../../../rules/time/clock.js";
import { z } from "zod";
import {
  ExplorerFreshnessWireSchema,
  ExplorerProvenanceWireSchema,
  ExplorerWorkflowWireSchema,
  SourcePathSchema,
  WorkflowExplorerWireSchema,
  type ExplorerContractFieldWire,
  type ExplorerEdgeWire,
  type ExplorerFieldRecordedWire,
  type ExplorerFreshnessWire,
  type ExplorerNodeShapeWire,
  type ExplorerNodeWire,
  type ExplorerProseWire,
  type ExplorerProvenanceWire,
  type ExplorerScenarioWire,
  type ExplorerSubjectWire,
  type ExplorerTaskBindingWire,
  type ExplorerTaskWire,
  type ExplorerUiLinkWire,
  type ExplorerWriteSafetyWire,
  type ExplorerWorkflowWire,
  type SourceLinkWire,
  type WorkflowExplorerWire,
} from "../../../models/dashboard/explorer.js";
import type { Fingerprint } from "../../../rules/identity/ids.js";
import { deriveSchemaHash } from "../../../models/validation/schema-bound-value.js";
import type { UiTaskLink } from "../../systems/ui-task-links.js";
import { taskImplFingerprint } from "../../../workflow-kit/fingerprints.js";
import { currentBuildId } from "../../runtime/build-id.js";
import type { RuntimeFlowNode } from "../../../models/workflow/graph.js";
import type { WorkflowModuleRole } from "../../../workflow-kit/validation/module-role.js";
import {
  workflowSourcePath,
} from "../../../workflow-kit/validation/source-layout.js";
import type { IntakeProjection } from "../../../models/intake/projection.js";
import type { PendingImplBindings } from "../../../workflow-kit/validation/impl-bindings.js";

/** One registered workflow module, as this query needs to see it. */
export interface ExplorerModuleView {
  readonly descriptor: AnyWorkflowDescriptor;
  readonly stores: readonly RegisteredTaskStore[];

  readonly role: WorkflowModuleRole;
  readonly intake?: IntakeProjection;

  readonly definition?: AnyWorkflowDefinition;
}

type ScenarioSources = readonly Readonly<{ path: string; text: string }>[];

export interface ExplorerQueryInput {
  readonly clock: Clock;
  readonly descriptorSetHash: Fingerprint;

  // Missing executable scenario files report unresolved names; packaging without tests must not discard the Explorer.
  readonly listScenarioSources: () => ScenarioSources;
  /** The composition root's own tuple — never a re-listed copy of it. */
  readonly modules: readonly ExplorerModuleView[];
  readonly pendingImplBindings: PendingImplBindings;
  /** Semantic UI identifiers attributed to tasks by the registered drivers. */
  readonly uiTaskLinks: readonly UiTaskLink[];
}

export interface ExplorerQueryDeps {
  readonly body: string;
  readonly etag: string;
}

const SCENARIO_DIRECTORY = "tests/scenario";


const DetailDisplaySchema = z.enum(["text", "eid", "date", "count", "badge", "person-name"]);

// Source evidence belongs to the executing module tree, not repoRoot, which may name a temporary runtime root.
export const EXPLORER_SOURCE_ROOT = resolve(import.meta.dirname, "..", "..", "..", "..");


export function readScenarioSources(sourceRoot: string): ScenarioSources {
  const root = join(sourceRoot, SCENARIO_DIRECTORY);
  if (!existsSync(root)) return [];
  const collected: { path: string; text: string }[] = [];
  const visit = (directory: string, prefix: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })
      .sort((left, right) => left.name.localeCompare(right.name))) {
      const relativePath = `${prefix}/${entry.name}`;
      if (entry.isDirectory()) visit(join(directory, entry.name), relativePath);
      else if (entry.isFile() && entry.name.endsWith(".scenario.test.ts")) {
        collected.push({ path: relativePath, text: readFileSync(join(directory, entry.name), "utf8") });
      }
    }
  };
  visit(root, SCENARIO_DIRECTORY);
  return collected;
}

function resolved(path: string): SourceLinkWire {
  return { state: "resolved", path: SourcePathSchema.parse(path) };
}

function unresolved(attemptedPath: string, reason: string): SourceLinkWire {
  return { state: "unresolved", attemptedPath: SourcePathSchema.parse(attemptedPath), reason };
}

function sourceLink(path: string, reason: string): SourceLinkWire {
  return existsSync(join(EXPLORER_SOURCE_ROOT, path)) ? resolved(path) : unresolved(path, reason);
}

function taskSourceOwner(binding: ExplorerTaskBindingWire) {
  if (binding.state !== "bound") return undefined;
  const namespace = binding.storeNamespace;
  if (namespace.startsWith("workflow:")) {
    const workflow = namespace.slice("workflow:".length);
    return { model: `src/models/workflows/${workflow}`, implementation: `src/workflows/${workflow}/tasks` };
  }
  const directory = binding.storeKind === "browser" ? "systems" : "processing";
  return { model: `src/models/${directory}/${namespace}`, implementation: `src/backend/${directory}/${namespace}/tasks` };
}

const TASK_SOURCE_FILENAMES = new Map<string, { contract: string; implementation?: string }>([
  ["normalization/read-contact-advice", { contract: "normalize-contact" }],
  ["ucpath/search-person-org-assignments", { contract: "search-person-org", implementation: "search-person-org" }],
  ["workbooks/read-reference-fields", { contract: "reference-fields", implementation: "compare-reference-fields" }],
  ["workbooks/read-worksheet-row-choice", { contract: "read-reference", implementation: "read-reference" }],
]);

function contractSourceLink(taskId: string, binding: ExplorerTaskBindingWire): SourceLinkWire {
  const owner = taskSourceOwner(binding);
  if (owner === undefined) return unresolved("src/models", "no registered task store declares this contract's source owner");
  const file = TASK_SOURCE_FILENAMES.get(taskId)?.contract ?? taskId.slice(taskId.indexOf("/") + 1);
  return sourceLink(`${owner.model}/${file}.ts`, "no contract source exists at this path");
}

function implSourceLink(taskId: string, binding: ExplorerTaskBindingWire): SourceLinkWire {
  const owner = taskSourceOwner(binding);
  if (owner === undefined) return unresolved("src", "no registered task store declares this implementation's source owner");
  const file = TASK_SOURCE_FILENAMES.get(taskId)?.implementation ?? taskId.slice(taskId.indexOf("/") + 1);
  return sourceLink(`${owner.implementation}/${file}.ts`, "no implementation exists in the task's owner directory");
}

/** Freshness, with `Infinity` turned into the word that survives JSON. */
function freshnessWire(policy: unknown): ExplorerFreshnessWire | undefined {
  if (policy === undefined) return undefined;
  const value = policy as {
    defaultMaxAgeMs: number;
    defaultOverride?: "forbidden" | "audited";
    byField?: readonly { path: string; maxAgeMs: number; override?: "forbidden" | "audited" }[];
  };
  const limit = (ms: number): number | "unbounded" => (Number.isFinite(ms) ? ms : "unbounded");
  return ExplorerFreshnessWireSchema.parse({
    defaultMaxAge: limit(value.defaultMaxAgeMs),
    ...(value.defaultOverride === undefined ? {} : { defaultOverride: value.defaultOverride }),
    byField: (value.byField ?? []).map((rule) => ({
      path: rule.path,
      maxAge: limit(rule.maxAgeMs),
      ...(rule.override === undefined ? {} : { override: rule.override }),
    })),
  });
}

function provenanceWire(policy: unknown): ExplorerProvenanceWire | undefined {
  if (policy === undefined) return undefined;
  const value = policy as {
    default: "live" | "derived";
    byField?: readonly { path: string; source: "live" | "derived" }[];
  };
  return ExplorerProvenanceWireSchema.parse({
    default: value.default,
    byField: [...(value.byField ?? [])],
  });
}

function subjectWire(contract: AnyTaskContract): ExplorerSubjectWire {
  const subject = contract.subject;
  if (subject.kind === "none") {
    return {
      kind: "none",
      ...(subject.reason === undefined ? {} : { reason: subject.reason }),
      ...(subject.reviewedReasonId === undefined
        ? {}
        : { reviewedReasonId: String(subject.reviewedReasonId) }),
    };
  }
  return {
    kind: subject.kind,
    fromInput: subject.expected.fromInput,
    identity: subject.expected.identity,
    observe: subject.observe,
    match: subject.match,
    requiredAt: subject.requiredAt,
  };
}

function writeSafetyWire(contract: AnyTaskContract): ExplorerWriteSafetyWire | undefined {
  if (contract.effect !== "commit") return undefined;
  const safety = contract.writeSafety;
  const completion = safety.completion;
  const absence = safety.idempotency.recoveryAbsence;
  return {
    completionKind: completion.kind,
    ...(completion.kind === "receipt" ? {} : { verifyTaskId: completion.verify.taskId }),
    probeTaskId: safety.idempotency.probe.taskId,
    recoveryAbsence: {
      kind: "operator-only",
      reason: absence.kind === "operator-only"
        ? absence.reason
        : "The operator must resolve an unconfirmed write before another attempt.",
    },
    ...(completion.kind === "upload-verify" && completion.unverifiableByPage !== undefined
      ? {
        unverifiableByPage: {
          policy: completion.unverifiableByPage.policy,
          reason: completion.unverifiableByPage.reason,
        },
      }
      : {}),
  };
}


function fieldFreshness(
  freshness: ExplorerFreshnessWire | undefined,
  path: string,
): Readonly<{ maxAge: ExplorerFreshnessWire["defaultMaxAge"]; override?: "forbidden" | "audited" }> | undefined {
  if (freshness === undefined) return undefined;
  const rule = freshness.byField.find((entry) => String(entry.path) === path);
  const override = rule?.override ?? freshness.defaultOverride;
  return {
    maxAge: rule?.maxAge ?? freshness.defaultMaxAge,
    ...(override === undefined ? {} : { override }),
  };
}


function fieldProvenance(
  provenance: ExplorerProvenanceWire | undefined,
  path: string,
): "live" | "derived" | undefined {
  if (provenance === undefined) return undefined;
  const matching = [...provenance.byField]
    .filter((entry) => path === String(entry.path) || path.startsWith(`${String(entry.path)}.`))
    .sort((left, right) => String(right.path).length - String(left.path).length)[0];
  return matching?.source ?? provenance.default;
}

/** Why an INPUT leaf is not an observation — one sentence per arm, no default. */
const INPUT_BINDING_REASON: Record<"read" | "prepare" | "commit", string> = {
  read: "the graph binds this value from the run's input and its upstream outputs — it is the query, not an observation",
  prepare: "the graph binds this value and the prepare arm stages it onto the page — it is not an observation",
  commit: "the graph binds this value and the commit arm writes it — it is not an observation",
};


function contractFieldWires(
  contract: AnyTaskContract,
  freshness: ExplorerFreshnessWire | undefined,
  provenance: ExplorerProvenanceWire | undefined,
): readonly ExplorerContractFieldWire[] {
  const effect = contract.effect;
  const recordedOutput = (path: string): ExplorerFieldRecordedWire => {
    if (effect === "prepare") {
      return {
        state: "not-recorded",
        reason: "the prepare arm's checkpoint is in-memory-only, so nothing durable holds this field",
      };
    }
    if (effect === "commit") {
      return {
        state: "checkpointed",
        reason: "the transaction outcome checkpoint stores this arm's whole output envelope",
      };
    }
    const source = fieldProvenance(provenance, path);
    const bound = fieldFreshness(freshness, path);
    if (source === undefined || bound === undefined) {
      return {
        state: "unknown",
        reason: source === undefined
          ? "this read contract declares no provenance policy, so nothing states how the field is observed"
          : "this read contract declares no freshness policy, so nothing states how old the observation may be",
      };
    }
    return {
      state: "observed",
      source,
      maxAge: bound.maxAge,
      ...(bound.override === undefined ? {} : { override: bound.override }),
    };
  };
  return [
    ...contractSchemaLeaves(contract.input).map((leaf) => ({
      ...leaf,
      side: "input" as const,
      recorded: { state: "bound" as const, reason: INPUT_BINDING_REASON[effect] },
    })),
    ...contractSchemaLeaves(contract.output).map((leaf) => ({
      ...leaf,
      side: "output" as const,
      recorded: recordedOutput(leaf.path),
    })),
  ].map((leaf) => ({
    path: ContractFieldPathSchema.parse(leaf.path),
    side: leaf.side,
    kind: leaf.kind,
    presence: leaf.presence,
    ...(leaf.options === undefined ? {} : { options: [...leaf.options] }),
    recorded: leaf.recorded,
  }));
}


function uiLinkIndex(entries: readonly UiTaskLink[]): ReadonlyMap<string, readonly ExplorerUiLinkWire[]> {
  const index = new Map<string, ExplorerUiLinkWire[]>();
  for (const entry of entries) {
    for (const taskId of entry.taskUses) {
      const link: ExplorerUiLinkWire = {
        catalogId: String(entry.id),
        kind: entry.kind,
        system: entry.system,
        label: entry.label,
        verifiedAt: entry.verification.verifiedAt,
        driverSource: entry.sourceLink,
      };
      const existing = index.get(String(taskId));
      if (existing === undefined) index.set(String(taskId), [link]);
      else existing.push(link);
    }
  }
  for (const links of index.values()) links.sort((a, b) => a.catalogId.localeCompare(b.catalogId));
  return index;
}

interface BindingIndex {
  readonly byTaskId: ReadonlyMap<string, ExplorerTaskBindingWire>;
}


function bindingIndex(
  module: ExplorerModuleView,
  pending: PendingImplBindings,
): BindingIndex {
  const byTaskId = new Map<string, ExplorerTaskBindingWire>();
  for (const store of module.stores) {
    for (const task of Object.values(store.tasks)) {
      byTaskId.set(String(task.contract.id), store.kind === "browser"
        ? {
          state: "bound",
          storeNamespace: String(store.namespace),
          storeKind: "browser",
          driverSystem: store.driver.system,
          sessions: task.impl.sessions.map((session) => ({ ...session })),
        }
        : { state: "bound", storeNamespace: String(store.namespace), storeKind: "headless", sessions: [] });
    }
  }
  for (const entry of pending.tasks) {
    if (entry.workflowId !== String(module.descriptor.id)) continue;
    if (byTaskId.has(String(entry.taskId))) continue;
    byTaskId.set(String(entry.taskId), { state: "pending", note: entry.note });
  }
  return { byTaskId };
}

function taskWire(
  contract: AnyTaskContract,
  arm: "task" | "prepare" | "commit",
  context: Readonly<{
    bindings: BindingIndex;
    ui: ReadonlyMap<string, readonly ExplorerUiLinkWire[]>;
  }>,
): ExplorerTaskWire {
  const taskId = String(contract.id);
  const binding = context.bindings.byTaskId.get(taskId);
  if (binding === undefined) {
    // An unbound implementation means registry validation did not run; refuse instead of inventing a chip.
    throw new Error(
      `workflow explorer cannot place ${taskId}: no module store implements it and `
      + "src/backend/app/registries/pending-impl-bindings.json does not track it",
    );
  }
  const implFingerprint = taskImplFingerprint(contract);
  const freshness = "freshness" in contract ? freshnessWire(contract.freshness) : undefined;
  const provenance = "provenance" in contract ? provenanceWire(contract.provenance) : undefined;
  return {
    arm,
    taskId: contract.id,
    title: contract.title,
    effect: contract.effect,
    binding,
    errorCodes: [...contract.errorCodes],
    requires: [...(contract.requires ?? [])],
    providers: [...(contract.providers ?? [])],
    ...(freshness === undefined ? {} : { freshness }),
    ...(provenance === undefined ? {} : { provenance }),
    ...("artifacts" in contract && contract.artifacts !== undefined
      ? { artifacts: contract.artifacts }
      : {}),
    ...(contract.effect === "prepare" ? { checkpoint: contract.checkpoint } : {}),
    subject: subjectWire(contract),
    scenarios: [...contract.scenarios],
    ui: [...(context.ui.get(taskId) ?? [])],
    ...(writeSafetyWire(contract) === undefined ? {} : { writeSafety: writeSafetyWire(contract) }),
    inputSchemaHash: deriveSchemaHash(contract.input, "input"),
    outputSchemaHash: deriveSchemaHash(contract.output, "output"),
    fields: contractFieldWires(contract, freshness, provenance),
    contractSource: contractSourceLink(taskId, binding),
    implSource: implSourceLink(taskId, binding),
    implFingerprint,
  } as ExplorerTaskWire;
}

/** The control shape of one node, one arm per graph node kind. */
/** The served control-shape of one runtime node. */
export function nodeShape(node: RuntimeFlowNode): ExplorerNodeShapeWire {
  switch (node.kind) {
    case "task":
      return {
        kind: "task",
        replay: node.replay,
        ...(node.when === undefined ? {} : { condition: node.when }),
        ...(node.dryRun === undefined ? {} : { dryRun: node.dryRun }),
      };
    case "transaction":
      return {
        kind: "transaction",
        dryRun: node.dryRun,
        probePolicy: node.probePolicy,
        probeToFenceMaxMs: node.probeToFenceMaxMs,
        leaseScope: node.leaseScope,
        retryBeforeFence: node.retryBeforeFence !== undefined,
      };
    case "branch":
      return {
        kind: "branch",
        cases: Object.entries(node.cases).map(([name, nodes]) => ({ name, nodes: [...nodes] })),
      };
    case "parallel":
      return {
        kind: "parallel",
        join: node.join,
        branches: node.branches.map((branch) => ({ id: branch.id, nodes: [...branch.nodes] })),
      };
    case "child-run":
      return {
        kind: "child-run",
        edgeId: String(node.edgeId),
        targetWorkflowId: node.target.id,
        cardinality: node.cardinality,
        await: node.await,
        join: node.join,
        onChildFailed: node.policy.onChildFailed,
        cascadeCancel: node.policy.cascadeCancel,
        afterChildRetry: node.policy.afterChildRetry,
        visibility: node.policy.visibility,
      };
    case "gate":
      return {
        kind: "gate",
        resolvedBy: node.resolvedBy,
        ...(node.resolvedBy !== "operator" || node.when === undefined ? {} : { condition: node.when }),
        ...(node.statusKey === undefined ? {} : { statusKey: node.statusKey }),
      };
  }
}

/** The node's display label — `src/workflow-kit/workflow.ts` owns the precedence rule. */
const nodeLabel = runtimeNodeLabel;

function nodeTasks(
  node: RuntimeFlowNode,
  context: Parameters<typeof taskWire>[2],
): ExplorerTaskWire[] {
  if (node.kind === "task") return [taskWire(node.uses, "task", context)];
  if (node.kind === "transaction") {
    return [
      taskWire(node.prepare.uses, "prepare", context),
      taskWire(node.commit.uses, "commit", context),
    ];
  }
  return [];
}


function edgesOf(nodes: readonly RuntimeFlowNode[]): readonly ExplorerEdgeWire[] {
  const edges: ExplorerEdgeWire[] = [];
  for (const node of nodes) {
    for (const upstream of node.dependsOn) {
      edges.push({ from: upstream, to: node.id, kind: "depends-on" });
    }
    if (node.kind === "branch") {
      for (const [name, targets] of Object.entries(node.cases)) {
        for (const target of targets) {
          edges.push({ from: node.id, to: target, kind: "branch-case", label: name });
        }
      }
    }
    if (node.kind === "parallel") {
      for (const branch of node.branches) {
        for (const target of branch.nodes) {
          edges.push({ from: node.id, to: target, kind: "parallel-branch", label: branch.id });
        }
      }
    }
  }
  return edges;
}

/** The executable file that names a scenario id, or the miss stated by name. */
function scenarioWires(
  descriptor: AnyWorkflowDescriptor,
  scenarioIds: readonly string[],
  sources: ScenarioSources,
): readonly ExplorerScenarioWire[] {
  return [...scenarioIds].sort().map((scenarioId) => {
    const matches = sources.filter(({ text }) => text.includes(scenarioId)).map(({ path }) => path);
    return {
      scenarioId: scenarioId as ExplorerScenarioWire["scenarioId"],
      source: matches.length === 1 && matches[0] !== undefined
        ? resolved(matches[0])
        : unresolved(
          `${SCENARIO_DIRECTORY}/${String(descriptor.id)}.scenario.test.ts`,
          matches.length === 0
            ? "no executable scenario file in the corpus names this id"
            : `${String(matches.length)} scenario files name this id: ${matches.join(", ")}`,
        ),
    };
  });
}


function proseWire(
  text: string | undefined,
  subject: string,
  source: string,
): ExplorerProseWire {
  return text === undefined || text.length === 0
    ? { state: "absent", reason: `${subject} declares no prose; author it in ${source}` }
    : { state: "authored", text };
}

function workflowWire(
  module: ExplorerModuleView,
  deps: ExplorerQueryInput,
  ui: ReadonlyMap<string, readonly ExplorerUiLinkWire[]>,
  scenarioSources: ScenarioSources,
): ExplorerWorkflowWire {
  const descriptor = module.descriptor;
  const workflowId = String(descriptor.id);
  const projections = workflowProjections(descriptor);
  const terminal = workflowTerminalResultExecution(descriptor);
  const nodes = descriptorRuntimeNodes(descriptor);
  const bindings = bindingIndex(module, deps.pendingImplBindings);
  const context = { bindings, ui };
  const definition = module.definition;
  if (definition !== undefined && workflowDefinitionOf(descriptor) !== definition) {
    throw new Error(`workflow ${workflowId} Explorer definition is not the descriptor's compiled source`);
  }
  const declaration = definition === undefined ? undefined : workflowExplorerDeclaration(definition);
  if (declaration !== undefined) {
    const declaredGroups = declaration.map((group) => ({ key: group.key, label: group.label,
      nodes: group.entries.flatMap((entry) => entry.nodeIds) }));
    const descriptorGroups = descriptor.timeline.map((group) => ({ key: group.key, label: group.label,
      nodes: group.nodes.map((node) => String(node.id)) }));
    if (JSON.stringify(declaredGroups) !== JSON.stringify(descriptorGroups)) {
      throw new Error(`workflow ${workflowId} ordered definition preview disagrees with the compiled descriptor timeline`);
    }
    const ids = declaredGroups.flatMap((group) => group.nodes);
    const compiledIds = nodes.map((node) => String(node.id));
    if (ids.length !== compiledIds.length || new Set(ids).size !== ids.length
      || ids.some((id) => !compiledIds.includes(id))) {
      throw new Error(`workflow ${workflowId} ordered definition preview does not cover the compiled graph exactly`);
    }
  }
  const systemsFirstUse = declaration === undefined ? [] : [...new Set(declaration.flatMap((group) =>
    group.entries.flatMap((entry) => entry.taskIds.flatMap((id) => {
      const binding = bindings.byTaskId.get(id);
      return binding?.state === "bound" && binding.driverSystem !== undefined ? [String(binding.driverSystem)] : [];
    }))))];

  const coverageByNode = new Map<string, ExplorerNodeWire["coveragePoints"][number][]>();
  for (const point of projections.coveragePoints) {
    const list = coverageByNode.get(String(point.nodeId)) ?? [];
    list.push({ id: point.id, kind: point.kind, detail: point.detail });
    coverageByNode.set(String(point.nodeId), list);
  }



  const editable = descriptor.capabilities?.editData;
  const editDataFields = typeof editable === "object" ? editable.fields : [];
  const descriptorPath = workflowSourcePath(workflowId, module.role);
  const modulePath = descriptorPath;

  // A node without its own purpose is described by its timeline group.
  const purposeByNode = new Map([
    ...descriptor.timeline.flatMap((group) => group.description === undefined ? [] : group.nodes.map((member) => [String(member.id), group.description] as const)),
    ...descriptor.nodePurposes.map((entry) => [String(entry.nodeId), entry.purpose] as const),
  ]);



  const nodeWires = nodes.map((node): ExplorerNodeWire => ({
      id: node.id,
      label: nodeLabel(node),
      purpose: proseWire(
        purposeByNode.get(String(node.id)),
        `${workflowId} node ${String(node.id)}`,
        `${descriptorPath}'s \`nodePurposes\` or its timeline group's \`description\``,
      ),
      dependsOn: [...node.dependsOn],
      shape: nodeShape(node),
      tasks: nodeTasks(node, context),
      details: descriptor.details
        .flatMap((detail) => "nodeId" in detail.source && detail.source.nodeId === String(node.id) ? [{
          key: detail.key,
          label: detail.label,
          fieldPath: ContractFieldPathSchema.parse(detail.source.fieldPath),
          display: DetailDisplaySchema.parse(detail.display),
        }] : []),
      editableFields: editDataFields
        .filter((field) => field.nodeId === String(node.id))
        .map((field) => ({
          fieldPath: ContractFieldPathSchema.parse(field.fieldPath),
          label: field.label,
        })),
      coveragePoints: coverageByNode.get(String(node.id)) ?? [],
    }));

  return ExplorerWorkflowWireSchema.parse({
    id: descriptor.id,
    label: descriptor.label,
    summary: proseWire(descriptor.summary, `${workflowId}`, `${descriptorPath}'s \`summary\``),
    code: descriptor.code,
    icon: descriptor.icon,
    category: descriptor.category,

    role: module.role,
    version: descriptor.version,
    contractFingerprint: descriptor.contractFingerprint,
    definitionPreview: declaration === undefined
      ? { state: "unavailable", reason: "this registered descriptor has no compiled ordered definition" }
      : { state: "compiled", groups: declaration, systemsFirstUse },
    surfaceShape: "shape" in descriptor.surface ? descriptor.surface.shape : "by-input",
    enqueue: descriptor.enqueue,
    inputSubject: typeof descriptor.inputSubject === "function"
      ? { state: "derived" }
      : { state: "fixed", value: descriptor.inputSubject },
    actions: [...descriptor.actions.enabled],
    systems: [...projections.systems],
    requires: [...projections.requires],
    inputSchemaHash: deriveSchemaHash(descriptor.input, "input"),
    canonicalInputSchemaHash: deriveSchemaHash(descriptor.canonicalInput, "input"),
    resultSchemaHash: terminal.schemaHash,
    resultDependsOn: [...terminal.dependsOn],
    verdicts: (descriptor.verdicts ?? []).map((verdict) => ({
      key: verdict.key,
      label: verdict.label,
      tone: verdict.tone,
    })),
    capabilities: {
      review: descriptor.capabilities?.review ?? false,
      editData: editable === undefined || editable === false
        ? "none"
        : editable === true
          ? "all"
          : "declared-fields",
    },
    surfaces: {
      inputRun: descriptor.surfaces.inputRun === undefined
        ? { state: "absent" }
        : {
          state: "declared",
          placeholder: descriptor.surfaces.inputRun.placeholder,

          supportsDryRun: workflowDryRunSupport(descriptor).state === "supported",
        },
      intake: module.intake === undefined
        ? {
          state: "absent",
          reason: "this workflow declares no intake projection, so no spreadsheet column may bind to it",
        }
        : { state: "declared", targetCount: module.intake.targets.length },
    },
    nodes: nodeWires,
    reviewSpec: buildExplorerReviewSpec(module, deps.modules, nodeWires),
    timeline: descriptor.timeline.map((group) => ({
      key: group.key,
      label: group.label,
      ...(group.description === undefined ? {} : { description: group.description }),
      ...(group.system === undefined ? {} : { system: group.system }),
      ...(group.operatorFields === undefined ? {} : { operatorFields: group.operatorFields }),
      nodes: group.nodes.map((node) => node.id),
    })),
    edges: edgesOf(nodes),
    scenarios: scenarioWires(descriptor, projections.scenarios.map(String), scenarioSources),
    sources: {
      descriptor: sourceLink(descriptorPath, "no workflow definition exists at this path"),

      module: resolved(modulePath),
    },
  });
}

export function buildWorkflowExplorer(deps: ExplorerQueryInput): WorkflowExplorerWire {
  const ui = uiLinkIndex(deps.uiTaskLinks);
  const scenarioSources = deps.listScenarioSources();
  const workflows = deps.modules.map(module => {
    try { return workflowWire(module, deps, ui, scenarioSources); }
    catch (cause) {
      const detail = cause instanceof Error ? cause.message : String(cause);
      throw new Error(`workflow ${module.descriptor.id} Explorer registration failed: ${detail}`, { cause });
    }
  });
  return WorkflowExplorerWireSchema.parse({
    wireVersion: 1,
    generatedAt: deps.clock.now().toISOString(),
    descriptorHash: deps.descriptorSetHash,
    buildId: currentBuildId(),
    workflows,
  });
}

export function registerExplorerCatalog(deps: ExplorerQueryInput): ExplorerQueryDeps {
  const wire = buildWorkflowExplorer(deps);
  const body = JSON.stringify(wire);
  const digest = createHash("sha256").update(body).digest("base64url");
  return Object.freeze({ body, etag: `"${wire.buildId}-${digest}"` });
}
