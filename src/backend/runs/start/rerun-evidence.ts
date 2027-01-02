import { RETIRED_INPUT_GENERATIONS, type EvidenceSchemaReader } from "../../../models/storage/evidence-schema-admission.js";
import type { AnyCommitTaskContract } from "../../../models/task/task-contract.js";
import type { RunCheckpointRecord } from "../../../models/workflow/checkpoint.js";
import type { GateResultRecord } from "../../../models/workflow/gates.js";
import type { RuntimeFlowNode } from "../../../models/workflow/graph.js";
import { checkpointRecordKey } from "../../../models/workflow/checkpoint.js";
import type { WriteIntentRecord } from "../../../rules/write-safety/write-safety.js";
import type { RunRecord } from "../../../models/run/record.js";
import { writeProofEffect } from "../../../models/run/rerun.js";
import { deriveSchemaHash } from "../../../models/validation/schema-bound-value.js";
import { TransactionOutcomeSchema } from "../../../rules/write-safety/write-safety-primitives.js";
import { projectTransactionOutcome } from "../../../models/workflow/graph.js";
import { orderOnlyOmission } from "../../../models/workflow/step-omission.js";
import { descriptorRuntimeNodes, type AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import { canonicalJsonStringify, JsonValueSchema, type JsonValue } from "../../../rules/validation/canonical-json.js";
import { BrowserSystemIdSchema } from "../../../rules/identity/ids.js";
import { deriveIdempotencyKeyDigest, IdempotencyKeySchema } from "../../../rules/write-safety/write-safety.js";
import { taskSpanPath } from "../../logs/span-emitter.js";
import { readTimelineRecords } from "../../storage/events/timeline-reader.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { isInterruptedRerunSource } from "./recovery-plan.js";
import { delegationEvidenceOutput } from "../../../models/run/result.js";
import { AuthenticatedRunContinuation } from "../../storage/sqlite/run-continuation-delegation.js";
import { RerunRefusedError } from "./rerun-source.js";

export function rerunEvidenceReader(reader?: EvidenceSchemaReader): EvidenceSchemaReader | undefined {
  return reader === undefined ? undefined : (...args) => {
    try { return reader(...args); }
    catch { throw new RerunRefusedError("schema-mismatch", "Rerun schema evidence is unavailable"); }
  };
}

export function validateRerunWriteProof(commit: AnyCommitTaskContract, intent: WriteIntentRecord, schemaReader?: EvidenceSchemaReader) {
  const proof = intent.status === "committed" ? intent.completionProof : intent.status === "observed-present" ? intent.observedProof : undefined;
  const schema = commit.writeSafety.completion.proofSchema, expected = deriveSchemaHash(schema, "output");
  if (intent.taskId !== commit.id || proof === undefined
    || (schemaReader?.({ kind: "write-proof", id: intent.writeIntentId, generation: intent.generation }, intent, proof.schemaHash, expected) ?? proof.schemaHash) !== expected
    || !schema.safeParse(proof.value).success) throw new RerunRefusedError("schema-mismatch", "Rerun permanent proof is invalid");
  return proof;
}

export function boundRerunProof(commit: AnyCommitTaskContract, intent: WriteIntentRecord, commitInput: unknown, schemaReader?: EvidenceSchemaReader) {
  const proof = validateRerunWriteProof(commit, intent, schemaReader);
  const effect = writeProofEffect(commit, commitInput, proof.value, intent);
  if (effect === "mismatch") throw new RerunRefusedError("schema-mismatch", "Rerun transaction proof does not match the bound input");
  return { proof, observedWithoutWrite: intent.status === "observed-present" && effect === "no-write" };
}

export function isRetiredRunInput(descriptor: AnyWorkflowDescriptor, run: RunRecord, schemaReader?: EvidenceSchemaReader): boolean {
  const stored = run.input.parsed.schemaHash, current = deriveSchemaHash(descriptor.canonicalInput, "output");
  return stored !== current && RETIRED_INPUT_GENERATIONS[descriptor.id]?.includes(stored) === true && schemaReader !== undefined
    && schemaReader({ kind: "run-input", id: run.envelope.runId }, run.input, stored, current) === stored;
}

export function boundNaturalKey(node: Extract<RuntimeFlowNode, { kind: "transaction" }>, input: JsonValue, outputs: Readonly<Record<string, JsonValue>>, retired: boolean) {
  const system = BrowserSystemIdSchema.parse(node.commit.uses.id.split("/")[0]);
  const keyOf = (commitInput: unknown) => IdempotencyKeySchema.parse(Reflect.apply(node.commit.uses.writeSafety.idempotency.key, undefined, [commitInput]));
  let key: string, commitInput: unknown;
  if (!retired) {
    commitInput = node.commit.uses.input.parse(node.commit.bind({ input, outputs }));
    key = keyOf(commitInput);
  } else {
    try {
      commitInput = node.commit.bind({ input, outputs });
      key = keyOf(commitInput);
    } catch { throw new RerunRefusedError("schema-mismatch", "Rerun transaction source input is invalid"); }
  }
  return { system, key, digest: deriveIdempotencyKeyDigest(system, key), commitInput };
}

export function recordedGateSkipLookup(repositories: AuthorityRepositories, descriptor: AnyWorkflowDescriptor, run: RunRecord) {
  const { runId, traceId, workflow, descriptorVersion, contractFingerprint } = run.envelope;
  let records: ReturnType<typeof readTimelineRecords>["records"] | undefined;
  let facts: ReturnType<AuthorityRepositories["runStateFacts"]["list"]> | undefined;
  return (node: RuntimeFlowNode | undefined, checkpoint?: RunCheckpointRecord): boolean => {
    if (node?.kind !== "gate" || node.resolvedBy !== "operator" || node.when === undefined
      || descriptorVersion !== descriptor.version || contractFingerprint !== descriptor.contractFingerprint) return false;
    records ??= readTimelineRecords(repositories.timelineEvents, 0, runId).records;
    const attempt = checkpoint?.attempt ?? run.envelope.attempt;
    const claimGeneration = checkpoint?.claimGeneration ?? run.claimGeneration;
    const opened = (events: ReturnType<typeof readTimelineRecords>["records"]) => {
      for (const { payload } of events) {
        if (payload.kind !== "span") continue;
        const { event } = payload;
        if (!("runId" in event) || event.runId !== runId || event.traceId !== traceId
          || event.workflow !== workflow || event.attempt !== attempt) continue;
        if (event.t === "gate.opened" && String(event.gate) === String(node.id)) return true;
      }
      return false;
    };
    if (opened(records)) return false;
    facts ??= repositories.runStateFacts.list(runId);
    return recordedSkip(facts, { attempt, claimGeneration, traceId, node });
  };
}

function recordedSkip(facts: ReturnType<AuthorityRepositories["runStateFacts"]["list"]>,
  { attempt, claimGeneration, traceId, node }: { attempt: number; claimGeneration: number; traceId: RunRecord["envelope"]["traceId"]; node: RuntimeFlowNode }) {
  let skipped = false;
  for (const { fact } of facts) {
    if (fact.kind !== "step-finished" || fact.attempt !== attempt || fact.outcome !== "skipped" || fact.notRunReason !== "condition-false") continue;
    const generation = Number(fact.execution.split("#").at(-1)?.split(".")[0]);

    if (Number.isSafeInteger(generation) && generation > 0 && generation <= claimGeneration
      && fact.execution === taskSpanPath(traceId, node.id, 1, generation)) skipped = true;
  }
  return skipped;
}

export function rerunDelegationOutput(repositories: AuthorityRepositories, run: RunRecord, node: RuntimeFlowNode | undefined,
  { historical, schemaReader }: { historical: boolean; schemaReader?: EvidenceSchemaReader }): JsonValue | undefined {
  if (node?.kind !== "child-run" || !isInterruptedRerunSource(repositories, run)) return undefined;
  const evidence = AuthenticatedRunContinuation.authenticate(repositories, run.envelope).dependency(node.id, node.edgeId, historical);
  return evidence === undefined ? undefined : JsonValueSchema.parse(delegationEvidenceOutput(evidence, node.target.result, schemaReader));
}

type TransactionEvidence = Readonly<{
  repositories: AuthorityRepositories; descriptor: AnyWorkflowDescriptor; run: RunRecord;
  node: Extract<RuntimeFlowNode, { kind: "transaction" }>; checkpoint: RunCheckpointRecord;
  checkpoints: ReadonlyMap<string, RunCheckpointRecord>; gates: readonly GateResultRecord[]; schemaReader?: EvidenceSchemaReader;
  gateWasSkipped?: ReturnType<typeof recordedGateSkipLookup>;
}>;

function dependencyOutputs(input: TransactionEvidence, nodes: ReturnType<typeof descriptorRuntimeNodes>) {
  const { repositories, descriptor, run, node, checkpoint, checkpoints, gates, schemaReader,
    gateWasSkipped = recordedGateSkipLookup(repositories, descriptor, run) } = input;
  const outputs: Record<string, JsonValue> = {};
  for (const id of node.dependsOn) {
    const dependency = nodes.find(candidate => candidate.id === id), stored = checkpoints.get(id);
    if (stored !== undefined) {
      outputs[id] = checkpointOutput(dependency, stored, schemaReader);
      continue;
    }
    const gate = gates.find(gate => String(gate.gateId) === String(id));
    if (gate === undefined) {
      const delegated = rerunDelegationOutput(repositories, run, dependency, { historical: true, schemaReader });
      if (delegated !== undefined) { outputs[id] = delegated; continue; }
      if (gateWasSkipped(dependency, checkpoint) || orderOnlyOmission(descriptor.stepOmissions, run.envelope.stepOmissions, node.id, id)) continue;
      throw new RerunRefusedError("invalid-value", "Rerun transaction dependency is unavailable");
    }
    if (dependency?.kind !== "gate" || (schemaReader?.({ kind: "gate-result", id: canonicalJsonStringify([gate.runId, gate.gateId]) }, gate,
      gate.result.schemaHash, deriveSchemaHash(dependency.result, "output")) ?? gate.result.schemaHash) !== deriveSchemaHash(dependency.result, "output")
      || !dependency.result.safeParse(gate.result.value).success) throw new RerunRefusedError("schema-mismatch", "Rerun transaction gate is invalid");
    outputs[id] = gate.result.value;
  }
  return outputs;
}

function checkpointOutput(dependency: RuntimeFlowNode | undefined, stored: RunCheckpointRecord, schemaReader?: EvidenceSchemaReader) {
  const schema = dependency?.kind === "task" ? dependency.uses.output : dependency?.kind === "transaction" ? TransactionOutcomeSchema : undefined;
  if (schema === undefined || (schemaReader?.({ kind: "task-output", id: checkpointRecordKey(stored) }, stored, stored.output.schemaHash,
    deriveSchemaHash(schema, "output")) ?? stored.output.schemaHash) !== deriveSchemaHash(schema, "output") || !schema.safeParse(stored.output.value).success)
    throw new RerunRefusedError("schema-mismatch", "Rerun transaction dependency is invalid");
  return dependency?.kind === "transaction" ? JsonValueSchema.parse(projectTransactionOutcome(dependency.commit.uses, stored.output.value,
    "Rerun transaction dependency", { checkpoint: stored, schemaReader })) : stored.output.value;
}

export function matchesKey(intent: WriteIntentRecord, { system, key, digest }: Omit<ReturnType<typeof boundNaturalKey>, "commitInput">) {
  return intent.system === system
    && (("occurrence" in intent ? intent.occurrence?.businessKeyDigest : undefined) ?? intent.idempotencyKeyDigest) === digest
    && (("occurrence" in intent && intent.occurrence !== undefined) || intent.idempotencyKey === key);
}

export function validateRerunTransactionEvidence(input: TransactionEvidence) {
  const { repositories, descriptor, run, node, checkpoint, schemaReader } = input;
  const currentInputHash = deriveSchemaHash(descriptor.canonicalInput, "output");

  const retired = isRetiredRunInput(descriptor, run, schemaReader);
  if (!retired && ((schemaReader?.({ kind: "run-input", id: run.envelope.runId }, run.input, run.input.parsed.schemaHash, currentInputHash) ?? run.input.parsed.schemaHash) !== currentInputHash
    || !descriptor.canonicalInput.safeParse(run.input.parsed.value).success)) throw new RerunRefusedError("schema-mismatch", "Rerun transaction source input is invalid");
  try { projectTransactionOutcome(node.commit.uses, checkpoint.output.value, "Rerun transaction source", { checkpoint, schemaReader }); }
  catch { throw new RerunRefusedError("schema-mismatch", "Rerun transaction proof is invalid"); }
  const outcome = TransactionOutcomeSchema.parse(checkpoint.output.value), nodes = descriptorRuntimeNodes(descriptor);
  const outputs = dependencyOutputs(input, nodes);
  const { system, key, digest, commitInput } = boundNaturalKey(node, run.input.parsed.value, outputs, retired);
  const intents = repositories.writeIntents.listByBusinessKey(system, digest).filter(intent => {
    if (intent.taskId !== node.commit.uses.id || intent.workflowId !== descriptor.id || intent.itemId !== run.envelope.itemId
      || !matchesKey(intent, { system, key, digest }) || intent.status !== "committed" && intent.status !== "observed-present") return false;
    if (outcome.disposition === "committed" && (intent.status !== "committed" || intent.runId !== run.envelope.runId
      || intent.bindingProof.afterPrepareSpanPath !== `${run.envelope.traceId}/${node.id}/prepare`)) return false;
    const { proof } = boundRerunProof(node.commit.uses, intent, commitInput, schemaReader);
    return canonicalJsonStringify(proof) === canonicalJsonStringify(outcome.proof);
  });
  if (intents.length === 0) throw new RerunRefusedError("schema-mismatch", "Rerun transaction permanent proof link is invalid");
  return intents;
}
