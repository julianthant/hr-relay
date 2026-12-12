import { RunContinuationSchema } from "./continuation.js";
import { ContractFieldPathSchema } from "../task/task-contract.js";
import { DeclaredActionIdentitySchema, OperationInputLineageSchema } from "../workflow/operation-action-identity.js";
import { valueFreeProtectedData } from "../write-safety/protected-input.js";
import { z } from "zod";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import {
  CommandIdSchema, CommandAuditIdSchema, ConfigSnapshotIdSchema,
  FingerprintSchema,
  IsoInstantSchema,
  PositiveIntSchema,
  RunIdSchema,
  WorkflowIdSchema,
} from "../../rules/identity/ids.js";
import type { Fingerprint } from "../../rules/identity/ids.js";
import { FailureTerminalAuthorizationRecordSchema } from "./terminal-authorization.js";
import type { PredecessorRunRecord } from "./record.js";
import { FailureRecordSchema, type FailureRecord } from "../trust/failure.js";
import { deriveSchemaHash, SchemaBoundCanonicalValueSchema } from "../validation/schema-bound-value.js";
import { sha256Hex } from "../../rules/validation/sha256.js";
import { RunOutcomeSchema } from "./lifecycle-vocabulary.js";

import { TerminalDependencyRecordSchema, deriveTerminalDependencyDigest } from "./terminal-dependencies.js";
import { refineOperations } from "./result-operations.js";

export const RunTerminalEvidenceResultSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("failed-evidence"),
    authorization: FailureTerminalAuthorizationRecordSchema,
    failureDigest: FingerprintSchema,
  }),
  z.strictObject({
    kind: z.literal("lifecycle-evidence"),
    outcome: RunOutcomeSchema.extract(["cancelled", "discarded", "superseded"]),
    commandId: CommandIdSchema,
    auditId: CommandAuditIdSchema,
    requestFingerprint: FingerprintSchema,
    appliedVersion: PositiveIntSchema,
  }),
]);
export const RUN_TERMINAL_EVIDENCE_SCHEMA_HASH = deriveSchemaHash(RunTerminalEvidenceResultSchema, "output");
export type RunTerminalEvidenceResult = z.infer<typeof RunTerminalEvidenceResultSchema>;

const terminalEvidenceSchemaHashes: ReadonlySet<string> = new Set([
  "491980e23e4128e69e199f95f6a56ef735cc08e5419b2c5d587143e2621d18ec",
  "375dea61ba605dd18f3df49745fa9d8f03eef3328af8a8ca446c877b658b6f94",
  RUN_TERMINAL_EVIDENCE_SCHEMA_HASH,
]);

export function deriveTerminalFailureDigest(failure: FailureRecord): Fingerprint {
  return FingerprintSchema.parse(sha256Hex(`hrauto:terminal-failure:v1\0${canonicalJsonStringify(FailureRecordSchema.parse(failure))}`));
}

export function terminalEvidenceResult(record: RunResultRecord): RunTerminalEvidenceResult | undefined {
  if (!terminalEvidenceSchemaHashes.has(record.resultSchemaHash)) return undefined;
  if (record.result.schemaHash !== record.resultSchemaHash) throw new Error("terminal-evidence-schema-identity-mismatch");
  return RunTerminalEvidenceResultSchema.parse(record.result.value);
}

export function createRunTerminalEvidenceResult(run: PredecessorRunRecord, evidence: RunTerminalEvidenceResult): RunResultRecord {
  if (run.lifecycle.state !== "terminal" || run.lifecycle.outcome === "done" || run.lifecycle.outcome === "interrupted") {
    throw new Error("terminal-evidence-run-state-invalid");
  }
  const value = RunTerminalEvidenceResultSchema.parse(evidence);
  if (value.kind === "failed-evidence" ? run.lifecycle.outcome !== "failed"
    : run.lifecycle.outcome !== value.outcome || run.version < value.appliedVersion) throw new Error("terminal-evidence-outcome-mismatch");
  const dependencies: RunResultRecord["dependencies"] = [];
  return RunResultRecordSchema.parse({
    ...(run.envelope.continuation === undefined ? {} : { continuation: run.envelope.continuation }),
    runId: run.envelope.runId, attempt: run.envelope.attempt, workflowId: run.envelope.workflow,
    descriptorVersion: run.envelope.descriptorVersion, contractFingerprint: run.envelope.contractFingerprint,
    configFingerprint: run.envelope.configFingerprint, configSnapshotId: run.envelope.configSnapshotId,
    resultSchemaHash: RUN_TERMINAL_EVIDENCE_SCHEMA_HASH,
    result: { schemaHash: RUN_TERMINAL_EVIDENCE_SCHEMA_HASH, value }, resultDigest: deriveRunResultDigest({ schemaHash: RUN_TERMINAL_EVIDENCE_SCHEMA_HASH, value }),
    dependencies, dependencyDigest: deriveTerminalDependencyDigest(dependencies), createdAt: run.lifecycle.endedAt,
  });
}

export function deriveRunResultDigest(result: unknown): Fingerprint {
  return FingerprintSchema.parse(sha256Hex(
    `hrauto:run-result:v1\0${canonicalJsonStringify(valueFreeProtectedData(result))}`,
  ));
}

export const RunResultRecordSchema = z.strictObject({
  continuation: RunContinuationSchema.optional(),
  runId: RunIdSchema,
  attempt: PositiveIntSchema,
  workflowId: WorkflowIdSchema,
  descriptorVersion: PositiveIntSchema,
  contractFingerprint: FingerprintSchema,
  configFingerprint: FingerprintSchema,
  configSnapshotId: ConfigSnapshotIdSchema,
  resultSchemaHash: FingerprintSchema,
  result: SchemaBoundCanonicalValueSchema,
  resultDigest: FingerprintSchema,
  operationSources: z.array(z.strictObject({ path: ContractFieldPathSchema, identity: DeclaredActionIdentitySchema })).optional(),
  operationSourceDigest: FingerprintSchema.optional(),
  operationLineage: z.array(z.strictObject({ path: ContractFieldPathSchema, inputs: z.array(OperationInputLineageSchema).min(1) })).optional(),
  operationLineageDigest: FingerprintSchema.optional(),
  dependencies: z.array(TerminalDependencyRecordSchema),
  dependencyDigest: FingerprintSchema,
  createdAt: IsoInstantSchema,
}).superRefine((record, context) => {
  refineTerminalEvidence(record, context);
  refineOperations(record, context);
  refineDigests(record, context);
  refineDependencies(record, context);
  refineCheckpoints(record, context);
});
export type RunResultRecord = z.infer<typeof RunResultRecordSchema>;

function refineTerminalEvidence(record: RunResultRecord, context: z.RefinementCtx): void {
  if (terminalEvidenceSchemaHashes.has(record.resultSchemaHash)) {
    const evidence = RunTerminalEvidenceResultSchema.safeParse(record.result.value);
    if (!evidence.success || record.dependencies.length !== 0 || record.operationSources !== undefined
      || record.operationLineage !== undefined || record.result.protectedBindings !== undefined) {
      context.addIssue({ code: "custom", message: "terminal evidence is not a derived workflow output" });
    } else if (evidence.data.kind === "failed-evidence") {
      const owner = evidence.data.authorization;
      if (owner.runId !== record.runId || owner.workflowId !== record.workflowId || owner.attempt !== record.attempt
        || owner.descriptorVersion !== record.descriptorVersion || owner.contractFingerprint !== record.contractFingerprint
        || owner.authorizedAt !== record.createdAt) context.addIssue({ code: "custom", message: "terminal failure evidence identity mismatch" });
    }
  }
}

function refineDigests(record: RunResultRecord, context: z.RefinementCtx): void {
  if (record.result.schemaHash !== record.resultSchemaHash) {
    context.addIssue({
      code: "custom",
      path: ["result", "schemaHash"],
      message: "terminal result schema hash must equal resultSchemaHash",
    });
  }
  if (record.resultDigest !== deriveRunResultDigest(record.result)
    && record.resultDigest !== sha256Hex(`hrauto:run-result:v1\0${canonicalJsonStringify(record.result)}`)) {
    context.addIssue({
      code: "custom",
      path: ["resultDigest"],
      message: "terminal result digest must match the exact schema-bound canonical result",
    });
  }
  if (record.dependencyDigest !== deriveTerminalDependencyDigest(record.dependencies)) {
    context.addIssue({
      code: "custom",
      path: ["dependencyDigest"],
      message: "terminal dependency digest must match the ordered dependency identities",
    });
  }
}

function refineDependencies(record: RunResultRecord, context: z.RefinementCtx): void {
  const nodeIds = record.dependencies.map(({ nodeId }) => nodeId);
  if (new Set(nodeIds).size !== nodeIds.length) {
    context.addIssue({
      code: "custom",
      path: ["dependencies"],
      message: "terminal dependencies must contain each node identity exactly once",
    });
  }
  for (const [index, dependency] of record.dependencies.entries()) {
    if (dependency.state === "gate-resolved" && (String(dependency.gate.gateId) !== String(dependency.nodeId)
      || dependency.gate.runId !== record.runId && !record.continuation?.gates.some(gate => gate.runId === dependency.gate.runId && gate.nodeId === dependency.nodeId))) {
      context.addIssue({ code: "custom", path: ["dependencies", index], message: "gate terminal dependency belongs to a different run or node" });
    }
    if ((dependency.state === "child-resolved" || dependency.state === "delegation-resolved") && dependency.parentRunId !== record.runId && !record.continuation?.sources.some(source => source.runId === dependency.parentRunId)) {
      context.addIssue({ code: "custom", path: ["dependencies", index], message: "child terminal dependency belongs to a different parent run" });
    }
  }
}

function refineCheckpoints(record: RunResultRecord, context: z.RefinementCtx): void {
  const resolved = record.dependencies.filter((dependency) => dependency.state === "resolved");
  const itemIds = new Set(resolved.map(({ checkpoint }) => checkpoint.itemId));
  if (itemIds.size > 1) {
    context.addIssue({
      code: "custom",
      path: ["dependencies"],
      message: "resolved terminal dependencies must belong to one logical item",
    });
  }
  for (const [index, dependency] of resolved.entries()) {
    if (dependency.checkpoint.workflowId !== record.workflowId) {
      context.addIssue({
        code: "custom",
        path: ["dependencies", index, "checkpoint", "workflowId"],
        message: "resolved terminal dependency workflow must equal the result workflow",
      });
    }
    if (dependency.checkpoint.attempt > record.attempt) {
      context.addIssue({
        code: "custom",
        path: ["dependencies", index, "checkpoint", "attempt"],
        message: "resolved terminal dependency cannot come from a future attempt",
      });
    }
  }
}
