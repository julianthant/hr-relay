import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { timelineCheckpointReference, type TimelineEventRecord } from "../../../models/events/timeline.js";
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
import { FingerprintSchema, NodeIdSchema, PositiveIntSchema } from "../../../rules/identity/ids.js";
import { deriveIdempotencyKeyDigest, IdempotencyKeySchema, type WriteIntentRecord } from "../../../rules/write-safety/write-safety.js";
import type { RunRecord } from "../../../models/run/record.js";
import { delegationEvidenceOutput } from "../../../models/run/result.js";
import { projectTransactionOutcome, type RuntimeFlowNode, type RuntimeScope } from "../../../models/workflow/graph.js";
import { TransactionOutcomeSchema } from "../../../rules/write-safety/write-safety-primitives.js";
import { currentBuildId } from "../build-id.js";
import type { TransactionRuntimeNode, WriteBindingRepositories, WriteCommitInputRebuildFailure, WriteResolutionArm } from "./write-resolution-binding.js";

export const WriteCommitInputRebuildFailureSchema = z.strictObject({
  category: z.enum(["missing-evidence", "schema-failure", "key-drift"]),
  evidenceDigest: FingerprintSchema,
  unprovedGate: NodeIdSchema.optional(),
});

export class WriteCommitInputRebuildError extends Error {
  readonly failure: WriteCommitInputRebuildFailure;

  constructor(category: WriteCommitInputRebuildFailure["category"], detail: string, cause?: unknown, unprovedGate?: string) {
    const evidenceDigest = FingerprintSchema.parse(sha256Hex(
      `hrauto:write-input-rebuild-failure:v1\0${category}\0${detail}`,
    ));
    super(`commit-input re-derivation refused (${category}; evidence ${evidenceDigest.slice(0, 12)}…)`,
      cause === undefined ? undefined : { cause });
    this.name = "WriteCommitInputRebuildError";
    this.failure = WriteCommitInputRebuildFailureSchema.parse({ category, evidenceDigest, ...(unprovedGate === undefined ? {} : { unprovedGate }) });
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

type RebuildRepositories = Omit<WriteBindingRepositories, "timelineEvents"> & Partial<Pick<WriteBindingRepositories, "timelineEvents">> & {
  readonly dependencies?: Pick<AuthorityRepositories["dependencies"], "evidence" | "cancellationOutcome">;
};

function separationFiling(intent: WriteIntentRecord) {
  return intent.workflowId === "separations" && intent.taskId === "ucpath/create-termination";
}

function originalAttemptForRebuild(descriptor: AnyWorkflowDescriptor, run: RunRecord, intent: WriteIntentRecord, originalAttempt: boolean): OriginalAttempt | undefined {
  if (intent.status === "attempting") {
    if (!sameContractAndBuild(descriptor, run)) {
      throw new WriteCommitInputRebuildError("schema-failure", "attempting-write-descriptor-or-build-moved");
    }
    return intent;
  }
  return intent.status === "parked" && (originalAttempt || separationFiling(intent)) ? intent : undefined;
}

export function rebuildCommitInput(
  repositories: RebuildRepositories,
  descriptor: AnyWorkflowDescriptor,
  node: TransactionRuntimeNode,
  { run, intent, arm = "recovery-probe", originalAttempt = false }: {
    run: RunRecord, intent: WriteIntentRecord, arm?: WriteResolutionArm, originalAttempt?: boolean
  }
): unknown {
  try {
    const attempt = originalAttemptForRebuild(descriptor, run, intent, originalAttempt);
    const scope = rebuildScope(repositories, descriptor, node, { run, intent, attempt, arm });
    const commitInput: unknown = node.commit.uses.input.parse(node.commit.bind(scope));
    const policy = node.commit.uses.writeSafety.idempotency;
    const deriveKey = (rule: typeof policy.key) =>
      IdempotencyKeySchema.parse(Reflect.apply(rule, undefined, [commitInput]));
    const currentKey = deriveKey(policy.key);
    if (intent.status === "parked" && arm !== "recheck" && policy.retiredKeys?.length) {
      if (policy.retiredKeys.some(rule => matchesFencedKey(deriveKey(rule.key), node, intent))) {
        throw new UnprovedRetiredTargetError();
      }
      if ((run.lifecycle.state === "parked-write" || run.lifecycle.state === "terminal" && run.lifecycle.outcome === "cancelled") && !matchesRunConfirmation(run, node, intent)) {
        throw new WriteCommitInputRebuildError("key-drift", "parked-confirmation-binding-moved");
      }
    }
    if (!matchesFencedKey(currentKey, node, intent)) {
      throw new WriteCommitInputRebuildError("key-drift", "permanent-key-binding-moved");
    }
    return commitInput;
  } catch (error) {
    if (error instanceof WriteCommitInputRebuildError) throw error;
    throw new WriteCommitInputRebuildError("schema-failure", "commit-input-rebuild-failed", error);
  }
}

export function rebuildPrepareInput(repositories: RebuildRepositories, descriptor: AnyWorkflowDescriptor, node: TransactionRuntimeNode,
  { run, intent }: { run: RunRecord; intent: OriginalAttempt }): unknown {
  const scope = rebuildScope(repositories, descriptor, node, { run, intent, attempt: intent, arm: "recovery-probe" });
  return node.prepare.uses.input.parse(node.prepare.bind(scope));
}

export function rebuildScope(
  repositories: RebuildRepositories,
  descriptor: AnyWorkflowDescriptor,
  node: TransactionRuntimeNode,
  { run, intent, attempt, arm }: { run: RunRecord; intent: WriteIntentRecord; attempt: OriginalAttempt | undefined; arm: WriteResolutionArm },
): RuntimeScope {
  const input = JsonValueSchema.parse(descriptor.canonicalInput.parse(run.input.parsed.value));
  const nodesById = new Map(descriptorRuntimeNodes(descriptor).map(candidate => [String(candidate.id), candidate]));
  let recorded: AttemptHistory | undefined;
  const history = (original: OriginalAttempt) => recorded ??= readAttemptHistory(repositories, run, original);
  const asserted = new Set<string>();
  const context = { repositories, descriptor, node, run, nodesById, input, intent, attempt, arm, history, asserted };
  const outputs: Record<string, JsonValue> = {};
  for (const dependency of node.dependsOn) {
    const value = dependencyOutput(context, String(dependency), false);
    if (value !== undefined) outputs[String(dependency)] = value;
  }
  return { input, outputs: Object.freeze(outputs), ...(asserted.size > 0 ? { asserted: [...asserted] } : {}), protectedInputBindings: retainedRunProtectedBindings(run) };
}

type OriginalAttempt = Extract<WriteIntentRecord, { status: "attempting" | "parked" }>;
interface RecordedPrerequisite {
  checkpoint: ReturnType<typeof timelineCheckpointReference>;
  recordedAt: string;
}
type AttemptHistory = ReadonlyMap<string, readonly RecordedPrerequisite[]>;

interface RebuildContext {
  asserted: Set<string>;
  repositories: RebuildRepositories;
  descriptor: AnyWorkflowDescriptor;
  node: TransactionRuntimeNode;
  run: RunRecord;
  nodesById: ReadonlyMap<string, RuntimeFlowNode>;
  input: JsonValue;
  intent: WriteIntentRecord;
  attempt: OriginalAttempt | undefined;
  arm: WriteResolutionArm;
  history: (original: OriginalAttempt) => AttemptHistory;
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
  if (context.arm === "operator-confirmed-saved" && context.attempt?.status === "parked") {
    if (dependency.kind === "child-run") return childOutput(context, dependency);
    if (dependency.kind === "branch") return branchOutput(context, context.attempt, dependency);
  }
  throw new WriteCommitInputRebuildError("missing-evidence", `unsupported-dependency:${dependency.kind}:${id}`);
}

function branchOutput(context: RebuildContext, attempt: OriginalAttempt, branch: Extract<RuntimeFlowNode, { kind: "branch" }>): JsonValue | undefined {
  const { descriptor, node, run: { envelope } } = context;
  if (orderOnlyOmission(descriptor.stepOmissions, envelope.stepOmissions, String(node.id), String(branch.id))) return undefined;
  const cases = Object.entries(branch.cases);
  const own = cases.find(([, targets]) => targets.some(target => target === node.id));
  const fenced = attempt.runId === envelope.runId && attempt.runAttempt === envelope.attempt
    && attempt.bindingProof.afterPrepareSpanPath === `${envelope.traceId}/${node.id}/prepare`;
  if (own !== undefined && fenced) return { selected: own[0] };
  const recorded = own === undefined ? cases.filter(([, targets]) => targets.some(target => ranBeforeFence(context, attempt, target))) : [];
  const [taken] = recorded;
  if (taken === undefined || recorded.length !== 1) {
    throw new WriteCommitInputRebuildError("missing-evidence", `original-attempt-branch:${branch.id}:${recorded.length}`);
  }
  if (cases.some(([arm, targets]) => arm !== taken[0] && !targets.some(target => alwaysRecordsBeforeSave(context, target)))) {
    throw new WriteCommitInputRebuildError("missing-evidence", `original-attempt-branch-unproved:${branch.id}`);
  }
  return { selected: taken[0] };
}

function alwaysRecordsBeforeSave({ repositories, descriptor, node, nodesById, run }: RebuildContext, target: string): boolean {
  const order = [...nodesById.keys()];
  const step = nodesById.get(target);
  if (step?.kind !== "transaction" && (step?.kind !== "task" || step.when !== undefined)) return false;
  if (order.indexOf(target) > order.indexOf(String(node.id))) return false;
  const omitted = new Set(run.envelope.stepOmissions?.filter(entry => entry.workflow === undefined).map(entry => entry.step));
  if (descriptor.stepOmissions.some(spec => omitted.has(spec.step) && spec.skips?.includes(target))) return false;
  if (readRunCheckpoint(repositories, run.envelope, target) !== undefined) return false;
  const routed = new Set([...nodesById.values()].flatMap(entry => entry.kind === "branch" ? Object.values(entry.cases).flat().map(String) : []));
  const upstream = new Set(step.dependsOn.map(String));
  for (const id of upstream) nodesById.get(id)?.dependsOn.forEach(dependency => upstream.add(String(dependency)));
  return ![...upstream].some(id => routed.has(id));
}

function ranBeforeFence(context: RebuildContext, attempt: OriginalAttempt, target: string): boolean {
  const { repositories, run: { envelope } } = context;
  const original = context.history(attempt).get(target)?.at(-1);
  if (original === undefined) return false;
  const checkpoint = repositories.runCheckpoints.get(original.checkpoint);
  if (checkpoint === undefined || checkpoint.contractFingerprint !== envelope.contractFingerprint
    || checkpoint.descriptorVersion !== envelope.descriptorVersion) {
    throw new WriteCommitInputRebuildError("missing-evidence", `original-attempt-branch-checkpoint:${target}`);
  }
  requireAttemptCheckpoint(context, checkpoint);
  return true;
}

function childOutput(context: RebuildContext, node: Extract<RuntimeFlowNode, { kind: "child-run" }>): JsonValue {
  const { repositories, run } = context;
  const evidence = repositories.dependencies?.evidence(run.envelope.runId, node.id);
  if (node.await !== "terminal" || evidence?.edgeId !== node.edgeId
    || evidence.manifest.cardinality !== node.cardinality || evidence.manifest.join !== node.join
    || canonicalJsonStringify(evidence.manifest.policy) !== canonicalJsonStringify(node.policy)
    || evidence.manifest.inputSchemaHash !== deriveSchemaHash(node.target.input, "input")
    || evidence.children.some(child => child.run.envelope.workflow !== node.target.id)) {
    throw new WriteCommitInputRebuildError("missing-evidence", `original-attempt-delegation:${node.id}`);
  }
  requirePreFenceEvidence(context, evidence.manifest.createdAt);
  for (const child of evidence.children) requirePreFenceEvidence(context, child.result.createdAt);
  return JsonValueSchema.parse(delegationEvidenceOutput(evidence, node.target.result));
}

function taskCheckpoint(context: RebuildContext, dependency: Extract<RuntimeFlowNode, { kind: "task" }>, id: string, conditionSource: boolean) {
  const { repositories, run, attempt } = context;
  const latest = conditionSource ? originalCheckpoint(repositories, run, id, run.claimGeneration)
    : readRunCheckpoint(repositories, run.envelope, id, true);
  const readAgain = dependency.replay === "always-rerun" || latest?.runId === run.envelope.runId && Number(latest.claimGeneration) === Number(run.claimGeneration);
  if (attempt && (separationFiling(attempt) || attempt.status === "parked" && (context.arm === "operator-confirmed-saved" || readAgain))) {
    const original = context.history(attempt).get(id)?.at(-1);
    return original === undefined ? undefined : repositories.runCheckpoints.get(original.checkpoint);
  }
  return latest;
}

function canSkipTask(context: RebuildContext, id: string, conditionSource: boolean) {
  return separationFiling(context.intent) && id === "filing-job" ? skippedBeforeFence(context, id) : conditionSource || context.attempt?.status === "parked";
}

function taskOutput(context: RebuildContext, dependency: Extract<RuntimeFlowNode, { kind: "task" }>, id: string, conditionSource: boolean): JsonValue | undefined {
  const { descriptor } = context;
  const checkpoint = taskCheckpoint(context, dependency, id, conditionSource);
  if (checkpoint === undefined) {
    if (dependency.when && canSkipTask(context, id, conditionSource) && !conditionHolds(context, dependency.when)) return undefined;
    throw new WriteCommitInputRebuildError("missing-evidence", `task-checkpoint:${id}`);
  }
  requireAttemptCheckpoint(context, checkpoint);
  if (separationFiling(context.intent) && id === "employment") {
    const typed = context.run.envelope.stepOmissions?.some(entry => entry.workflow === undefined && entry.step === "identity-check") === true;
    if (checkpoint.assertion?.step !== (typed ? "identity-check" : undefined)) throw new WriteCommitInputRebuildError("missing-evidence", "employment-assertion");
    if (typed) context.asserted.add(id);
  }
  if (!conditionSource && context.attempt === undefined) return JsonValueSchema.parse(checkpoint.output.value);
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
    if ((conditionSource || context.attempt !== undefined) && (stored.nodeId !== dependency.id || stored.result.schemaHash !== deriveSchemaHash(dependency.result, "output"))) {
      throw new WriteCommitInputRebuildError("schema-failure", `condition-gate:${id}`);
    }
    return JsonValueSchema.parse(dependency.result.parse(stored.result.value));
  }
  if (dependency.resolvedBy === "operator" && dependency.when !== undefined
    && (originalGraph || context.intent.status === "parked" && skippedBeforeFence(context, id) && neverOpened(repositories, run.envelope, id))
    && !conditionHolds(context, dependency.when)) return undefined;
  throw new WriteCommitInputRebuildError("missing-evidence", `gate-result:${id}`, undefined, id);
}

function skippedBeforeFence({ repositories, descriptor, run: { envelope }, intent }: RebuildContext, nodeId: string): boolean {
  if ((intent.status !== "parked" && intent.status !== "attempting") || descriptor.contractFingerprint !== envelope.contractFingerprint
    || intent.runId !== envelope.runId || intent.runAttempt !== envelope.attempt) return false;
  const execution = `${envelope.traceId}/${nodeId}#`;
  const last = repositories.runStateFacts.list(envelope.runId).filter(({ runId, fact }) => runId === envelope.runId
    && fact.kind === "step-finished" && fact.attempt === envelope.attempt && fact.execution.startsWith(execution)
    && Date.parse(fact.at) <= Date.parse(intent.fencedAt)).at(-1)?.fact;
  return last?.kind === "step-finished" && last.outcome === "skipped" && last.notRunReason === "condition-false";
}

function neverOpened(repositories: RebuildRepositories, envelope: RunRecord["envelope"], gateId: string): boolean {
  const opened = repositories.timelineEvents?.page({ runId: envelope.runId, after: 0, limit: 1000, spanTypes: ["gate.opened"] });
  return opened !== undefined && opened.length < 1000 && !opened.some(({ payload }) => payload.kind === "span" && payload.event.t === "gate.opened"
    && String(payload.event.gate) === gateId && payload.event.attempt === envelope.attempt);
}

function requirePreFenceEvidence(context: RebuildContext, writtenAt: string) {
  if (context.attempt !== undefined && Date.parse(writtenAt) > Date.parse(context.attempt.fencedAt)) {
    throw new WriteCommitInputRebuildError("missing-evidence", "dependency-postdates-original-fence");
  }
}

function readAttemptHistory(repositories: RebuildRepositories, { envelope }: RunRecord, original: OriginalAttempt): AttemptHistory {
  if (repositories.timelineEvents === undefined) throw new WriteCommitInputRebuildError("missing-evidence", "original-attempt-history");
  const { writeIntentId, generation } = original;
  const fencedAt = Date.parse(original.fencedAt);
  const history = new Map<string, RecordedPrerequisite[]>();
  const collect = (page: readonly TimelineEventRecord[]) => {
    for (const { source, payload, recordedAt } of page) {
      if (source.kind !== "native") continue;
      if (payload.kind === "write-parked" && payload.writeIntentId === writeIntentId && payload.generation === generation) return true;
      if (payload.kind !== "checkpoint-recorded" && payload.kind !== "checkpoint-replayed") continue;
      if (payload.runId !== envelope.runId || payload.attempt !== envelope.attempt || Date.parse(recordedAt) > fencedAt) continue;
      const { checkpoint } = payload;
      history.set(checkpoint.nodeId, [...history.get(checkpoint.nodeId) ?? [], { checkpoint, recordedAt }]);
    }
    return false;
  };
  for (let after = 0; ;) {
    const page = repositories.timelineEvents.page({ runId: envelope.runId, after, limit: 1000 });
    const last = page.at(-1);
    if (collect(page) || last === undefined || page.length < 1000) return history;
    after = last.cursor;
  }
}

function requireAttemptCheckpoint(context: RebuildContext, checkpoint: RunCheckpointRecord) {
  const { attempt } = context;
  if (attempt === undefined) return;
  requirePreFenceEvidence(context, checkpoint.writtenAt);
  const recorded = (context.history(attempt).get(checkpoint.nodeId) ?? [])
    .map(row => ({ reference: canonicalJsonStringify(row.checkpoint), recordedAt: row.recordedAt }));
  const original = recorded.at(-1);
  const replacedAtFence = original !== undefined && Date.parse(original.recordedAt) === Date.parse(attempt.fencedAt)
    && recorded.some(({ reference }) => reference !== original.reference);
  if (original === undefined || replacedAtFence || original.reference !== canonicalJsonStringify(timelineCheckpointReference(checkpoint))) {
    throw new WriteCommitInputRebuildError("missing-evidence", `original-attempt-checkpoint:${checkpoint.nodeId}`);
  }
}
