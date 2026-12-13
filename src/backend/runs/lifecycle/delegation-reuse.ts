import type { EvidenceSchemaReader } from "../../../models/storage/evidence-schema-admission.js";
import { readRunCheckpoint } from "../../storage/sqlite/run-continuation.js";
import type { z } from "zod";
import { descriptorRuntimeNodes, type AnyWorkflowDescriptor, workflowDryRunSupport, workflowTerminalResultExecution } from "../../../workflow-kit/workflow.js";
import { deriveSchemaHash } from "../../../models/validation/schema-bound-value.js";
import { readRunPreviewResult } from "../../../models/run/result.js";
import { type RunRecord } from "../../../models/run/record.js";
import { type DelegationPlan } from "../../../models/workflow/delegation.js";
import { type AnyWorkflowRef } from "../../../models/workflow/graph.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { DelegationReadReuseSchema, DelegationManifestSchema } from "../../../rules/workflow/dependencies.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import type { RunRecordServiceDependencies } from "./run-record-service.js";
import { CheckpointExpectationSchema, loadCheckpoint, resolveFreshnessBound } from "../../../models/workflow/checkpoint.js";
import { taskImplFingerprint } from "../../../workflow-kit/fingerprints.js";
import { authenticateObservationOrigins } from "./delegation-observations.js";

type ReadContext = { repositories: AuthorityRepositories; dependencies: RunRecordServiceDependencies; schemaReader: EvidenceSchemaReader | undefined };

function fresh({ repositories, dependencies, schemaReader }: ReadContext, run: RunRecord, descriptor: AnyWorkflowDescriptor, path = new Set<string>()): boolean {
  if (path.has(run.envelope.runId)) throw new Error("delegation-reuse-cycle");
  const nextPath = new Set(path).add(run.envelope.runId);
  const support = workflowDryRunSupport(descriptor);
  if (support.state !== "unsupported" || support.reason !== "no-transaction-node") return false;
  for (const node of descriptorRuntimeNodes(descriptor)) {
    if (node.kind !== "task") continue;
    const checkpoint = readRunCheckpoint(repositories,run.envelope,String(node.id),true);
    if (checkpoint === undefined) continue;
    const loaded = loadCheckpoint(checkpoint,CheckpointExpectationSchema.parse({ descriptorVersion: descriptor.version, contractFingerprint: descriptor.contractFingerprint,
      implFingerprint: taskImplFingerprint(node.uses), outputSchemaHash: deriveSchemaHash(node.uses.output,"output") }),node.uses.output);
    if (!loaded.found) return false;
    authenticateObservationOrigins(repositories,descriptor,checkpoint,schemaReader);
    if (checkpoint.provenance.some(fact => {
      const age = dependencies.clock.nowMs() - Date.parse(fact.source === "derived" ? fact.originalObservedAt : fact.observedAt);
      return age < 0 || age > resolveFreshnessBound(node.uses.freshness,fact.path).maxAgeMs;
    })) return false;
  }
  return freshChildren({ repositories, dependencies, schemaReader }, run, nextPath);
}

function freshChildren(read: ReadContext, run: RunRecord, nextPath: Set<string>) {
  const { repositories, dependencies } = read;
  for (const { group } of repositories.dependencies.groups(run.envelope.runId)) for (const member of group.children) {
    if (member.terminal?.state !== "satisfied" || member.terminal.kind !== "ordinary") return false;
    const descriptor = dependencies.resolveDescriptor?.(member.child.envelope.workflow);
    if (descriptor === undefined) throw new Error("delegation-reuse-definition-unavailable");
    if (!fresh(read, member.terminal.run, descriptor, nextPath)) return false;
  }
  return true;
}

function compatibleInput(child: RunRecord, target: AnyWorkflowDescriptor, manifest: z.infer<typeof DelegationManifestSchema>, schemaReader: EvidenceSchemaReader | undefined) {
  return child.input.ingressSchemaHash === manifest.inputSchemaHash
    && (schemaReader?.({ kind: "delegation-input", id: manifest.manifestId }, manifest, manifest.inputSchemaHash, deriveSchemaHash(target.input, "input")) ?? manifest.inputSchemaHash) === deriveSchemaHash(target.input, "input")
    && (schemaReader?.({ kind: "run-input", id: child.envelope.runId }, child.input, child.input.parsed.schemaHash, deriveSchemaHash(target.canonicalInput, "output")) ?? child.input.parsed.schemaHash) === deriveSchemaHash(target.canonicalInput, "output");
}

export function reusableDelegationRead({ repositories, dependencies }: ReadContext,
  manifest: z.infer<typeof DelegationManifestSchema>, planned: DelegationPlan<AnyWorkflowRef>["children"][number],
  target: AnyWorkflowDescriptor) {
  const schemaReader = dependencies.database.runLifecycle.evidenceSchemaHash?.bind(dependencies.database);
  if (planned.sourceRecordIds === undefined) return undefined;
  const group = repositories.dependencies.authenticateGroup(manifest);
  const sourceIndex = group.invocation.children.findIndex(source => source.canonicalInputFingerprint === planned.canonicalInputFingerprint
    && canonicalJsonStringify(source.sourceRecordIds ?? null) === canonicalJsonStringify(planned.sourceRecordIds));
  const member = group.children[sourceIndex];
  if (member === undefined) return undefined;
  const child = member.child;
  if (child.completion?.kind !== "done" || !compatibleChild(child, target, group.invocation)) return undefined;
  if (!compatibleInput(child, target, manifest, schemaReader)) return undefined;
  const read = { repositories, dependencies, schemaReader };
  if (!reusableResult(read, child, target)) return undefined;
  return DelegationReadReuseSchema.parse({ manifestId: manifest.manifestId, dependencyId: member.dependency.dependencyId,
    runId: child.envelope.runId, appliedVersion: child.completion.expectedVersion + 1 });
}

function reusableResult(read: ReadContext, child: RunRecord, target: AnyWorkflowDescriptor) {
  const { repositories, schemaReader } = read;
  const result = repositories.runResults.get(child.envelope.runId);
  if (result === undefined) throw new Error("delegation-reuse-result-unavailable");
  if (readRunPreviewResult(result) !== undefined || (schemaReader?.({ kind: "run-result", id: result.runId }, result, result.resultSchemaHash, workflowTerminalResultExecution(target).schemaHash) ?? result.resultSchemaHash) !== workflowTerminalResultExecution(target).schemaHash) return false;
  return fresh(read, child, target);
}

function compatibleChild(child: RunRecord, target: AnyWorkflowDescriptor,
  invocation: ReturnType<AuthorityRepositories["dependencies"]["authenticateGroup"]>["invocation"]) {
  return child.lifecycle.state === "terminal" && child.lifecycle.outcome === "done"
    && child.envelope.workflow === target.id && child.envelope.descriptorVersion === target.version
    && child.envelope.contractFingerprint === target.contractFingerprint && child.envelope.configSnapshotId === invocation.configSnapshotId
    && child.envelope.configFingerprint === invocation.configFingerprint;
}
