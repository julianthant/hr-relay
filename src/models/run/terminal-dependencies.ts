import { ContractFieldPathSchema } from "../task/task-contract.js";
import { DeclaredActionIdentitySchema, OperationInputLineageSchema } from "../workflow/operation-action-identity.js";
import { z } from "zod";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import {
  CommandIdSchema,
  DelegationEdgeIdSchema,
  DependencyIdSchema,
  FingerprintSchema,
  GateIdSchema,
  IsoInstantSchema,
  ItemIdSchema,
  NodeIdSchema,
  PositiveIntSchema,
  RunIdSchema,
  WorkflowIdSchema,
} from "../../rules/identity/ids.js";
import type { Fingerprint } from "../../rules/identity/ids.js";
import { DelegationManifestSchema, RefreshedRunSettlementSchema, delegationJoinDisposition } from "../../rules/workflow/dependencies.js";
import { sha256Hex } from "../../rules/validation/sha256.js";
import { GateResultRecordSchema, deriveGateResultCheckpointFingerprint, type GateResultRecord } from "../workflow/gates.js";
import { RunOutcomeSchema, TerminalNotRunReasonSchema } from "./lifecycle-vocabulary.js";

import { isRunPreviewSchemaHash } from "./result-preview.js";

export const ResolvedTerminalDependencySchema = z.strictObject({
  state: z.literal("resolved"),
  nodeId: NodeIdSchema,
  checkpoint: z.strictObject({
    workflowId: WorkflowIdSchema,
    itemId: ItemIdSchema,
    attempt: PositiveIntSchema,
    claimGeneration: PositiveIntSchema,
    runId: RunIdSchema,
  }),
  outputSchemaHash: FingerprintSchema,
  descriptorVersion: PositiveIntSchema,
  contractFingerprint: FingerprintSchema,
  implFingerprint: FingerprintSchema,
  outputDigest: FingerprintSchema,
  provenanceDigest: FingerprintSchema,
  operationSources: z.array(z.strictObject({ path: ContractFieldPathSchema, identity: DeclaredActionIdentitySchema })).optional(),
});

export const NotRunTerminalDependencySchema = z.strictObject({
  state: z.literal("not-run"),
  nodeId: NodeIdSchema,
  reason: TerminalNotRunReasonSchema,
});

export const AssertedTerminalDependencySchema = z.strictObject({
  state: z.literal("asserted"),
  nodeId: NodeIdSchema,
  step: z.string().min(1),
  assertedAt: IsoInstantSchema,
  outputSchemaHash: FingerprintSchema,
  outputDigest: FingerprintSchema,
});

export const ChildTerminalDependencySchema = z.strictObject({
  state: z.literal("child-resolved"),
  nodeId: NodeIdSchema,
  parentRunId: RunIdSchema,
  edgeId: DelegationEdgeIdSchema,
  child: z.strictObject({
    runId: RunIdSchema, itemId: ItemIdSchema, workflowId: WorkflowIdSchema,
    settlement: RefreshedRunSettlementSchema.optional(),
    attempt: PositiveIntSchema, descriptorVersion: PositiveIntSchema,
    contractFingerprint: FingerprintSchema, resultSchemaHash: FingerprintSchema,
    resultDigest: FingerprintSchema, dependencyDigest: FingerprintSchema,
  }),
  operationSources: z.array(z.strictObject({ path: ContractFieldPathSchema, identity: DeclaredActionIdentitySchema })).optional(),
  operationLineage: z.array(z.strictObject({ path: ContractFieldPathSchema, inputs: z.array(OperationInputLineageSchema).min(1) })).optional(),
});

export const DelegationTerminalMemberSchema = z.strictObject({
  dependencyId: DependencyIdSchema,
  settlement: RefreshedRunSettlementSchema.optional(),
  runId: RunIdSchema, itemId: ItemIdSchema, workflowId: WorkflowIdSchema,
  attempt: PositiveIntSchema, descriptorVersion: PositiveIntSchema,
  contractFingerprint: FingerprintSchema, resultSchemaHash: FingerprintSchema,
  resultDigest: FingerprintSchema, dependencyDigest: FingerprintSchema,
  lifecycle: RunOutcomeSchema.extract(["done", "failed", "cancelled"]),
});

const DelegationReceiptSchema = z.strictObject({
  state: z.literal("delegation-resolved"), nodeId: NodeIdSchema,
  parentRunId: RunIdSchema, edgeId: DelegationEdgeIdSchema, invocationCommandId: CommandIdSchema,
  manifest: DelegationManifestSchema,
  members: z.array(DelegationTerminalMemberSchema),
  operationSources: z.array(z.strictObject({ path: ContractFieldPathSchema, identity: DeclaredActionIdentitySchema })).optional(),
  operationLineage: z.array(z.strictObject({ path: ContractFieldPathSchema, inputs: z.array(OperationInputLineageSchema).min(1) })).optional(),
});

export const DelegationTerminalDependencySchema = DelegationReceiptSchema.superRefine((receipt, context) => {
  const { manifest } = receipt;
  const expected = manifest.join === "none" ? [] : manifest.children;
  if (manifest.parentRunId !== receipt.parentRunId || manifest.edgeId !== receipt.edgeId
    || expected.length !== receipt.members.length
    || new Set(receipt.members.map(member => member.runId)).size !== receipt.members.length
    || receipt.members.some((member, index) => member.dependencyId !== expected[index]?.dependencyId
      || member.itemId !== expected[index]?.childItemId || member.runId === receipt.parentRunId
      || member.lifecycle === "done" && member.resultSchemaHash !== manifest.resultSchemaHash && !isRunPreviewSchemaHash(member.resultSchemaHash))
    || delegationJoinDisposition(manifest, receipt.members.map(member => member.lifecycle)) !== "satisfied") {
    context.addIssue({ code: "custom", message: "delegation terminal membership or join mismatch" });
  }
  const single = singleDelegationMember(receipt) !== undefined;
  if (!single && (receipt.operationSources !== undefined || receipt.operationLineage !== undefined)) {
    context.addIssue({ code: "custom", message: "group terminal evidence cannot manufacture single-result lineage" });
  }
});

export const GateTerminalDependencySchema = z.strictObject({
  state: z.literal("gate-resolved"),
  nodeId: NodeIdSchema,
  gate: z.strictObject({ runId: RunIdSchema, gateId: GateIdSchema }),
  resultSchemaHash: FingerprintSchema,
  checkpointFingerprint: FingerprintSchema,
  recordDigest: FingerprintSchema,
});

export function terminalGateDependencyRecord(nodeId: z.infer<typeof NodeIdSchema>, input: GateResultRecord) {
  const gate = GateResultRecordSchema.parse(input);
  if (gate.nodeId !== nodeId || String(gate.gateId) !== String(nodeId)
    || gate.checkpointFingerprint !== deriveGateResultCheckpointFingerprint(gate.result)) throw new Error("terminal-gate-dependency-binding-mismatch");
  return GateTerminalDependencySchema.parse({ state: "gate-resolved", nodeId,
    gate: { runId: gate.runId, gateId: gate.gateId }, resultSchemaHash: gate.result.schemaHash,
    checkpointFingerprint: gate.checkpointFingerprint,
    recordDigest: sha256Hex(`hrauto:terminal-gate:v1\0${canonicalJsonStringify(gate)}`) });
}

export const TerminalDependencyRecordSchema = z.discriminatedUnion("state", [
  ResolvedTerminalDependencySchema,
  NotRunTerminalDependencySchema,
  AssertedTerminalDependencySchema,
  ChildTerminalDependencySchema,
  DelegationTerminalDependencySchema,
  GateTerminalDependencySchema,
]);

export function deriveTerminalDependencyDigest(dependencies: unknown): Fingerprint {
  const parsed = z.array(TerminalDependencyRecordSchema).parse(dependencies);
  return FingerprintSchema.parse(sha256Hex(
    `hrauto:run-result-dependencies:v1\0${canonicalJsonStringify(parsed)}`,
  ));
}

export type TerminalNotRunReason = z.infer<typeof TerminalNotRunReasonSchema>;
export type TerminalDependencyRecord = z.infer<typeof TerminalDependencyRecordSchema>;
export function singleDelegationMember(dependency: z.infer<typeof DelegationReceiptSchema>) {
  const member = dependency.members[0];
  return dependency.manifest.cardinality === "one" && dependency.manifest.join !== "none" && dependency.members.length === 1 && member?.lifecycle === "done" && !isRunPreviewSchemaHash(member.resultSchemaHash) ? member : undefined;
}
