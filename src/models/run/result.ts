import { valueFreeProtectedData } from "../write-safety/protected-input.js";
import { z } from "zod";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import {
  CommandIdSchema,
  DelegationEdgeIdSchema,
  FingerprintSchema,
  IsoInstantSchema,
  ItemIdSchema,
  NodeIdSchema,
  PositiveIntSchema,
  RunIdSchema,
  WorkflowIdSchema,
} from "../../rules/identity/ids.js";
import type { Fingerprint } from "../../rules/identity/ids.js";
import { RunRecordSchema } from "./record.js";
import { delegationJoinDisposition, DelegationManifestSchema } from "../../rules/workflow/dependencies.js";
import { childRunOutcomeSchema, DelegationManifestRefSchema } from "../workflow/graph.js";
import type { EvidenceSchemaReader } from "../storage/evidence-schema-admission.js";
import { SchemaBoundCanonicalValueSchema } from "../validation/schema-bound-value.js";
import { sha256Hex } from "../../rules/validation/sha256.js";
import { RunCheckpointRecordSchema } from "../workflow/checkpoint.js";
import { GateResultRecordSchema } from "../workflow/gates.js";
import { DelegationCancellationActorSchema } from "../workflow/delegation-policy.js";
import { TerminalNotRunReasonSchema } from "./lifecycle-vocabulary.js";

import { RunResultRecordSchema, terminalEvidenceResult } from "./result-record.js";
import { assertDelegationChild, completedDelegationChild, DelegationPreviewOutputSchema, delegationPreviewSatisfied } from "./result-delegation.js";
import { RunDelegatedDryRunPreviewResultSchema, RunPublicationDryRunPreviewResultSchema, type RunDryRunPreviewResult } from "./result-preview.js";

export {
  RunDryRunPreviewResultSchema,
  RunDelegatedDryRunPreviewResultSchema,
  RunPublicationDryRunPreviewResultSchema,
  AnyRunPreviewStepSchema,
  isRunPreviewSchemaHash,
  readRunPreviewResult,
} from "./result-preview.js";
export {
  ChildTerminalDependencySchema,
  DelegationTerminalDependencySchema,
  terminalGateDependencyRecord,
  TerminalDependencyRecordSchema,
  deriveTerminalDependencyDigest,
  type TerminalNotRunReason,
  type TerminalDependencyRecord,
} from "./terminal-dependencies.js";
export {
  RunTerminalEvidenceResultSchema,
  deriveTerminalFailureDigest,
  terminalEvidenceResult,
  createRunTerminalEvidenceResult,
  deriveRunResultDigest,
  RunResultRecordSchema,
  type RunResultRecord,
} from "./result-record.js";
export {
  refreshedRunSettlement,
  delegationDependencyRecord,
  terminalDelegationDependencyRecord,
} from "./result-delegation.js";

export const DelegationTerminalEvidenceSchema = z.strictObject({
    state: z.literal("delegation-resolved"), nodeId: NodeIdSchema,
    parentRunId: RunIdSchema, edgeId: DelegationEdgeIdSchema, invocationCommandId: CommandIdSchema,
    manifest: DelegationManifestSchema,
    children: z.array(z.strictObject({ run: z.lazy(() => RunRecordSchema), result: z.lazy(() => RunResultRecordSchema),
      cancellation: z.strictObject({ cancelledBy: DelegationCancellationActorSchema, reason: z.string().min(1) }).optional() })),
  });
export type DelegationTerminalEvidence = z.infer<typeof DelegationTerminalEvidenceSchema>;

export const TerminalDependencyEvidenceSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("gate-resolved"), nodeId: NodeIdSchema, gate: GateResultRecordSchema }),
  DelegationTerminalEvidenceSchema,
  z.strictObject({
    state: z.literal("child-resolved"), nodeId: NodeIdSchema,
    parentRunId: RunIdSchema, edgeId: DelegationEdgeIdSchema,
    childRun: z.strictObject({ runId: RunIdSchema, itemId: ItemIdSchema, workflowId: WorkflowIdSchema, attempt: PositiveIntSchema,
      descriptorVersion: PositiveIntSchema, contractFingerprint: FingerprintSchema,
      lifecycle: z.literal("done") }),
    result: z.lazy(() => RunResultRecordSchema),
  }),
  z.strictObject({
    state: z.literal("resolved"),
    nodeId: NodeIdSchema,
    checkpoint: RunCheckpointRecordSchema,
  }),
  z.strictObject({
    state: z.literal("not-run"),
    nodeId: NodeIdSchema,
    reason: TerminalNotRunReasonSchema,
  }),
  z.strictObject({
    state: z.literal("asserted"),
    nodeId: NodeIdSchema,
    step: z.string().min(1),
    assertedAt: IsoInstantSchema,
    output: SchemaBoundCanonicalValueSchema,
  }),
]);

export function deriveCheckpointOutputDigest(output: unknown): Fingerprint {
  return FingerprintSchema.parse(sha256Hex(
    `hrauto:checkpoint-output:v1\0${canonicalJsonStringify(valueFreeProtectedData(output))}`,
  ));
}

export function deriveCheckpointProvenanceDigest(provenance: unknown): Fingerprint {
  return FingerprintSchema.parse(sha256Hex(
    `hrauto:checkpoint-provenance:v1\0${canonicalJsonStringify(provenance)}`,
  ));
}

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
    assertDelegationChild(evidence, child, index);
    if (run.lifecycle.state !== "terminal") throw new Error("delegation-outcome-child-mismatch");
    if (run.lifecycle.outcome === "done") return completedDelegationChild(child, manifest, schema, schemaReader);
    const identity = { runId: envelope.runId, itemId: envelope.itemId }, terminal = terminalEvidenceResult(result);
    if (run.lifecycle.outcome === "failed" && terminal?.kind === "failed-evidence" && terminal.authorization.failureId === run.lifecycle.failureId) return childRunOutcomeSchema(schema).parse({ state: "failed", ...identity, failureId: run.lifecycle.failureId });
    if (run.lifecycle.outcome === "cancelled" && terminal?.kind === "lifecycle-evidence" && terminal.outcome === "cancelled" && cancellation !== undefined) return childRunOutcomeSchema(schema).parse({ state: "cancelled", ...identity, ...cancellation });
    throw new Error("delegation-outcome-terminal-proof-unavailable");
  });
  if (delegationJoinDisposition(manifest, outcomes.map(outcome => outcome.state === "previewed" ? "done" : outcome.state)) !== "satisfied") throw new DelegationOutcomePolicyUnsatisfiedError();
  if (outcomes.some(outcome => outcome.state === "previewed")) {
    if (evidence.children.some(child => !child.run.envelope.dryRun)) throw new Error("delegation-preview-dry-run-required");
    const previews = outcomes.map(outcome => outcome.state === "previewed" ? outcome.preview : undefined);
    if (!delegationPreviewSatisfied(schema, evidence.children, previews)) throw new DelegationOutcomePolicyUnsatisfiedError();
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

export type RunPreviewResult = RunDryRunPreviewResult | z.infer<typeof RunDelegatedDryRunPreviewResultSchema>
  | z.infer<typeof RunPublicationDryRunPreviewResultSchema>;
export type RunPreviewStep = RunPreviewResult["steps"][number];
export type TerminalDependencyEvidence = z.infer<typeof TerminalDependencyEvidenceSchema>;
export type DelegationEvidenceResolution = Readonly<{ kind: "ordinary"; output: unknown }>
  | Readonly<{ kind: "preview"; output: z.infer<typeof DelegationPreviewOutputSchema> }>;
