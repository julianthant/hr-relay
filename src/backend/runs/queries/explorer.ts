import { buildExplorerReviewSpec } from "./explorer-review-spec.js";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { descriptorRuntimeNodes, workflowDryRunSupport, workflowProjections, workflowTerminalResultExecution } from "../../../workflow-kit/workflow.js";
import type { AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import { workflowDefinitionOf, workflowExplorerDeclaration, type AnyWorkflowDefinition } from "../../../workflow-kit/workflow-definition.js";
import type { RegisteredTaskStore } from "../../../workflow-kit/task-registry.js";
import type { Clock } from "../../../rules/time/clock.js";
import {
  ExplorerWorkflowWireSchema,
  WorkflowExplorerWireSchema,
  type ExplorerNodeWire,
  type ExplorerScenarioWire,
  type ExplorerUiLinkWire,
  type ExplorerWorkflowWire,
  type WorkflowExplorerWire,
} from "../../../models/dashboard/explorer.js";
import type { Fingerprint } from "../../../rules/identity/ids.js";
import { deriveSchemaHash } from "../../../models/validation/schema-bound-value.js";
import type { UiTaskLink } from "../../systems/ui-task-links.js";
import { currentBuildId } from "../../runtime/build-id.js";
import type { YieldTurn } from "./canonical-runs.js";
import type { RuntimeFlowNode } from "../../../models/workflow/graph.js";
import type { WorkflowModuleRole } from "../../../workflow-kit/validation/module-role.js";
import { workflowSourcePath } from "../../../workflow-kit/validation/source-layout.js";
import type { IntakeProjection } from "../../../models/intake/projection.js";
import type { PendingImplBindings } from "../../../workflow-kit/validation/impl-bindings.js";
import { resolved, unresolved, sourceLink, SCENARIO_DIRECTORY } from "./explorer-sources.js";
import { uiLinkIndex, bindingIndex } from "./explorer-tasks.js";
import { proseWire, edgesOf, projectNodes } from "./explorer-nodes.js";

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
  readonly listScenarioSources: () => ScenarioSources;
  readonly modules: readonly ExplorerModuleView[];
  readonly pendingImplBindings: PendingImplBindings;
  readonly uiTaskLinks: readonly UiTaskLink[];
}

export interface ExplorerCatalog {
  readonly body: string;
  readonly etag: string;
}

export interface ExplorerQueryDeps {
  read(): Promise<ExplorerCatalog>;
}

const NODES_PER_TURN = 4;
export { EXPLORER_SOURCE_ROOT } from "./explorer-sources.js";
export { nodeShape } from "./explorer-nodes.js";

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

function definitionPreview(module: ExplorerModuleView, nodes: readonly RuntimeFlowNode[], bindings: ReturnType<typeof bindingIndex>) {
  const descriptor = module.descriptor;
  const workflowId = String(descriptor.id);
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
  return { declaration, systemsFirstUse };
}

function workflowSurfaces(module: ExplorerModuleView, editable: NonNullable<AnyWorkflowDescriptor["capabilities"]>["editData"] | undefined) {
  const descriptor = module.descriptor;
  return {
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
  };
}

function workflowIdentity(module: ExplorerModuleView, descriptorPath: string, preview: ReturnType<typeof definitionPreview>) {
  const { descriptor } = module;
  const workflowId = String(descriptor.id);
  const { declaration, systemsFirstUse } = preview;
  return {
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
  };
}

function workflowTimeline(descriptor: AnyWorkflowDescriptor) {
  return descriptor.timeline.map((group) => ({
    key: group.key,
    label: group.label,
    ...(group.description === undefined ? {} : { description: group.description }),
    ...(group.system === undefined ? {} : { system: group.system }),
    ...(group.operatorFields === undefined ? {} : { operatorFields: group.operatorFields }),
    nodes: group.nodes.map((node) => node.id),
  }));
}

function* workflowWire(
  module: ExplorerModuleView,
  deps: ExplorerQueryInput,
  ui: ReadonlyMap<string, readonly ExplorerUiLinkWire[]>,
  scenarioSources: ScenarioSources,
): Generator<ExplorerWorkflowWire | undefined> {
  const descriptor = module.descriptor;
  const workflowId = String(descriptor.id);
  const projections = workflowProjections(descriptor);
  const terminal = workflowTerminalResultExecution(descriptor);
  const nodes = descriptorRuntimeNodes(descriptor);
  const bindings = bindingIndex(module, deps.pendingImplBindings);
  const context = { bindings, ui };
  const preview = definitionPreview(module, nodes, bindings);
  const editable = descriptor.capabilities?.editData;
  const descriptorPath = workflowSourcePath(workflowId, module.role);
  const modulePath = descriptorPath;
  const nodeWire = projectNodes(descriptor, projections, descriptorPath, context);
  const nodeWires: ExplorerNodeWire[] = [];
  for (let index = 0; index < nodes.length; index += NODES_PER_TURN) {
    nodeWires.push(...nodes.slice(index, index + NODES_PER_TURN).map(nodeWire));
    yield;
  }

  yield ExplorerWorkflowWireSchema.parse({
    ...workflowIdentity(module, descriptorPath, preview),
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
    ...workflowSurfaces(module, editable),
    nodes: nodeWires,
    reviewSpec: buildExplorerReviewSpec(module, deps.modules, nodeWires),
    timeline: workflowTimeline(descriptor),
    edges: edgesOf(nodes),
    scenarios: scenarioWires(descriptor, projections.scenarios.map(String), scenarioSources),
    sources: {
      descriptor: sourceLink(descriptorPath, "no workflow definition exists at this path"),
      module: resolved(modulePath),
    },
  });
}

function* workflowWires(deps: ExplorerQueryInput): Generator<ExplorerWorkflowWire | undefined> {
  const ui = uiLinkIndex(deps.uiTaskLinks);
  const scenarioSources = deps.listScenarioSources();
  yield;
  for (const module of deps.modules) {
    try { yield* workflowWire(module, deps, ui, scenarioSources); }
    catch (cause) {
      const detail = cause instanceof Error ? cause.message : String(cause);
      throw new Error(`workflow ${module.descriptor.id} Explorer registration failed: ${detail}`, { cause });
    }
  }
}

function explorerWire(deps: ExplorerQueryInput, workflows: readonly ExplorerWorkflowWire[]): WorkflowExplorerWire {
  return WorkflowExplorerWireSchema.parse({
    wireVersion: 1,
    generatedAt: deps.clock.now().toISOString(),
    descriptorHash: deps.descriptorSetHash,
    buildId: currentBuildId(),
    workflows,
  });
}

export function buildWorkflowExplorer(deps: ExplorerQueryInput): WorkflowExplorerWire {
  return explorerWire(deps, [...workflowWires(deps)].filter(workflow => workflow !== undefined));
}

export async function registerExplorerCatalog(deps: ExplorerQueryInput, turn: YieldTurn): Promise<ExplorerCatalog> {
  const workflows: ExplorerWorkflowWire[] = [];
  for (const workflow of workflowWires(deps)) {
    if (workflow !== undefined) workflows.push(workflow);
    await turn();
  }
  const wire = explorerWire(deps, workflows);
  const body = JSON.stringify(wire);
  const digest = createHash("sha256").update(body).digest("base64url");
  return Object.freeze({ body, etag: `"${wire.buildId}-${digest}"` });
}
