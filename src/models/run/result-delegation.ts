import type { EvidenceSchemaReader } from "../storage/evidence-schema-admission.js";
import { z } from "zod";
import { DelegationManifestIdSchema, NodeIdSchema, RunIdSchema } from "../../rules/identity/ids.js";
import type { RunRecord } from "./record.js";
import { RefreshedRunSettlementSchema, delegationJoinDisposition } from "../../rules/workflow/dependencies.js";
import { childRunOutcomeSchema, DelegationManifestRefSchema } from "../workflow/graph.js";
import { deriveSchemaHash } from "../validation/schema-bound-value.js";

import { RunResultRecordSchema, terminalEvidenceResult, type RunResultRecord } from "./result-record.js";
import { ChildTerminalDependencySchema, DelegationTerminalDependencySchema } from "./terminal-dependencies.js";
import { isRunPreviewSchemaHash, readRunPreviewResult } from "./result-preview.js";
import type { DelegationEvidenceResolution, DelegationTerminalEvidence, TerminalDependencyEvidence } from "./result.js";

export function singleDelegationResult(evidence: Extract<TerminalDependencyEvidence, { state: "delegation-resolved" | "child-resolved" }>) {
  if (evidence.state === "child-resolved") return isRunPreviewSchemaHash(evidence.result.resultSchemaHash) ? undefined : RunResultRecordSchema.parse(evidence.result);
  return evidence.manifest.cardinality === "one" && evidence.manifest.join !== "none" && evidence.children.length === 1
    && evidence.children[0]?.run.lifecycle.state === "terminal" && evidence.children[0].run.lifecycle.outcome === "done" && !isRunPreviewSchemaHash(evidence.children[0].result.resultSchemaHash) ? evidence.children[0].result : undefined;
}

export const DelegationPreviewOutputSchema = z.strictObject({
  state: z.literal("delegation-preview"), nodeId: NodeIdSchema, parentRunId: RunIdSchema, manifestId: DelegationManifestIdSchema,
});
export class DelegationOutcomePolicyUnsatisfiedError extends Error {
  readonly code = "DELEGATION_OUTCOME_POLICY_UNSATISFIED";
  constructor() {
    super("delegation-outcome-policy-unsatisfied");
    this.name = "DelegationOutcomePolicyUnsatisfiedError";
  }
}

export function resolveDelegationEvidenceOutput(evidence: Extract<TerminalDependencyEvidence, { state: "delegation-resolved" }>, schema: z.ZodType, schemaReader?: EvidenceSchemaReader): DelegationEvidenceResolution {
  const { manifest } = evidence;
  if (manifest.parentRunId !== evidence.parentRunId || manifest.edgeId !== evidence.edgeId) throw new Error("delegation-outcome-manifest-mismatch");
  if (manifest.join === "none") {
    if (evidence.children.length !== 0) throw new Error("delegation-dispatch-has-terminal-members");
    return { kind: "ordinary", output: DelegationManifestRefSchema.parse({ manifestId: manifest.manifestId, edgeId: manifest.edgeId, childCount: manifest.children.length }) };
  }
  if (manifest.children.length !== evidence.children.length) throw new Error("delegation-outcome-membership-mismatch");
  const outcomes = evidence.children.map((child, index) => {
    const { run, result, cancellation } = child;
    const envelope = run.envelope;
    assertChild(evidence, child, index);
    if (run.lifecycle.state !== "terminal") throw new Error("delegation-outcome-child-mismatch");
    if (run.lifecycle.outcome === "done") return completedChild(child, manifest, schema, schemaReader);
    const identity = { runId: envelope.runId, itemId: envelope.itemId }, terminal = terminalEvidenceResult(result);
    if (run.lifecycle.outcome === "failed" && terminal?.kind === "failed-evidence" && terminal.authorization.failureId === run.lifecycle.failureId) return childRunOutcomeSchema(schema).parse({ state: "failed", ...identity, failureId: run.lifecycle.failureId });
    if (run.lifecycle.outcome === "cancelled" && terminal?.kind === "lifecycle-evidence" && terminal.outcome === "cancelled" && cancellation !== undefined) return childRunOutcomeSchema(schema).parse({ state: "cancelled", ...identity, ...cancellation });
    throw new Error("delegation-outcome-terminal-proof-unavailable");
  });
  if (delegationJoinDisposition(manifest, outcomes.map(outcome => outcome.state === "previewed" ? "done" : outcome.state)) !== "satisfied") throw new DelegationOutcomePolicyUnsatisfiedError();
  if (outcomes.some(outcome => outcome.state === "previewed")) {
    if (evidence.children.some(child => !child.run.envelope.dryRun)) throw new Error("delegation-preview-dry-run-required");
    return { kind: "preview", output: DelegationPreviewOutputSchema.parse({ state: "delegation-preview", nodeId: evidence.nodeId,
      parentRunId: evidence.parentRunId, manifestId: manifest.manifestId }) };
  }
  return { kind: "ordinary", output: manifest.cardinality === "one" ? outcomes[0] : outcomes };
}

export function delegationEvidenceOutput(evidence: Extract<TerminalDependencyEvidence, { state: "delegation-resolved" }>, schema: z.ZodType, schemaReader?: EvidenceSchemaReader): unknown {
  const resolution = resolveDelegationEvidenceOutput(evidence, schema, schemaReader);
  if (resolution.kind === "preview") throw new Error("delegation-preview-is-not-workflow-output");
  return resolution.output;
}

export function refreshedRunSettlement(run: RunRecord, result: RunResultRecord): z.infer<typeof RefreshedRunSettlementSchema> | undefined {
  if (run.delegationRefresh === undefined) return undefined;
  const evidence = terminalEvidenceResult(result);
  const appliedVersion = run.completion === undefined
    ? evidence?.kind === "lifecycle-evidence" ? evidence.appliedVersion : undefined : run.completion.expectedVersion + 1;
  return RefreshedRunSettlementSchema.parse({ commandId: run.delegationRefresh.commandId, appliedVersion });
}

export function delegationDependencyRecord(evidence: Extract<TerminalDependencyEvidence, { state: "delegation-resolved" }>): z.infer<typeof DelegationTerminalDependencySchema> {
  const single = singleDelegationResult(evidence);
  return DelegationTerminalDependencySchema.parse({ state: evidence.state, nodeId: evidence.nodeId, parentRunId: evidence.parentRunId,
    edgeId: evidence.edgeId, invocationCommandId: evidence.invocationCommandId, manifest: evidence.manifest,
    members: evidence.children.map(({ run, result }, index) => ({ dependencyId: evidence.manifest.children[index]?.dependencyId,
      runId: run.envelope.runId, itemId: run.envelope.itemId, workflowId: run.envelope.workflow, attempt: run.envelope.attempt,
      descriptorVersion: run.envelope.descriptorVersion, contractFingerprint: run.envelope.contractFingerprint,
      resultSchemaHash: result.resultSchemaHash, resultDigest: result.resultDigest, dependencyDigest: result.dependencyDigest,
      lifecycle: run.lifecycle.state === "terminal" ? run.lifecycle.outcome : undefined,
      ...(run.delegationRefresh === undefined ? {} : { settlement: refreshedRunSettlement(run,result) }) })),
    ...(single?.operationSources === undefined ? {} : { operationSources: single.operationSources }),
    ...(single?.operationLineage === undefined ? {} : { operationLineage: single.operationLineage }) });
}

export function terminalDelegationDependencyRecord(evidence: Extract<TerminalDependencyEvidence, { state: "delegation-resolved" }>): z.infer<typeof ChildTerminalDependencySchema> | z.infer<typeof DelegationTerminalDependencySchema> {
  const single = singleDelegationResult(evidence);
  const child = evidence.children[0]?.run;
  if (evidence.manifest.revision !== undefined || evidence.manifest.cardinality !== "one" || evidence.manifest.join !== "one" || single === undefined || child === undefined) return delegationDependencyRecord(evidence);
  return ChildTerminalDependencySchema.parse({ state: "child-resolved", nodeId: evidence.nodeId, parentRunId: evidence.parentRunId,
    edgeId: evidence.edgeId, child: { runId: child.envelope.runId, itemId: child.envelope.itemId, workflowId: child.envelope.workflow,
      attempt: child.envelope.attempt, descriptorVersion: child.envelope.descriptorVersion, contractFingerprint: child.envelope.contractFingerprint,
      resultSchemaHash: single.resultSchemaHash, resultDigest: single.resultDigest, dependencyDigest: single.dependencyDigest,
      ...(child.delegationRefresh === undefined ? {} : { settlement: refreshedRunSettlement(child,single) }) },
    ...(single.operationSources === undefined ? {} : { operationSources: single.operationSources }),
    ...(single.operationLineage === undefined ? {} : { operationLineage: single.operationLineage }) });
}

type Child = DelegationTerminalEvidence["children"][number];

function assertChild(evidence: DelegationTerminalEvidence, child: Child, index: number): void {
  const { manifest } = evidence;
  const { run, result } = child;
  const expected = manifest.children[index], envelope = run.envelope;
  if (expected === undefined || envelope.parent?.runId !== evidence.parentRunId || envelope.parent.edgeId !== evidence.edgeId
    || envelope.itemId !== expected.childItemId || result.runId !== envelope.runId || result.workflowId !== envelope.workflow
    || result.attempt !== envelope.attempt || result.descriptorVersion !== envelope.descriptorVersion || result.contractFingerprint !== envelope.contractFingerprint
    || result.configSnapshotId !== envelope.configSnapshotId || result.configFingerprint !== envelope.configFingerprint) throw new Error("delegation-outcome-child-mismatch");
}

function completedChild(child: Child, manifest: DelegationTerminalEvidence["manifest"], schema: z.ZodType, schemaReader?: EvidenceSchemaReader) {
  const { run, result } = child;
  const { envelope } = run;
  const identity = { runId: envelope.runId, itemId: envelope.itemId }, terminal = terminalEvidenceResult(result);
  if (terminal !== undefined || run.completion?.kind !== "done" || run.completion.resultDigest !== result.resultDigest) throw new Error("delegation-outcome-result-mismatch");
  const preview = readRunPreviewResult(result);
  if (preview !== undefined) {
    if (!envelope.dryRun) throw new Error("delegation-preview-dry-run-required");
    return { state: "previewed" as const, ...identity };
  }
  if (result.resultSchemaHash !== manifest.resultSchemaHash || (schemaReader?.({ kind: "run-result", id: result.runId }, result, result.resultSchemaHash, deriveSchemaHash(schema, "output")) ?? result.resultSchemaHash) !== deriveSchemaHash(schema, "output")) throw new Error("delegation-outcome-result-mismatch");
  return childRunOutcomeSchema(schema).parse({ state: "done", ...identity, output: result.result.value });
}
