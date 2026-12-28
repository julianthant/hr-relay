import { timelineCheckpointReference, type TimelineEventRecord } from "../../../models/events/timeline.js";
import type { RunRecord } from "../../../models/run/record.js";
import { deriveSchemaHash } from "../../../models/validation/schema-bound-value.js";
import { checkpointLookupKey, loadCheckpoint, type RunCheckpointRecord } from "../../../models/workflow/checkpoint.js";
import { projectTransactionOutcome, type RuntimeFlowNode } from "../../../models/workflow/graph.js";
import { retainedRunProtectedBindings } from "../../../models/write-safety/protected-input.js";
import { deriveStableUuid, lifecycleCommandId } from "../../../rules/identity/identifiers.js";
import { canonicalJsonStringify, JsonValueSchema } from "../../../rules/validation/canonical-json.js";
import { TransactionOutcomeSchema } from "../../../rules/write-safety/write-safety-primitives.js";
import { taskImplFingerprint } from "../../../workflow-kit/fingerprints.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";

export type CheckAnswer = { absent: boolean; fencedAt: string; requestedAt: string; writeIntentId: string; intentGeneration: number };
type CheckpointNode = Extract<RuntimeFlowNode, { kind: "transaction" | "task" }>;
type Events = Map<string, TimelineEventRecord>;
type History = { events: Events; retained: Events; parked: boolean };
type Context = { repositories: AuthorityRepositories; run: RunRecord; generation: number; answer: CheckAnswer };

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

function collect(context: Context, history: History, event: TimelineEventRecord) {
  const { answer, generation, run } = context;
  const { payload } = event;
  if (payload.kind === "write-parked" && payload.writeIntentId === answer.writeIntentId && payload.generation === answer.intentGeneration) {
    const { runId, workflow, traceId, attempt, startAt } = run.envelope;
    const expected = { kind: "write-parked", runId, workflow, traceId, attempt, nodeId: startAt, writeIntentId: answer.writeIntentId, generation: answer.intentGeneration };
    if (event.source.kind !== "native" || canonicalJsonStringify(payload) !== canonicalJsonStringify(expected)) return false;
    history.parked = true;
  }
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
  const { repositories, run } = context;
  const history: History = { events: new Map(), retained: new Map(), parked: false };
  for (let after = 0; ;) {
    const page = repositories.timelineEvents.page({ runId: run.envelope.runId, after, limit: 1000 });
    for (const event of page) {
      if (!collect(context, history, event)) return undefined;
    }
    const last = page.at(-1);
    if (!last || page.length < 1000) return history.parked ? history : undefined;
    after = last.cursor;
  }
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

function transactionValue({ run, repositories }: Context, node: Extract<CheckpointNode, { kind: "transaction" }>, record: RunCheckpointRecord) {
  const { runId, attempt, traceId } = run.envelope;
  if (record.runId !== runId || record.attempt !== attempt || record.assertion) return undefined;
  const commit = node.commit.uses;
  const outcome = TransactionOutcomeSchema.parse(record.output.value);
  const matches = repositories.writeIntents.listByRun(runId).filter(intent => intent.status === "committed" && intent.taskId === commit.id
    && intent.runAttempt === attempt && intent.bindingProof.afterPrepareSpanPath === `${traceId}/${node.id}/prepare`
    && outcome.disposition === "committed" && intent.confirmedAt === outcome.confirmedAt && canonicalJsonStringify(intent.completionProof) === canonicalJsonStringify(outcome.proof));
  if (matches.length !== 1 || outcome.output.schemaHash !== deriveSchemaHash(commit.output, "output")
    || outcome.proof.schemaHash !== deriveSchemaHash(commit.writeSafety.completion.proofSchema, "output")
    || !commit.output.safeParse(outcome.output.value).success || !commit.writeSafety.completion.proofSchema.safeParse(outcome.proof.value).success) return undefined;
  return JsonValueSchema.parse(projectTransactionOutcome(commit, outcome, "Held Check"));
}

type Evidence = Context & { retained: Events; events: Events };

function checkedRecord(context: Evidence, node: CheckpointNode, assertion?: string) {
  const { run, repositories } = context;
  const prior = context.retained.get(node.id)?.payload;
  if (prior?.kind !== "checkpoint-recorded" && prior?.kind !== "checkpoint-replayed") return undefined;
  const record = repositories.runCheckpoints.get(prior.checkpoint);
  if (!record || record.assertion?.step !== assertion || record.attempt > run.envelope.attempt
    || record.runId === run.envelope.runId && (record.attempt !== run.envelope.attempt || record.claimGeneration > prior.claimGeneration)
    || canonicalJsonStringify(timelineCheckpointReference(record)) !== canonicalJsonStringify(prior.checkpoint)
    || canonicalJsonStringify(record.output.protectedBindings ?? []) !== canonicalJsonStringify(retainedRunProtectedBindings(run))
    || !recordedBeforeFence(context, record)) return undefined;
  return record;
}

export function retainedValue(context: Evidence, node: CheckpointNode, mode: "fresh" | "replay", assertion?: string) {
  const record = checkedRecord(context, node, assertion);
  if (!record) return undefined;
  if (mode === "replay") {
    const current = context.events.get(node.id)?.payload;
    if (current?.kind !== "checkpoint-replayed" || canonicalJsonStringify(current.checkpoint) !== canonicalJsonStringify(timelineCheckpointReference(record))) return undefined;
  }
  const { descriptorVersion, contractFingerprint } = context.run.envelope;
  const contract = node.kind === "task" ? node.uses : node.commit.uses;
  const schema = node.kind === "task" ? node.uses.output : TransactionOutcomeSchema;
  if (!loadCheckpoint(record, { descriptorVersion, contractFingerprint, implFingerprint: taskImplFingerprint(contract),
    outputSchemaHash: deriveSchemaHash(schema, "output") }, schema).found) return undefined;
  return node.kind === "task" ? record.output.value : transactionValue(context, node, record);
}
