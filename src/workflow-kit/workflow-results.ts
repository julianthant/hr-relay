import type { EvidenceSchemaReader } from "../models/storage/evidence-schema-admission.js";
import { retainedRunProtectedBindings } from "../models/write-safety/protected-input.js";
import { z } from "zod";
import { JsonValueSchema } from "../rules/validation/canonical-json.js";
import { NodeIdSchema } from "../rules/identity/ids.js";
import type { Fingerprint, NodeId } from "../rules/identity/ids.js";
import {
  RunDryRunPreviewResultSchema,
  RunDelegatedDryRunPreviewResultSchema,
  RunPublicationDryRunPreviewResultSchema,
  AnyRunPreviewStepSchema,
  isRunPreviewSchemaHash,
  type RunPreviewStep,
  RunResultRecordSchema,
  deriveRunResultDigest,
  deriveTerminalDependencyDigest,
} from "../models/run/result.js";
import { deriveSchemaHash } from "../models/validation/schema-bound-value.js";
import type { CompletionProgram } from "../models/workflow/completion.js";
import type { GraphNodeBase, RuntimeFlowNode } from "../models/workflow/graph.js";
import type { AnyNodeEntry } from "./flow.js";
import { assertUnique, nodeByIdOrThrow, terminalEvidenceOf } from "./workflow-projections.js";
import {
  type createTerminalResultAuthority,
  resolveTerminalDependencies,
  type TerminalResultClock,
  type WorkflowTerminalResultExecution,
  type WorkflowTerminalRun,
} from "./workflow-terminal.js";
import type { WorkflowDescriptorSpec, AnyWorkflowDescriptor, WorkflowDryRunSupport } from "./workflow.js";

interface ResultContext {
  descriptor: AnyWorkflowDescriptor;
  nodes: readonly RuntimeFlowNode[];
  omissionOfNode: ReadonlyMap<string, Readonly<{ step: string; produced: boolean }>>;
  targets: () => ReadonlyMap<string, AnyWorkflowDescriptor> | undefined;
  workflowDryRunSupport: (descriptor: AnyWorkflowDescriptor) => WorkflowDryRunSupport;
  workflowPreviewDependencyIds: (descriptor: AnyWorkflowDescriptor, steps: readonly RunPreviewStep[]) => readonly NodeId[];
  sealTerminalRecord: ReturnType<typeof createTerminalResultAuthority>["sealTerminalRecord"];
}

type Dependencies = ReturnType<typeof resolveTerminalDependencies>["dependencies"];

function dependencyPlan(context: ResultContext, dependsOn: readonly string[]) {
  const { descriptor, nodes, omissionOfNode } = context;
  const { id, stepOmissions } = descriptor;
  const terminalDependsOn = dependsOn.map((nodeId) => NodeIdSchema.parse(nodeId));
  assertUnique(id, "terminal result dependencies", terminalDependsOn);
  const branchTargets = new Set(nodes.flatMap((node) => node.kind === "branch"
    ? Object.values(node.cases).flat()
    : []));
  const dependencySchemaHashes = new Map<NodeId, Fingerprint>();
  const dependencySpecFor = (
    nodeIds: readonly NodeId[],
    purpose: string,
  ): WorkflowTerminalResultExecution["dependencies"] => Object.freeze(
    nodeIds.map((nodeId) => {
      const node = nodeByIdOrThrow(id, nodes, nodeId, purpose);
      const binding = dependencyBinding(id, node, nodeId, purpose);
      dependencySchemaHashes.set(nodeId, deriveSchemaHash(binding.checkpointSchema, "output"));
      const isBranchTarget = branchTargets.has(nodeId);
      const hasWhen = (node.kind === "task" || (node.kind === "gate" && node.resolvedBy === "operator")) && node.when !== undefined;
      if (isBranchTarget && hasWhen) {
        throw new Error(
          `${id}: ${purpose} dependency ${nodeId} has both branch and when conditionality; `
          + "its durable not-run reason would be ambiguous",
        );
      }
      const omission = omissionOfNode.get(String(nodeId));
      return Object.freeze({
        nodeId,
        ...(isBranchTarget
          ? { notRunReason: "branch-not-selected" as const }
          : hasWhen ? { notRunReason: "condition-false" as const } : {}),
        ...(omission === undefined ? {} : omission.produced ? { assertable: true as const } : { omittable: true as const }),
      });
    }),
  );
  const terminalDependencies = dependencySpecFor(terminalDependsOn, "terminal result");
  const terminalDependencyContext = { descriptor, nodes, dependencySchemaHashes, dependencySpecFor, omissionOfNode, stepOmissions };
  return { terminalDependencyContext, terminalDependencies, terminalDependsOn };
}

function dependencyBinding(id: string, node: RuntimeFlowNode, nodeId: NodeId, purpose: string) {
  if (node.kind === "child-run" && node.cardinality !== "one" && node.join !== "all-settled" && purpose === "terminal result") {
    throw new Error(`${id}: ${purpose} dependency ${nodeId} owns no output schema`);
  }
  const evidenceBinding = terminalEvidenceOf(node);
  if (evidenceBinding === undefined) {
    throw new Error(`${id}: ${purpose} dependency ${nodeId} owns no output schema`);
  }
  return evidenceBinding;
}

function runBinding<Input>(descriptor: AnyWorkflowDescriptor, spec: { canonicalInput: z.ZodType<Input> }, canonicalInputSchemaHash: Fingerprint) {
  return (currentRun: WorkflowTerminalRun, schemaReader?: EvidenceSchemaReader): Input => {
    if (currentRun.lifecycle.state !== "running") {
      throw new Error(
        `run ${currentRun.envelope.runId} is ${currentRun.lifecycle.state}; `
        + "only a running claimed run can build a terminal result",
      );
    }
    if (currentRun.envelope.workflow !== descriptor.id
      || currentRun.envelope.descriptorVersion !== descriptor.version
      || currentRun.envelope.contractFingerprint !== descriptor.contractFingerprint) {
      throw new Error(`run ${currentRun.envelope.runId} is not bound to descriptor ${descriptor.id}`);
    }
    if ((schemaReader?.({ kind: "run-input", id: currentRun.envelope.runId }, currentRun.input, currentRun.input.parsed.schemaHash, canonicalInputSchemaHash) ?? currentRun.input.parsed.schemaHash) !== canonicalInputSchemaHash) {
      throw new Error(
        `run ${currentRun.envelope.runId} canonical input schema ${currentRun.input.parsed.schemaHash} `
        + `does not match descriptor schema ${canonicalInputSchemaHash}`,
      );
    }
    return spec.canonicalInput.parse(currentRun.input.parsed.value);
  };
}

function recordResult(
  { sealTerminalRecord }: ResultContext, currentRun: WorkflowTerminalRun, clock: TerminalResultClock,
  { schemaHash, parsedResult, dependencies }: { schemaHash: Fingerprint; parsedResult: z.output<typeof JsonValueSchema>; dependencies: Dependencies },
) {
  const resultValue = { schemaHash, value: parsedResult,
    ...(retainedRunProtectedBindings(currentRun).length === 0 ? {} :
      { protectedBindings: retainedRunProtectedBindings(currentRun) }) };
  const result = RunResultRecordSchema.parse({
    runId: currentRun.envelope.runId,
    attempt: currentRun.envelope.attempt,
    workflowId: currentRun.envelope.workflow,
    descriptorVersion: currentRun.envelope.descriptorVersion,
    contractFingerprint: currentRun.envelope.contractFingerprint,
    configFingerprint: currentRun.envelope.configFingerprint,
    configSnapshotId: currentRun.envelope.configSnapshotId,
    resultSchemaHash: schemaHash,
    result: resultValue,
    resultDigest: deriveRunResultDigest(resultValue),
    ...(currentRun.envelope.continuation === undefined ? {} : { continuation: currentRun.envelope.continuation }),
    dependencies,
    dependencyDigest: deriveTerminalDependencyDigest(dependencies),
    createdAt: clock.now().toISOString(),
  });
  return sealTerminalRecord(currentRun, result);
}

export function createResultExecution<
  InputSchema extends z.ZodType,
  ResultSchema extends z.ZodType,
  const Nodes extends readonly GraphNodeBase[],
  Completion extends CompletionProgram | undefined,
  S extends Readonly<Record<string, AnyNodeEntry>>,
  const D extends readonly (keyof S & string)[],
>(
  spec: WorkflowDescriptorSpec<InputSchema, ResultSchema, Nodes, Completion, S, D>,
  context: ResultContext,
): WorkflowTerminalResultExecution {
  const { descriptor } = context;
  const { terminalDependencyContext, terminalDependencies, terminalDependsOn } = dependencyPlan(context, spec.flow.result.dependsOn);
  const canonicalInputSchemaHash = deriveSchemaHash(spec.canonicalInput, "output");
  const terminalResultSchemaHash = deriveSchemaHash(spec.flow.result.schema, "output");
  const assertTerminalRunBinding = runBinding(descriptor, spec, canonicalInputSchemaHash);
  return Object.freeze({
    schema: spec.flow.result.schema,
    schemaHash: terminalResultSchemaHash,
    dependsOn: Object.freeze(terminalDependsOn),
    dependencies: terminalDependencies,
    parseResult: (candidate: unknown) => spec.flow.result.schema.parse(candidate),
    derive: spec.flow.result.derive,
    build: (currentRun: WorkflowTerminalRun, evidenceInput: unknown, clock: TerminalResultClock, schemaReader?: EvidenceSchemaReader) => {
      const input = assertTerminalRunBinding(currentRun, schemaReader);
      const { outputs, dependencies } = resolveTerminalDependencies(terminalDependencyContext, {
        currentRun, evidenceInput, expectedDependencies: terminalDependencies, purpose: "terminal", schemaReader,
      });

      const scopeCandidate = Object.freeze({ input, outputs: Object.freeze(outputs) });
      const ExactTerminalScopeSchema = z.custom<Parameters<typeof spec.flow.result.derive>[0]>(
        (candidate) => candidate === scopeCandidate,
        "terminal derive scope was not assembled by the descriptor factory",
      );
      const derived = spec.flow.result.derive(ExactTerminalScopeSchema.parse(scopeCandidate));
      const parsedResult = JsonValueSchema.parse(spec.flow.result.schema.parse(derived));
      return recordResult(context, currentRun, clock, { schemaHash: terminalResultSchemaHash, parsedResult, dependencies });
    },
    buildPreview: (args: Parameters<WorkflowTerminalResultExecution["buildPreview"]>[0]) => {
      assertTerminalRunBinding(args.currentRun, args.schemaReader);
      return buildPreview(context, terminalDependencyContext, args);
    },
  });
}

function buildPreview(
  context: ResultContext, terminalDependencyContext: Parameters<typeof resolveTerminalDependencies>[0],
  { currentRun, preview: previewInput, evidence: evidenceInput, clock, schemaReader }: Parameters<WorkflowTerminalResultExecution["buildPreview"]>[0],
) {
  const { descriptor, nodes, workflowDryRunSupport, workflowPreviewDependencyIds } = context;
  const { id } = descriptor;
  const { dependencySpecFor } = terminalDependencyContext;
  if (!currentRun.envelope.dryRun) {
    throw new Error(
      `run ${currentRun.envelope.runId} is not a dry run; a preview result may not be built for it`,
    );
  }
  const support = workflowDryRunSupport(descriptor);
  if (support.state !== "supported") {
    throw new Error(`${id} is not previewable (${support.reason}); no preview result can describe a run of it`);
  }
  const steps = z.array(AnyRunPreviewStepSchema).parse(previewInput);
  assertPreviewSteps(id, nodes, steps);
  const targets = context.targets();
  const dispatched = nodes.find(node => {
    if (node.kind !== "child-run" || node.join !== "none" || !steps.some(step => step.nodeId === node.id && step.state === "exercised")) return false;
    const target = targets?.get(node.id);
    return target !== undefined && workflowDryRunSupport(target).state === "supported";
  });
  const published = steps.some(step => step.state === "publication-preview");
  if (published && ("firstDelegationNodeId" in support || dispatched !== undefined || steps.some(step => step.state === "delegation-preview"))) {
    throw new Error("dry-run preview cannot combine publication and delegated previews");
  }
  const { dependencies } = resolveTerminalDependencies(terminalDependencyContext, {
    currentRun, evidenceInput, purpose: "dry-run preview", allowChildPreviews: true, schemaReader,
    expectedDependencies: dependencySpecFor(workflowPreviewDependencyIds(descriptor, steps), "dry-run preview"),
  });
  const previewNodes = delegatedPreviews(dependencies, steps);
  const delegated = "firstDelegationNodeId" in support || previewNodes.size > 0 || dispatched !== undefined;
  const schema = published ? RunPublicationDryRunPreviewResultSchema
    : delegated ? RunDelegatedDryRunPreviewResultSchema : RunDryRunPreviewResultSchema;
  const previewValue = JsonValueSchema.parse(schema.parse({
    kind: published ? "publication-dry-run-preview" : delegated ? "delegated-dry-run-preview" : "dry-run-preview",
    externalCommit: "none",
    coverage: dispatched === undefined ? { state: "full" } : { state: "partial", boundaryNodeId: dispatched.id, reason: "descendant-not-awaited" },
    steps,
  }));
  const schemaHash = deriveSchemaHash(schema, "output");
  return recordResult(context, currentRun, clock, { schemaHash, parsedResult: previewValue, dependencies });
}

function assertPreviewSteps(id: string, nodes: readonly RuntimeFlowNode[], steps: readonly RunPreviewStep[]): void {
  const expectedIds = nodes.map(node => String(node.id));
  if (steps.length !== expectedIds.length || steps.some((step, index) => step.nodeId !== expectedIds[index])) {
    throw new Error("dry-run preview must account for every declared node exactly once in execution order");
  }
  for (const step of steps) assertPreviewMember(id, nodes, step);
}

function assertPreviewMember(id: string, nodes: readonly RuntimeFlowNode[], step: RunPreviewStep): void {
  const node = nodeByIdOrThrow(id, nodes, step.nodeId, "dry-run preview");
  if (step.state === "transaction-preview" && (node.kind !== "transaction" || step.preview.nodeId !== step.nodeId)) {
    throw new Error("dry-run preview transaction membership mismatch");
  }
  if (node.kind === "transaction" && step.state === "exercised") throw new Error("a preview cannot claim a transaction executed");
  if (step.state === "delegation-preview" && (node.kind !== "child-run" || node.await !== "terminal")) throw new Error("dry-run preview delegation membership mismatch");
  assertPublication(node, step);
}

function delegatedPreviews(dependencies: Dependencies, steps: readonly RunPreviewStep[]) {
  const previewNodes = new Set(dependencies.filter(dependency => dependency.state === "delegation-resolved"
    && dependency.members.some(member => isRunPreviewSchemaHash(member.resultSchemaHash))).map(dependency => dependency.nodeId));
  if (steps.some(step => (step.state === "delegation-preview") !== previewNodes.has(step.nodeId))) throw new Error("dry-run preview delegation accounting mismatch");
  return previewNodes;
}

function assertPublication(node: RuntimeFlowNode, step: RunPreviewStep): void {
  const publication = node.kind === "task" && node.dryRun === "stop-before-publish";
  if (step.state === "publication-preview" && !publication) throw new Error("dry-run preview publication membership mismatch");
  if (publication && step.state === "exercised") throw new Error("a preview cannot claim a publication executed");
}
