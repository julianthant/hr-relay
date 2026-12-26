import type { EvidenceSchemaReader } from "../storage/evidence-schema-admission.js";
import { z } from "zod";
import { DelegationManifestIdSchema, NodeIdSchema, RunIdSchema } from "../../rules/identity/ids.js";
import type { RunRecord } from "./record.js";
import { RefreshedRunSettlementSchema } from "../../rules/workflow/dependencies.js";
import { childRunOutcomeSchema } from "../workflow/graph.js";
import { deriveSchemaHash } from "../validation/schema-bound-value.js";
import { OathSignatureResultSchema } from "../workflows/oath-signature/result.js";

import { RunResultRecordSchema, terminalEvidenceResult, type RunResultRecord } from "./result-record.js";
import { ChildTerminalDependencySchema, DelegationTerminalDependencySchema } from "./terminal-dependencies.js";
import { isRunPreviewSchemaHash, readRunPreviewResult } from "./result-preview.js";
import type { DelegationTerminalEvidence, RunPreviewResult, TerminalDependencyEvidence } from "./result.js";

function singleDelegationResult(evidence: Extract<TerminalDependencyEvidence, { state: "delegation-resolved" | "child-resolved" }>) {
  if (evidence.state === "child-resolved") return isRunPreviewSchemaHash(evidence.result.resultSchemaHash) ? undefined : RunResultRecordSchema.parse(evidence.result);
  return evidence.manifest.cardinality === "one" && evidence.manifest.join !== "none" && evidence.children.length === 1
    && evidence.children[0]?.run.lifecycle.state === "terminal" && evidence.children[0].run.lifecycle.outcome === "done" && !isRunPreviewSchemaHash(evidence.children[0].result.resultSchemaHash) ? evidence.children[0].result : undefined;
}

export const DelegationPreviewOutputSchema = z.strictObject({
  state: z.literal("delegation-preview"), nodeId: NodeIdSchema, parentRunId: RunIdSchema, manifestId: DelegationManifestIdSchema,
});

export function delegationPreviewSatisfied(edgeId: string, schema: z.ZodType, previews: readonly (RunPreviewResult | undefined)[]): boolean {
  if (edgeId !== "approved-records" || schema !== OathSignatureResultSchema) return true;
  return previews.every(signatureSavePreviewed);
}

export function signatureSavePreviewed(preview: RunPreviewResult | undefined): boolean {
  if (preview?.kind !== "dry-run-preview" || preview.coverage.state !== "full") return false;
  const signature = preview.steps.filter(step => step.nodeId === "signature-save");
  const step = signature[0];
  return signature.length === 1 && step?.state === "transaction-preview" && step.preview.nodeId === step.nodeId;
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

export function assertDelegationChild(evidence: DelegationTerminalEvidence, child: Child, index: number): void {
  const { manifest } = evidence;
  const { run, result } = child;
  const expected = manifest.children[index], envelope = run.envelope;
  if (expected === undefined || envelope.parent?.runId !== evidence.parentRunId || envelope.parent.edgeId !== evidence.edgeId
    || envelope.itemId !== expected.childItemId || result.runId !== envelope.runId || result.workflowId !== envelope.workflow
    || result.attempt !== envelope.attempt || result.descriptorVersion !== envelope.descriptorVersion || result.contractFingerprint !== envelope.contractFingerprint
    || result.configSnapshotId !== envelope.configSnapshotId || result.configFingerprint !== envelope.configFingerprint) throw new Error("delegation-outcome-child-mismatch");
}

export function completedDelegationChild(child: Child, manifest: DelegationTerminalEvidence["manifest"], schema: z.ZodType, schemaReader?: EvidenceSchemaReader) {
  const { run, result } = child;
  const { envelope } = run;
  const identity = { runId: envelope.runId, itemId: envelope.itemId }, terminal = terminalEvidenceResult(result);
  if (terminal !== undefined || run.completion?.kind !== "done" || run.completion.resultDigest !== result.resultDigest) throw new Error("delegation-outcome-result-mismatch");
  const preview = readRunPreviewResult(result);
  if (preview !== undefined) {
    if (!envelope.dryRun) throw new Error("delegation-preview-dry-run-required");
    return { state: "previewed" as const, ...identity, preview };
  }
  if (result.resultSchemaHash !== manifest.resultSchemaHash) throw new Error("delegation-outcome-result-mismatch");
  const expectedHash = deriveSchemaHash(schema, "output");
  const admittedHash = schemaReader?.({ kind: "run-result", id: result.runId }, result, result.resultSchemaHash, expectedHash);
  if ((admittedHash ?? result.resultSchemaHash) !== expectedHash) throw new Error("delegation-outcome-result-mismatch");
  return childRunOutcomeSchema(schema).parse({ state: "done", ...identity, output: result.result.value });
}
