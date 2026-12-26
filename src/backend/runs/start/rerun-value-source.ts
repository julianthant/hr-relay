import type { EvidenceSchemaReader } from "../../../models/storage/evidence-schema-admission.js";
import { checkpointRecordKey } from "../../../models/workflow/checkpoint.js";
import { validateRerunSourcePlan, RerunRefusedError } from "./rerun-source.js";
import type { z } from "zod";
import { descriptorRuntimeNodes, type AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import { RunExistenceSchema, type RunExistence } from "../../../models/config/authority.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import type { RerunValuesRequestSchema, RerunValuesRefusalCode } from "../../../models/dashboard/rerun-values.js";
import { deriveSchemaHash } from "../../../models/validation/schema-bound-value.js";
import { projectTransactionOutcome } from "../../../models/workflow/graph.js";
import type { RuntimeFlowNode } from "../../../models/workflow/graph.js";
import type { RunCheckpointRecord } from "../../../models/workflow/checkpoint.js";
import type { RunRecord } from "../../../models/run/record.js";
import { TransactionOutcomeSchema } from "../../../rules/write-safety/write-safety-primitives.js";
import type { AuthorityDatabase } from "../../storage/sqlite/authority-database.js";
import type { VerifyOcrRerunPdf } from "./standalone-ocr-rerun.js";

export interface RerunValuesDependencies {
  readonly reader: { read(runId: string): RunExistence };
  readonly database: Pick<AuthorityDatabase, "authority" | "withAuthorityReadSnapshot"> & { readonly runLifecycle?: Pick<AuthorityDatabase["runLifecycle"], "evidenceSchemaHash"> };
  readonly descriptors: { resolve(workflow: string): AnyWorkflowDescriptor | undefined };
  readonly verifyOcrRerunPdf?: VerifyOcrRerunPdf | undefined;
  readonly executions?: (runId: string) => readonly Readonly<{
    nodeId: string; attempt: number; startedAt?: string; endedAt?: string;
    outcome?: "done" | "failed" | "cancelled" | "discarded" | "skipped" | "interrupted" | "superseded";
  }>[];
}
export class SourceRefused extends Error {
  constructor(readonly code: RerunValuesRefusalCode) { super(`RERUN_VALUES_${code}`); }
}
export function refuse(code: RerunValuesRefusalCode): never { throw new SourceRefused(code); }

function validateCheckpoint(checkpoint: RunCheckpointRecord, node: RuntimeFlowNode, schemaReader?: EvidenceSchemaReader): void {
  const schema = node.kind === "task" ? node.uses.output : node.kind === "transaction" ? TransactionOutcomeSchema : undefined;
  if (schema === undefined || (schemaReader?.({ kind: "task-output", id: checkpointRecordKey(checkpoint) }, checkpoint, checkpoint.output.schemaHash, deriveSchemaHash(schema, "output")) ?? checkpoint.output.schemaHash) !== deriveSchemaHash(schema, "output")
    || !schema.safeParse(checkpoint.output.value).success) refuse("source-invalid");
  if (node.kind === "transaction") {
    try { projectTransactionOutcome(node.commit.uses, checkpoint.output.value, "Rerun source", { checkpoint, schemaReader }); }
    catch { refuse("source-invalid"); }
  }
}

type Request = z.output<typeof RerunValuesRequestSchema>;

function sourceRun(deps: RerunValuesDependencies, request: Request) {
  const existence = RunExistenceSchema.parse(deps.reader.read(request.runId));
  if (existence.state === "deleted") refuse("target-deleted");
  if (existence.state === "absent") refuse("target-not-found");
  const run = existence.run;
  if (run.envelope.runId !== request.runId) refuse("source-invalid");
  if (run.version !== request.expectedVersion) refuse("source-stale");
  const descriptor = deps.descriptors.resolve(run.envelope.workflow);
  if (descriptor === undefined || descriptor.id !== run.envelope.workflow) refuse("descriptor-mismatch");
  const older = descriptor.version !== run.envelope.descriptorVersion
    || descriptor.contractFingerprint !== run.envelope.contractFingerprint;
  const { lifecycle } = run;
  if (lifecycle.state !== "terminal" || !["done", "failed", "interrupted", "cancelled"].includes(lifecycle.outcome)) refuse("source-ineligible");
  return { deps, request, run, descriptor, older, lifecycle };
}

type SourceRun = ReturnType<typeof sourceRun>;

function sourceIntents({ deps, request, run, descriptor, older, lifecycle }: SourceRun, schemaReader?: EvidenceSchemaReader) {
  if (!older && ((schemaReader?.({ kind: "run-input", id: run.envelope.runId }, run.input, run.input.parsed.schemaHash, deriveSchemaHash(descriptor.canonicalInput, "output")) ?? run.input.parsed.schemaHash) !== deriveSchemaHash(descriptor.canonicalInput, "output")
    || !descriptor.canonicalInput.safeParse(run.input.parsed.value).success)) refuse("source-invalid");
  const repositories = deps.database.authority;
  try { validateRerunSourcePlan(repositories, run); }
  catch (error) { if (error instanceof RerunRefusedError) refuse("source-invalid"); throw error; }
  const intents = repositories.writeIntents.listByRun(request.runId);
  if (intents.some((intent) => !("runId" in intent) || intent.runId !== request.runId
    || intent.workflowId !== descriptor.id || intent.itemId !== run.envelope.itemId || intent.runAttempt > run.envelope.attempt)) refuse("source-invalid");
  if (intents.some(({ status }) => status === "attempting" || (status === "parked" && lifecycle.outcome === "done"))
    || repositories.writeIntents.listAttemptingByItem({ workflowId: descriptor.id, itemId: run.envelope.itemId }).length > 0) refuse("source-ineligible");
  return { repositories, intents };
}

function storeCheckpoint(checkpoints: Map<string, RunCheckpointRecord>, checkpoint: RunCheckpointRecord) {
  const previous = checkpoints.get(checkpoint.nodeId);
  if (previous === undefined || checkpoint.attempt > previous.attempt
    || (checkpoint.attempt === previous.attempt && checkpoint.claimGeneration !== undefined
      && (previous.claimGeneration === undefined || checkpoint.claimGeneration > previous.claimGeneration))) checkpoints.set(checkpoint.nodeId, checkpoint);
}

function checkOwner(run: RunRecord, descriptor: AnyWorkflowDescriptor, checkpoint: RunCheckpointRecord) {
  if (checkpoint.workflowId !== descriptor.id || checkpoint.itemId !== run.envelope.itemId
    || checkpoint.attempt > run.envelope.attempt
    || (checkpoint.claimGeneration !== undefined && checkpoint.claimGeneration > run.claimGeneration)) refuse("source-invalid");
  if (checkpoint.descriptorVersion !== run.envelope.descriptorVersion
    || checkpoint.contractFingerprint !== run.envelope.contractFingerprint) refuse("source-invalid");
}

type Nodes = ReadonlyMap<string, RuntimeFlowNode>;

function sourceCheckpoints({ run, descriptor, request, older }: SourceRun, repositories: AuthorityDatabase["authority"],
  nodeById: Nodes, schemaReader?: EvidenceSchemaReader) {
  const checkpoints = new Map<string, RunCheckpointRecord>();
  for (const checkpoint of repositories.runCheckpoints.listByItem(descriptor.id, run.envelope.itemId)) {
    if (checkpoint.runId !== request.runId) continue;
    checkOwner(run, descriptor, checkpoint);
    const node = nodeById.get(checkpoint.nodeId);
    if (node === undefined) {
      if (older && !TransactionOutcomeSchema.safeParse(checkpoint.output.value).success) continue;
      refuse("source-invalid");
    }
    if (!older || node.kind === "transaction") validateCheckpoint(checkpoint, node, schemaReader);
    storeCheckpoint(checkpoints, checkpoint);
  }
  return checkpoints;
}

function sourceGates({ request, older }: SourceRun, repositories: AuthorityDatabase["authority"],
  nodeById: Nodes, schemaReader?: EvidenceSchemaReader) {
  const gates = repositories.gateResults.listByRun(request.runId).filter(gate => {
    if (gate.runId !== request.runId) refuse("source-invalid");
    const node = nodeById.get(gate.gateId);
    return !older || (node?.kind === "gate" && (schemaReader?.({ kind: "gate-result", id: canonicalJsonStringify([gate.runId, gate.gateId]) }, gate, gate.result.schemaHash, deriveSchemaHash(node.result, "output")) ?? gate.result.schemaHash) === deriveSchemaHash(node.result, "output")
      && node.result.safeParse(gate.result.value).success);
  });
  for (const gate of gates) {
    const node = nodeById.get(gate.gateId);
    if (gate.runId !== request.runId || node?.kind !== "gate" || (schemaReader?.({ kind: "gate-result", id: canonicalJsonStringify([gate.runId, gate.gateId]) }, gate, gate.result.schemaHash, deriveSchemaHash(node.result, "output")) ?? gate.result.schemaHash) !== deriveSchemaHash(node.result, "output")
      || !node.result.safeParse(gate.result.value).success) refuse("source-invalid");
  }
  return gates;
}

function sourceFailure({ request, run, lifecycle, descriptor, older }: SourceRun, repositories: AuthorityDatabase["authority"], nodeById: Nodes) {
  const failures = repositories.failures.listByRun(request.runId);
  const failure = lifecycle.failureId === undefined ? undefined : failures.find(({ failureId }) => failureId === lifecycle.failureId);
  if (lifecycle.failureId !== undefined && (failure === undefined || failure.runId !== request.runId
    || failure.workflowId !== descriptor.id || failure.attempt !== run.envelope.attempt)) refuse("source-invalid");
  if (!older && failure?.nodeId !== undefined && !nodeById.has(failure.nodeId)) refuse("source-invalid");
  return failure;
}

export function readSource(deps: RerunValuesDependencies, request: Request, schemaReader?: EvidenceSchemaReader) {
  const source = sourceRun(deps, request);
  const { descriptor, run } = source;
  const { repositories, intents } = sourceIntents(source, schemaReader);
  const nodes = descriptorRuntimeNodes(descriptor);
  const nodeById = new Map(nodes.map((node) => [String(node.id), node]));
  const checkpoints = sourceCheckpoints(source, repositories, nodeById, schemaReader);
  const gates = sourceGates(source, repositories, nodeById, schemaReader);
  const failure = sourceFailure(source, repositories, nodeById);
  const executions = deps.executions?.(request.runId) ?? [];
  if (executions.some(({ attempt }) => !Number.isSafeInteger(attempt) || attempt < 1 || attempt > run.envelope.attempt)) refuse("source-invalid");
  return { ...source, schemaReader, repositories, intents, nodes, checkpoints, gates, failure, executions };
}

export type ValueSource = ReturnType<typeof readSource>;
