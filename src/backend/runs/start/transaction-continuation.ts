import type { EvidenceSchemaReader } from "../../../models/storage/evidence-schema-admission.js";
import { checkpointRecordKey } from "../../../models/workflow/checkpoint.js";
import { validateRunContinuation } from "../../storage/sqlite/run-continuation.js";
import { captureRunContinuation, continuationEvidenceDigest } from "../../storage/sqlite/run-continuation.js";
import { RerunRefusedError } from "./rerun-source.js";
import type { RunRecord } from "../../../models/run/record.js";
import type { RunContinuation } from "../../../models/run/continuation.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { descriptorRuntimeNodes, type AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import { deriveSchemaHash } from "../../../models/validation/schema-bound-value.js";
import { TransactionOutcomeSchema } from "../../../rules/write-safety/write-safety-primitives.js";
import { projectTransactionOutcome } from "../../../models/workflow/graph.js";
import { canonicalJsonStringify, type JsonValue } from "../../../rules/validation/canonical-json.js";
import { deriveIdempotencyKeyDigest, IdempotencyKeySchema } from "../../../rules/write-safety/write-safety.js";
import { BrowserSystemIdSchema } from "../../../rules/identity/ids.js";

import { scopeFor } from "./transaction-scope.js";

type Transaction = Extract<ReturnType<typeof descriptorRuntimeNodes>[number], { kind: "transaction" }>;
type Reference = RunContinuation["checkpoints"][number];
type Context = Parameters<typeof scopeFor>[0] & { run: RunRecord; input: JsonValue };

function completedCheckpoint(context: Context, node: Transaction, reference: Reference, sources: ReadonlyMap<string, RunRecord>) {
  const { repositories, descriptor, run, schemaReader } = context;
  const checkpoint = repositories.runCheckpoints.get({ workflowId: run.envelope.workflow, itemId: run.envelope.itemId,
    nodeId: node.id, attempt: reference.attempt, claimGeneration: reference.claimGeneration });
  const original = sources.get(reference.runId);
  if (checkpoint === undefined || checkpoint.runId !== reference.runId || original === undefined || continuationEvidenceDigest(checkpoint) !== reference.digest) {
    throw new RerunRefusedError("invalid-value", "Completed transaction checkpoint cannot be authenticated.");
  }
  return { original, checkpoint, descriptor, schemaReader };
}

function completedOutcome(node: Transaction, { checkpoint, descriptor, schemaReader }: ReturnType<typeof completedCheckpoint>) {
  if (checkpoint.descriptorVersion !== descriptor.version || checkpoint.contractFingerprint !== descriptor.contractFingerprint
    || (schemaReader?.({ kind: "task-output", id: checkpointRecordKey(checkpoint) }, checkpoint, checkpoint.output.schemaHash,
      deriveSchemaHash(TransactionOutcomeSchema, "output")) ?? checkpoint.output.schemaHash) !== deriveSchemaHash(TransactionOutcomeSchema,
      "output")) throw new RerunRefusedError("schema-mismatch", "Completed transaction contract changed.");
  const parsed = TransactionOutcomeSchema.safeParse(checkpoint.output.value);
  if (!parsed.success) throw new RerunRefusedError("schema-mismatch", "Completed transaction outcome is invalid.");
  const outcome = parsed.data;
  try { projectTransactionOutcome(node.commit.uses, checkpoint.output.value, "Transaction continuation", { checkpoint, schemaReader }); }
  catch { throw new RerunRefusedError("schema-mismatch", "Completed transaction proof or output schema changed."); }
  return outcome;
}

function transactionBinding(context: Context, node: Transaction, original: RunRecord) {
  const { run, input } = context;
  const prior = scopeFor(context, { source: original, value: original.input.parsed.value, historical: true, reader: node.id }, node.dependsOn);
  const current = scopeFor(context, { source: run, value: input, historical: false, reader: node.id }, node.dependsOn);
  const mappings = (scope: typeof current) => ({ prepare: node.prepare.uses.input.parse(node.prepare.bind(scope)), commit: node.commit.uses.input.parse(node.commit.bind(scope)) });
  const priorMappings = mappings(prior), currentMappings = mappings(current);
  if (canonicalJsonStringify(priorMappings) !== canonicalJsonStringify(currentMappings)) throw new RerunRefusedError("invalid-value", "Completed transaction mapped input changed.");
  const system = BrowserSystemIdSchema.parse(node.commit.uses.id.split("/")[0]);
  const key = IdempotencyKeySchema.parse(Reflect.apply(node.commit.uses.writeSafety.idempotency.key, undefined, [currentMappings.commit]));
  return { system, key, commitInput: currentMappings.commit };
}

function verifySettlement(context: Context, node: Transaction, outcome: ReturnType<typeof completedOutcome>,
  { system, key, commitInput }: ReturnType<typeof transactionBinding>) {
  const { repositories, schemaReader } = context;
  const durable = repositories.writeIntents.findByPermanentKey(system, key);
  const proof = durable?.status === "committed" ? durable.completionProof : durable?.status === "observed-present" ? durable.observedProof : undefined;
  if (durable?.taskId !== node.commit.uses.id || proof === undefined || canonicalJsonStringify(proof) !== canonicalJsonStringify(outcome.proof)) {
    throw new RerunRefusedError("invalid-value", "Completed transaction lacks its exact natural-key settlement proof.");
  }
  const { completion, matchesRetainedProof } = node.commit.uses.writeSafety;
  const expectedProof = deriveSchemaHash(completion.proofSchema, "output");
  const parsed = completion.proofSchema.safeParse(proof.value);
  if ((schemaReader?.({ kind: "write-proof", id: durable.writeIntentId, generation: durable.generation }, durable, proof.schemaHash, expectedProof) ?? proof.schemaHash) !== expectedProof
    || !parsed.success) throw new RerunRefusedError("schema-mismatch", "Completed transaction permanent proof is invalid.");
  if (matchesRetainedProof !== undefined && Reflect.apply(matchesRetainedProof, undefined, [commitInput, parsed.data]) !== true) {
    throw new RerunRefusedError("invalid-value", "Completed transaction retained proof does not match the current request.");
  }
}

export function validateCompletedTransactionContinuations(repositories: AuthorityRepositories, descriptor: AnyWorkflowDescriptor,
  run: RunRecord, { input = run.input.parsed.value, schemaReader }: { input?: JsonValue; schemaReader?: EvidenceSchemaReader } = {}): ReadonlySet<string> {
  const continuation = captureRunContinuation(repositories, run);
  const sources = new Map([run, ...validateRunContinuation(repositories, run.envelope)].map(source => [source.envelope.runId, source]));
  const ownedIntents = [...sources.values()].flatMap(source => repositories.writeIntents.listByRun(source.envelope.runId));
  const nodes = descriptorRuntimeNodes(descriptor);
  const completed = new Set<string>();
  const context = { repositories, descriptor, nodes, schemaReader, run, input };
  for (const node of nodes) {
    if (node.kind !== "transaction") continue;
    const reference = continuation.checkpoints.find(row => row.nodeId === node.id);
    const committed = ownedIntents.filter(intent => intent.status === "committed" && intent.taskId === node.commit.uses.id
        && sources.get(intent.runId)?.envelope.traceId + `/${node.id}/prepare` === intent.bindingProof.afterPrepareSpanPath);
    if (reference === undefined) {
      if (committed.length > 0) throw new RerunRefusedError("invalid-value", "Completed transaction checkpoint is unavailable.");
      continue;
    }
    const evidence = completedCheckpoint(context, node, reference, sources);
    const outcome = completedOutcome(node, evidence);
    const binding = transactionBinding(context, node, evidence.original);
    const { system, key } = binding;
    const siblings = repositories.writeIntents.listByBusinessKey(system, deriveIdempotencyKeyDigest(system, key));
    if (committed.some(intent => intent.status === "committed" && intent.runId === reference.runId && intent.runAttempt === reference.attempt && intent.occurrence !== undefined)) {
      throw new RerunRefusedError("invalid-state", "Predecessor repeat-occurrence transaction replay is unsupported.");
    }
    if (siblings.some(intent => intent.status !== "committed" && intent.status !== "observed-present")) throw new RerunRefusedError("invalid-state", "Transaction business key has unresolved writes.");
    verifySettlement(context, node, outcome, binding);
    completed.add(String(node.id));
  }
  return completed;
}
