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
import { DelegationManifestSchema } from "../../rules/workflow/dependencies.js";
import { SchemaBoundCanonicalValueSchema } from "../validation/schema-bound-value.js";
import { sha256Hex } from "../../rules/validation/sha256.js";
import { RunCheckpointRecordSchema } from "../workflow/checkpoint.js";
import { GateResultRecordSchema } from "../workflow/gates.js";
import { DelegationCancellationActorSchema } from "../workflow/delegation-policy.js";
import { TerminalNotRunReasonSchema } from "./lifecycle-vocabulary.js";

import { RunResultRecordSchema } from "./result-record.js";
import { DelegationPreviewOutputSchema } from "./result-delegation.js";
import { RunDelegatedDryRunPreviewResultSchema, RunPublicationDryRunPreviewResultSchema, type RunDryRunPreviewResult } from "./result-preview.js";

export {
  RunDryRunPreviewResultSchema,
  type RunDryRunPreviewResult,
  RunPreviewStepSchema,
  RunDelegatedDryRunPreviewResultSchema,
  RunPublicationDryRunPreviewResultSchema,
  AnyRunPreviewStepSchema,
  isRunPreviewSchemaHash,
  readRunPreviewResult,
} from "./result-preview.js";
export {
  ResolvedTerminalDependencySchema,
  NotRunTerminalDependencySchema,
  AssertedTerminalDependencySchema,
  ChildTerminalDependencySchema,
  DelegationTerminalMemberSchema,
  DelegationTerminalDependencySchema,
  GateTerminalDependencySchema,
  terminalGateDependencyRecord,
  TerminalDependencyRecordSchema,
  deriveTerminalDependencyDigest,
  type TerminalNotRunReason,
  type TerminalDependencyRecord,
  singleDelegationMember,
} from "./terminal-dependencies.js";
export {
  RunTerminalEvidenceResultSchema,
  RUN_TERMINAL_EVIDENCE_SCHEMA_HASH,
  type RunTerminalEvidenceResult,
  deriveTerminalFailureDigest,
  terminalEvidenceResult,
  createRunTerminalEvidenceResult,
  deriveRunResultDigest,
  RunResultRecordSchema,
  type RunResultRecord,
} from "./result-record.js";
export {
  singleDelegationResult,
  DelegationPreviewOutputSchema,
  DelegationOutcomePolicyUnsatisfiedError,
  resolveDelegationEvidenceOutput,
  delegationEvidenceOutput,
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

export type RunPreviewResult = RunDryRunPreviewResult | z.infer<typeof RunDelegatedDryRunPreviewResultSchema>
  | z.infer<typeof RunPublicationDryRunPreviewResultSchema>;
export type RunPreviewStep = RunPreviewResult["steps"][number];
export type TerminalDependencyEvidence = z.infer<typeof TerminalDependencyEvidenceSchema>;
export type DelegationEvidenceResolution = Readonly<{ kind: "ordinary"; output: unknown }>
  | Readonly<{ kind: "preview"; output: z.infer<typeof DelegationPreviewOutputSchema> }>;
