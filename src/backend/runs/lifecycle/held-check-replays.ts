import { continuationEvidenceDigest, ownRunCheckpoint } from "../../storage/sqlite/run-continuation.js";
import { validateConfirmationPublication } from "../../../models/events/confirmed-operation.js";
import { IdempotencyKeySchema } from "../../../rules/write-safety/write-safety.js";
import { matchesFencedKey } from "../../../rules/write-safety/fenced-key.js";
import { timelineCheckpointReference, type TimelineEventRecord } from "../../../models/events/timeline.js";
import type { RunRecord } from "../../../models/run/record.js";
import { deriveSchemaHash } from "../../../models/validation/schema-bound-value.js";
import { checkpointLookupKey, loadCheckpoint, type RunCheckpointRecord } from "../../../models/workflow/checkpoint.js";
import { projectTransactionOutcome, type RuntimeFlowNode, type RuntimeScope } from "../../../models/workflow/graph.js";
import { retainedRunProtectedBindings } from "../../../models/write-safety/protected-input.js";
import { deriveStableUuid, lifecycleCommandId } from "../../../rules/identity/identifiers.js";
import { canonicalJsonStringify, JsonValueSchema } from "../../../rules/validation/canonical-json.js";
import { TransactionOutcomeSchema } from "../../../rules/write-safety/write-safety-primitives.js";
import { taskImplFingerprint } from "../../../workflow-kit/fingerprints.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";

export type CheckAnswer = { timeline: readonly TimelineEventRecord[]; proved: Set<string>; absent: boolean; fencedAt: string; requestedAt: string; writeIntentId: string; intentGeneration: number };
export type ClaimPark = "claimed" | "interrupted" | "failed-read" | "not-started" | "stopped";
export type CheckClaim = CheckAnswer & { release: ClaimPark | "pause";
  continuation: RunRecord["envelope"]["continuation"]; validating: string | undefined; running: string | undefined; released: string; interruptedAt: string | undefined };
type CheckpointNode = Extract<RuntimeFlowNode, { kind: "transaction" | "task" }>;
type Events = Map<string, TimelineEventRecord>;
type History = { events: Events; retained: Events; parked: boolean };
type Context = { repositories: AuthorityRepositories; run: RunRecord; generation: number; answer: CheckClaim };

export function checkEvidence(repositories: AuthorityRepositories, runId: string): AuthorityRepositories {
  const { lifecycleJournal, runStateFacts } = repositories;
  let versions: ReturnType<typeof lifecycleJournal.claimVersions> | undefined;
  let facts: ReturnType<typeof runStateFacts.list> | undefined;
  const overrides: Pick<AuthorityRepositories, "lifecycleJournal" | "runStateFacts"> = {
    lifecycleJournal: { ...lifecycleJournal, claimVersions: id => id === runId ? (versions ??= lifecycleJournal.claimVersions(id)) : lifecycleJournal.claimVersions(id) },
    runStateFacts: { ...runStateFacts, list: id => id === runId ? (facts ??= runStateFacts.list(id)) : runStateFacts.list(id) } };
  return Object.create(Object.getPrototypeOf(repositories), {
    ...Object.getOwnPropertyDescriptors(repositories),
    ...Object.getOwnPropertyDescriptors(overrides),
  }) as AuthorityRepositories;
}

function listedEvent({ repositories, run }: Context, event: TimelineEventRecord, id: string) {
  const { runId, workflow } = run.envelope;
  const stored = repositories.timelineEvents.get(id, runId);
  return event.eventId === id && event.source.kind === "native" && event.workflow === workflow && event.scope.kind === "run" && event.scope.runId === runId
    && stored !== undefined && canonicalJsonStringify(stored) === canonicalJsonStringify(event);
}

function authenticEvent(context: Context, event: TimelineEventRecord) {
  const { runId, workflow, attempt, itemId } = context.run.envelope;
  const { payload } = event;
  if (payload.kind !== "checkpoint-recorded" && payload.kind !== "checkpoint-replayed") return false;
  const { checkpoint, claimGeneration } = payload;
  if (payload.runId !== runId || payload.workflow !== workflow || payload.attempt !== attempt || checkpoint.itemId !== itemId || checkpoint.workflowId !== workflow) return false;
  if (payload.kind === "checkpoint-recorded") {
    return checkpoint.runId === runId && checkpoint.attempt === attempt && checkpoint.claimGeneration === claimGeneration && event.occurredAt === checkpoint.writtenAt
      && listedEvent(context, event, deriveStableUuid("timeline-checkpoint-recorded", checkpointLookupKey(checkpoint)));
  }
  return listedEvent(context, event, lifecycleCommandId("timeline-checkpoint-replayed", { runId, nodeId: checkpoint.nodeId, claimGeneration }));
}

function retain(context: Context, retained: Events, event: TimelineEventRecord) {
  const { payload } = event;
  if (payload.kind !== "checkpoint-recorded" && payload.kind !== "checkpoint-replayed") return false;
  const fence = Date.parse(context.answer.fencedAt);
  if ([payload.checkpoint.writtenAt, event.occurredAt, event.recordedAt].some(at => Date.parse(at) > fence)) return true;
  const prior = retained.get(payload.checkpoint.nodeId)?.payload;
  if (!authenticEvent(context, event)) return false;
  if (prior?.kind === "checkpoint-replayed" || prior?.kind === "checkpoint-recorded") {
    if (prior.claimGeneration >= payload.claimGeneration || Date.parse(event.recordedAt) === fence
      && canonicalJsonStringify(prior.checkpoint) !== canonicalJsonStringify(payload.checkpoint)) return false;
  }
  retained.set(payload.checkpoint.nodeId, event);
  return true;
}

function collectParked(context: Context, history: History, event: TimelineEventRecord) {
  const { answer, run } = context;
  const { payload } = event;
  if (payload.kind === "write-parked" && payload.writeIntentId === answer.writeIntentId && payload.generation === answer.intentGeneration) {
    const { runId, workflow, traceId, attempt, startAt } = run.envelope;
    const expected = { kind: "write-parked", runId, workflow, traceId, attempt, nodeId: startAt, writeIntentId: answer.writeIntentId, generation: answer.intentGeneration };
    if (event.source.kind !== "native" || canonicalJsonStringify(payload) !== canonicalJsonStringify(expected)) return false;
    history.parked = true;
  }
  return true;
}

function collect(context: Context, history: History, event: TimelineEventRecord) {
  const { generation } = context;
  const { payload } = event;
  if (!collectParked(context, history, event)) return false;
  if (payload.kind !== "checkpoint-recorded" && payload.kind !== "checkpoint-replayed") return true;
  if (payload.claimGeneration === generation) {
    if (!history.parked || history.events.has(payload.checkpoint.nodeId) || !authenticEvent(context, event)) return false;
    history.events.set(payload.checkpoint.nodeId, event);
  } else if (!history.parked && payload.claimGeneration < generation && event.source.kind === "native") {
    return retain(context, history.retained, event);
  }
  return true;
}

export function checkHistory(context: Context) {
  const history: History = { events: new Map(), retained: new Map(), parked: false };
  for (const event of context.answer.timeline) {
    if (!collect(context, history, event)) return undefined;
  }
  return history.parked ? history : undefined;
}

function recordedBeforeFence({ repositories, answer }: Context, record: RunCheckpointRecord) {
  const id = deriveStableUuid("timeline-checkpoint-recorded", checkpointLookupKey(record));
  const event = repositories.timelineEvents.get(id, record.runId);
  const { runId, workflowId: workflow, attempt, claimGeneration } = record;
  const expected = { kind: "checkpoint-recorded", runId, workflow, attempt, claimGeneration, checkpoint: timelineCheckpointReference(record) };
  if (!event || event.eventId !== id || event.source.kind !== "native" || event.scope.kind !== "run" || event.scope.runId !== runId
    || event.workflow !== workflow || event.occurredAt !== record.writtenAt || Date.parse(event.recordedAt) > Date.parse(answer.fencedAt)
    || canonicalJsonStringify(event.payload) !== canonicalJsonStringify(expected)) return false;
  const rows = repositories.runCheckpoints.listByAttempt(record.workflowId, record.itemId, record.nodeId, record.attempt)
    .filter(row => row.runId === record.runId && row.claimGeneration === record.claimGeneration);
  return rows.length === 1 && canonicalJsonStringify(rows[0]) === canonicalJsonStringify(record);
}

type Transaction = Extract<CheckpointNode, { kind: "transaction" }>;

export function priorWriteIntent(repositories: AuthorityRepositories, envelope: RunRecord["envelope"], node: Transaction,
  { scope, record }: { scope: RuntimeScope; record: RunCheckpointRecord }) {
  const { runId, attempt, traceId } = envelope;
  const commit = node.commit.uses;
  const input = commit.input.parse(node.commit.bind(scope));
  const key = IdempotencyKeySchema.parse(Reflect.apply(commit.writeSafety.idempotency.key, undefined, [input]));
  const outcome = TransactionOutcomeSchema.parse(record.output.value);
  const matches = repositories.writeIntents.listByRun(runId).filter(intent => intent.status === "committed" && intent.taskId === commit.id
    && intent.runAttempt === attempt && intent.bindingProof.afterPrepareSpanPath === `${traceId}/${node.id}/prepare`
    && matchesFencedKey(key, node, intent) && outcome.disposition === "committed"
    && intent.confirmedAt === outcome.confirmedAt && canonicalJsonStringify(intent.completionProof) === canonicalJsonStringify(outcome.proof));
  return matches.length === 1 && matches[0]?.status === "committed" ? matches[0] : undefined;
}

function transactionValue({ run, repositories }: Context, node: Transaction, record: RunCheckpointRecord, scope: RuntimeScope) {
  if (record.runId !== run.envelope.runId || record.attempt !== run.envelope.attempt || record.assertion) return undefined;
  const intent = priorWriteIntent(repositories, run.envelope, node, { scope, record });
  const commit = node.commit.uses;
  const outcome = TransactionOutcomeSchema.parse(record.output.value);
  if (!intent || outcome.output.schemaHash !== deriveSchemaHash(commit.output, "output")
    || outcome.proof.schemaHash !== deriveSchemaHash(commit.writeSafety.completion.proofSchema, "output")
    || !commit.output.safeParse(outcome.output.value).success || !commit.writeSafety.completion.proofSchema.safeParse(outcome.proof.value).success) return undefined;
  const proof = commit.writeSafety.completion.proofSchema.parse(outcome.proof.value);
  const output = commit.output.parse(Reflect.apply(commit.writeSafety.completion.outputFromProof, undefined, [proof]));
  if (canonicalJsonStringify(output) !== canonicalJsonStringify(outcome.output.value)) return undefined;
  const publication = repositories.writeIntents.getPublication(intent.writeIntentId);
  if (!publication || canonicalJsonStringify(validateConfirmationPublication(intent, publication).checkpoint) !== canonicalJsonStringify(record)) return undefined;
  return JsonValueSchema.parse(projectTransactionOutcome(commit, outcome, "Held Check"));
}

type Evidence = Context & { retained: Events; events: Events };

function invalidOriginalIdentity(run: RunRecord, record: RunCheckpointRecord, claimGeneration: number, assertion: string | undefined) {
  return record.assertion?.step !== assertion || record.attempt > run.envelope.attempt
    || record.runId === run.envelope.runId && (record.attempt !== run.envelope.attempt || record.claimGeneration > claimGeneration);
}

function originalRecord(context: Evidence, node: CheckpointNode, assertion?: string) {
  const { run, repositories } = context;
  const prior = context.retained.get(node.id)?.payload;
  if (prior?.kind !== "checkpoint-recorded" && prior?.kind !== "checkpoint-replayed") return undefined;
  const record = repositories.runCheckpoints.get(prior.checkpoint);
  if (!record || invalidOriginalIdentity(run, record, prior.claimGeneration, assertion)
    || canonicalJsonStringify(timelineCheckpointReference(record)) !== canonicalJsonStringify(prior.checkpoint)
    || canonicalJsonStringify(record.output.protectedBindings ?? []) !== canonicalJsonStringify(retainedRunProtectedBindings(run))
    || !recordedBeforeFence(context, record)) return undefined;
  return record;
}

function compatible(run: RunRecord, node: CheckpointNode, record: RunCheckpointRecord) {
  const { descriptorVersion, contractFingerprint } = run.envelope;
  const contract = node.kind === "task" ? node.uses : node.commit.uses;
  const schema = node.kind === "task" ? node.uses.output : TransactionOutcomeSchema;
  return loadCheckpoint(record, { descriptorVersion, contractFingerprint, implFingerprint: taskImplFingerprint(contract),
    outputSchemaHash: deriveSchemaHash(schema, "output") }, schema).found;
}

function continuedRecord({ repositories, run, answer, generation }: Evidence, node: CheckpointNode) {
  const { runId } = run.envelope;
  const reference = answer.continuation?.checkpoints.find(row => row.nodeId === node.id);
  const own = ownRunCheckpoint(repositories, run.envelope, node.id, generation - 1);
  if (own) {
    if (reference?.runId === runId && (reference.claimGeneration > own.claimGeneration
      || reference.claimGeneration === own.claimGeneration && reference.digest !== continuationEvidenceDigest(own))) return undefined;
    const stored = repositories.runCheckpoints.get(own);
    return stored && canonicalJsonStringify(stored) === canonicalJsonStringify(own) ? own : undefined;
  }
  if (!reference || reference.runId === runId) return undefined;
  return inheritedRecord(repositories, run, node.id, reference);
}

function inheritedRecord(repositories: AuthorityRepositories, run: RunRecord, nodeId: string,
  reference: NonNullable<RunRecord["envelope"]["continuation"]>["checkpoints"][number]) {
  const { workflow, itemId } = run.envelope;
  const record = repositories.runCheckpoints.get({ workflowId: workflow, itemId, nodeId,
    runId: reference.runId, attempt: reference.attempt, claimGeneration: reference.claimGeneration });
  if (!record || record.runId !== reference.runId || record.attempt !== reference.attempt || record.nodeId !== nodeId
    || record.claimGeneration !== reference.claimGeneration || continuationEvidenceDigest(record) !== reference.digest) return undefined;
  return record;
}

function earlierRead(context: Evidence, record: RunCheckpointRecord) {
  const { workflow, itemId, runId, attempt } = context.run.envelope;
  if (record.assertion || record.runId !== runId || record.attempt !== attempt || record.claimGeneration >= context.generation
    || record.workflowId !== workflow || record.itemId !== itemId || !context.answer.proved.has(continuationEvidenceDigest(record))) return false;
  return true;
}

export function selectedRecord(context: Evidence, node: CheckpointNode, assertion?: string) {
  const { answer, run } = context;
  const original = originalRecord(context, node, assertion);
  if (!original || !compatible(run, node, original)) return undefined;
  if (!answer.absent || !answer.continuation) return original;
  const record = continuedRecord(context, node);
  if (!record) return undefined;
  if (canonicalJsonStringify(record) === canonicalJsonStringify(original)) return original;
  return node.kind === "task" && !assertion && earlierRead(context, record) && compatible(run, node, record) ? record : undefined;
}

export function retainedValue(context: Evidence, node: CheckpointNode, scope: RuntimeScope, assertion?: string) {
  const record = selectedRecord(context, node, assertion);
  if (!record) return undefined;
  const current = context.events.get(node.id)?.payload;
  if (node.kind === "transaction" && context.answer.absent && context.answer.continuation) {
    if (current) return undefined;
  } else if (current?.kind !== "checkpoint-replayed"
    || canonicalJsonStringify(current.checkpoint) !== canonicalJsonStringify(timelineCheckpointReference(record))) return undefined;
  return node.kind === "task" ? record.output.value : transactionValue(context, node, record, scope);
}
