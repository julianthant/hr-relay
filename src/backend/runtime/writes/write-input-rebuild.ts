import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { timelineCheckpointReference } from "../../../models/events/timeline.js";
import { originalCheckpoint, readContinuationGate, readRunCheckpoint } from "../../storage/sqlite/run-continuation.js";
import { runWorkbookReferenceTypeIds } from "../../../models/dashboard/workbooks.js";
import { loadCheckpoint, type RunCheckpointRecord } from "../../../models/workflow/checkpoint.js";
import { evaluateNodeCondition, nodeConditionDependency, type NodeCondition } from "../../../models/workflow/node-condition.js";
import { orderOnlyOmission } from "../../../models/workflow/step-omission.js";
import { taskImplFingerprint } from "../../../workflow-kit/fingerprints.js";
import { retainedRunProtectedBindings } from "../../../models/write-safety/protected-input.js";
import { repeatOccurrenceKey } from "../../../models/run/rerun.js";
import { z } from "zod";
import { descriptorRuntimeNodes, type AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import { canonicalJsonStringify, JsonValueSchema } from "../../../rules/validation/canonical-json.js";
import type { JsonValue } from "../../../rules/validation/canonical-json.js";
import { deriveSchemaHash } from "../../../models/validation/schema-bound-value.js";
import { sha256Hex } from "../../../rules/validation/sha256.js";
import { FingerprintSchema, PositiveIntSchema } from "../../../rules/identity/ids.js";
import { deriveIdempotencyKeyDigest, IdempotencyKeySchema, type WriteIntentRecord } from "../../../rules/write-safety/write-safety.js";
import type { RunRecord } from "../../../models/run/record.js";
import { projectTransactionOutcome, type RuntimeFlowNode, type RuntimeScope } from "../../../models/workflow/graph.js";
import { TransactionOutcomeSchema } from "../../../rules/write-safety/write-safety-primitives.js";
import { currentBuildId } from "../build-id.js";
import type { TransactionRuntimeNode, WriteBindingRepositories, WriteCommitInputRebuildFailure, WriteResolutionArm } from "./write-resolution-binding.js";

export const WriteCommitInputRebuildFailureSchema = z.strictObject({
  category: z.enum(["missing-evidence", "schema-failure", "key-drift"]),
  evidenceDigest: FingerprintSchema,
});

export class WriteCommitInputRebuildError extends Error {
  readonly failure: WriteCommitInputRebuildFailure;

  constructor(category: WriteCommitInputRebuildFailure["category"], detail: string, cause?: unknown) {
    const evidenceDigest = FingerprintSchema.parse(sha256Hex(
      `hrauto:write-input-rebuild-failure:v1\0${category}\0${detail}`,
    ));
    super(`commit-input re-derivation refused (${category}; evidence ${evidenceDigest.slice(0, 12)}…)`,
      cause === undefined ? undefined : { cause });
    this.name = "WriteCommitInputRebuildError";
    this.failure = WriteCommitInputRebuildFailureSchema.parse({ category, evidenceDigest });
  }
}

export class UnprovedRetiredTargetError extends WriteCommitInputRebuildError {
  constructor() {
    super("missing-evidence", "retired-key-without-full-target-proof");
  }
}

export function sameContractAndBuild(descriptor: AnyWorkflowDescriptor, run: RunRecord): boolean {
  return descriptor.contractFingerprint === run.envelope.contractFingerprint && run.envelope.buildId === currentBuildId();
}

export function matchesFencedKey(key: string, node: TransactionRuntimeNode, intent: WriteIntentRecord): boolean {
  const digest = deriveIdempotencyKeyDigest(intent.system, key);
  const occurrence = intent.status === "observed-present" ? undefined : intent.occurrence;
  if (occurrence === undefined) return key === intent.idempotencyKey && digest === intent.idempotencyKeyDigest;
  return digest === occurrence.businessKeyDigest && occurrence.nodeId === node.id
    && occurrence.taskId === intent.taskId && occurrence.system === intent.system
    && intent.idempotencyKey === repeatOccurrenceKey(digest, occurrence.confirmationCommandId, occurrence.nodeId)
    && intent.idempotencyKeyDigest === deriveIdempotencyKeyDigest(intent.system, intent.idempotencyKey);
}

function matchesRunConfirmation(
  run: RunRecord,
  node: TransactionRuntimeNode,
  intent: Extract<WriteIntentRecord, { status: "parked" }>,
): boolean {
  const { occurrence } = intent;
  const source = run.envelope.sourceBound;
  const businessKeyDigest = occurrence?.businessKeyDigest ?? intent.idempotencyKeyDigest;
  const consent = source?.warnings.find(warning => warning.nodeId === node.id && warning.taskId === intent.taskId
    && warning.system === intent.system && warning.businessKeyDigest === businessKeyDigest);
  if (occurrence === undefined) return consent === undefined;
  return source !== undefined && consent !== undefined && source.confirmationCommandId === occurrence.confirmationCommandId
    && source.warningDigest === occurrence.warningDigest && source.acknowledgment === occurrence.warningDigest
    && source.source.runId === occurrence.sourceRunId && source.source.expectedVersion === occurrence.sourceVersion
    && consent.writeIntentId === occurrence.writeIntentId && consent.evidenceDigest === occurrence.evidenceDigest;
}

type RebuildRepositories = WriteBindingRepositories & {
  readonly timelineEvents?: Pick<AuthorityRepositories["timelineEvents"], "page">;
};

export function rebuildCommitInput(
  repositories: RebuildRepositories,
  descriptor: AnyWorkflowDescriptor,
  node: TransactionRuntimeNode,
  { run, intent, arm = "recovery-probe" }: { run: RunRecord, intent: WriteIntentRecord, arm?: WriteResolutionArm }
): unknown {
  try {
    if (intent.status === "attempting" && !sameContractAndBuild(descriptor, run)) {
      throw new WriteCommitInputRebuildError("schema-failure", "attempting-write-descriptor-or-build-moved");
    }
    const commitInput = rebuildCommitInputWithoutFence(repositories, descriptor, node, { run, fencedAt: intent.status === "attempting" ? intent.fencedAt : undefined });
    const policy = node.commit.uses.writeSafety.idempotency;
    const deriveKey = (rule: typeof policy.key) =>
      IdempotencyKeySchema.parse(Reflect.apply(rule, undefined, [commitInput]));
    const currentKey = deriveKey(policy.key);
    if (intent.status === "parked" && arm !== "recheck" && policy.retiredKeys?.length) {
      if (policy.retiredKeys.some(rule => matchesFencedKey(deriveKey(rule.key), node, intent))) {
        throw new UnprovedRetiredTargetError();
      }
      if (run.lifecycle.state === "parked-write" && !matchesRunConfirmation(run, node, intent)) {
        throw new WriteCommitInputRebuildError("key-drift", "parked-confirmation-binding-moved");
      }
    }
    if (!matchesFencedKey(currentKey, node, intent)) {
      throw new WriteCommitInputRebuildError("key-drift", "permanent-key-binding-moved");
    }
    return commitInput;
  } catch (error) {
    if (error instanceof WriteCommitInputRebuildError) throw error;
    throw new WriteCommitInputRebuildError(
      "schema-failure",
      "commit-input-rebuild-failed",
      error,
    );
  }
}

function rebuildCommitInputWithoutFence(
  repositories: RebuildRepositories,
  descriptor: AnyWorkflowDescriptor,
  node: TransactionRuntimeNode,
  { run, fencedAt }: { run: RunRecord; fencedAt: string | undefined },
): unknown {
  const input = JsonValueSchema.parse(descriptor.canonicalInput.parse(run.input.parsed.value));
  const nodesById = new Map(descriptorRuntimeNodes(descriptor).map(candidate => [String(candidate.id), candidate]));

  const context = { repositories, descriptor, node, run, nodesById, input, fencedAt };
  const outputs: Record<string, JsonValue> = {};
  for (const dependency of node.dependsOn) {
    const value = dependencyOutput(context, String(dependency), false);
    if (value !== undefined) outputs[String(dependency)] = value;
  }
  const scope: RuntimeScope = { input, outputs: Object.freeze(outputs), protectedInputBindings: retainedRunProtectedBindings(run) };
  const commitContract = node.commit.uses;
  return commitContract.input.parse(node.commit.bind(scope));
}

interface RebuildContext {
  repositories: RebuildRepositories;
  descriptor: AnyWorkflowDescriptor;
  node: TransactionRuntimeNode;
  run: RunRecord;
  nodesById: ReadonlyMap<string, RuntimeFlowNode>;
  input: JsonValue;
  fencedAt: string | undefined;
}

function conditionHolds(context: RebuildContext, when: NodeCondition): boolean {
  const { run, input } = context;
  const source = nodeConditionDependency(when);
  const value = source === undefined ? undefined : dependencyOutput(context, source, true);
  return evaluateNodeCondition(when, {
    input, outputs: source !== undefined && value !== undefined ? { [source]: value } : {},
    references: runWorkbookReferenceTypeIds(run.input.workbookReferences),
  });
}

function dependencyOutput(context: RebuildContext, id: string, conditionSource: boolean): JsonValue | undefined {
  const { nodesById, node, repositories, descriptor, run } = context;
  const dependency = nodesById.get(id);
  if (dependency === undefined) throw new Error(`transaction "${node.id}" depends on unknown node "${id}"`);
  if (dependency.kind === "task") {
    return taskOutput(context, dependency, id, conditionSource);
  }
  if (dependency.kind === "transaction") {
    if (orderOnlyOmission(descriptor.stepOmissions, run.envelope.stepOmissions, String(node.id), id)) return undefined;
    const checkpoint = readRunCheckpoint(repositories, run.envelope, id, true);
    if (checkpoint === undefined) throw new WriteCommitInputRebuildError("missing-evidence", `transaction-checkpoint:${id}`);
    requireAttemptCheckpoint(context, checkpoint);
    const loaded = loadCheckpoint(checkpoint, {
      descriptorVersion: run.envelope.descriptorVersion, contractFingerprint: run.envelope.contractFingerprint,
      implFingerprint: taskImplFingerprint(dependency.commit.uses), outputSchemaHash: deriveSchemaHash(TransactionOutcomeSchema, "output"),
    }, TransactionOutcomeSchema);
    if (!loaded.found) throw new WriteCommitInputRebuildError("schema-failure", `transaction-checkpoint:${id}:${loaded.reason}`);
    return JsonValueSchema.parse(projectTransactionOutcome(dependency.commit.uses, loaded.output, "Write resolution", { checkpoint }));
  }
  if (dependency.kind === "gate") {
    return gateOutput(context, dependency, id, conditionSource);
  }
  throw new WriteCommitInputRebuildError("missing-evidence", `unsupported-dependency:${dependency.kind}:${id}`);
}

function taskOutput(context: RebuildContext, dependency: Extract<RuntimeFlowNode, { kind: "task" }>, id: string, conditionSource: boolean): JsonValue | undefined {
  const { repositories, run, descriptor } = context;
  const checkpoint = conditionSource ? originalCheckpoint(repositories, run, id, run.claimGeneration)
    : readRunCheckpoint(repositories, run.envelope, id, true);
  if (checkpoint === undefined) {
    if (conditionSource && dependency.when !== undefined && !conditionHolds(context, dependency.when)) return undefined;
    throw new WriteCommitInputRebuildError("missing-evidence", `task-checkpoint:${id}`);
  }
  requireAttemptCheckpoint(context, checkpoint);
  if (!conditionSource && context.fencedAt === undefined) return JsonValueSchema.parse(checkpoint.output.value);
  const loaded = loadCheckpoint(checkpoint, {
    descriptorVersion: PositiveIntSchema.parse(descriptor.version), contractFingerprint: descriptor.contractFingerprint,
    implFingerprint: taskImplFingerprint(dependency.uses), outputSchemaHash: deriveSchemaHash(dependency.uses.output, "output"),
  }, dependency.uses.output);
  if (!loaded.found) throw new WriteCommitInputRebuildError("schema-failure", `condition-checkpoint:${id}:${loaded.reason}`);
  return JsonValueSchema.parse(loaded.output);
}

function gateOutput(context: RebuildContext, dependency: Extract<RuntimeFlowNode, { kind: "gate" }>, id: string, conditionSource: boolean): JsonValue | undefined {
  const { repositories, run, descriptor } = context;
  const originalGraph = sameContractAndBuild(descriptor, run);
  const stored = originalGraph && run.envelope.continuation !== undefined
    ? readContinuationGate(repositories, run.envelope, id)
    : repositories.gateResults.get(`${run.envelope.runId}:${id}`);
  if (stored !== undefined) {
    requirePreFenceEvidence(context, stored.resolvedAt);
    if ((conditionSource || context.fencedAt !== undefined) && (stored.nodeId !== dependency.id || stored.result.schemaHash !== deriveSchemaHash(dependency.result, "output"))) {
      throw new WriteCommitInputRebuildError("schema-failure", `condition-gate:${id}`);
    }
    return JsonValueSchema.parse(dependency.result.parse(stored.result.value));
  }

  if (dependency.resolvedBy === "operator" && dependency.when !== undefined && originalGraph
    && !conditionHolds(context, dependency.when)) return undefined;
  throw new WriteCommitInputRebuildError("missing-evidence", `gate-result:${id}`);
}

function requirePreFenceEvidence(context: RebuildContext, writtenAt: string) {
  if (context.fencedAt !== undefined && Date.parse(writtenAt) > Date.parse(context.fencedAt)) {
    throw new WriteCommitInputRebuildError("missing-evidence", "dependency-postdates-original-fence");
  }
}

function* recordedPrerequisites({ repositories, run: { envelope } }: RebuildContext, nodeId: string, fencedAt: string) {
  if (repositories.timelineEvents === undefined) throw new WriteCommitInputRebuildError("missing-evidence", "original-attempt-history");
  for (let after = 0; ;) {
    const page = repositories.timelineEvents.page({ runId: envelope.runId, after, limit: 1000 });
    for (const { source, payload, recordedAt } of page) {
      if (source.kind === "native" && (payload.kind === "checkpoint-recorded" || payload.kind === "checkpoint-replayed")
        && payload.checkpoint.nodeId === nodeId && payload.runId === envelope.runId && payload.attempt === envelope.attempt
        && Date.parse(recordedAt) <= Date.parse(fencedAt)) {
        yield { reference: canonicalJsonStringify(payload.checkpoint), recordedAt };
      }
    }
    const last = page.at(-1);
    if (last === undefined || page.length < 1000) return;
    after = last.cursor;
  }
}

function requireAttemptCheckpoint(context: RebuildContext, checkpoint: RunCheckpointRecord) {
  if (context.fencedAt === undefined) return;
  requirePreFenceEvidence(context, checkpoint.writtenAt);
  const recorded = [...recordedPrerequisites(context, checkpoint.nodeId, context.fencedAt)];
  const original = recorded.at(-1);
  const replacedAtFence = original !== undefined && Date.parse(original.recordedAt) === Date.parse(context.fencedAt)
    && recorded.some(({ reference }) => reference !== original.reference);
  if (original === undefined || replacedAtFence || original.reference !== canonicalJsonStringify(timelineCheckpointReference(checkpoint))) {
    throw new WriteCommitInputRebuildError("missing-evidence", `original-attempt-checkpoint:${checkpoint.nodeId}`);
  }
}
