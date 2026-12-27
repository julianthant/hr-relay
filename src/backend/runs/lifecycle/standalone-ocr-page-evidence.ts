import type { RunRecord } from "../../../models/run/record.js";
import { ExtractFormPage } from "../../../models/processing/ocr/extract-form-page.js";
import { deriveSchemaHash } from "../../../models/validation/schema-bound-value.js";
import { checkpointLookupKey, type RunCheckpointRecord } from "../../../models/workflow/checkpoint.js";
import { OcrPageWorkflowInputSchema } from "../../../models/workflows/ocr-page/input.js";
import { ReadOcrPageReading } from "../../../models/workflows/ocr-page/read-page-reading.js";
import { deriveStableUuid } from "../../../rules/identity/identifiers.js";
import { canonicalJsonStringify, JsonValueSchema } from "../../../rules/validation/canonical-json.js";
import { taskImplFingerprint } from "../../../workflow-kit/fingerprints.js";
import { RecordedDataPointSchema } from "../../../rules/workflow/task-provenance.js";
import { redactObservedDataPoints } from "../../logs/observed-data.js";
import { taskSpanPath } from "../../logs/span-emitter.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { RunContinuationRefusedError } from "../../storage/sqlite/run-continuation.js";
import { verifyPublication } from "./ocr-review-checkpoints.js";
import { observationLeafPaths, resolveObservationOrigin } from "../../../models/events/data-observation-origin.js";
import { CHATGPT_OCR_MODEL } from "../../processing/providers/chatgpt-ocr-policy.js";
import { jsonLeafPaths } from "../provenance/task-provenance.js";

export class UnprovedPageReading extends RunContinuationRefusedError {
  constructor(run: RunRecord) {
    const { page } = OcrPageWorkflowInputSchema.parse(run.input.parsed.value);
    super(`Page ${page.sourcePage} has no confirmed reading · Rerun`);
  }
}

function refuse() {
  return new RunContinuationRefusedError("standalone-ocr-page-replay-unproved");
}

export function claimFacts(repositories: AuthorityRepositories, run: RunRecord, generation: number) {
  const facts = repositories.runStateFacts.list(run.envelope.runId);
  const claims = facts.filter(({ fact }) => fact.kind === "claimed");
  const claim = claims[generation - 1], next = claims[generation];
  if (claims.length !== run.claimGeneration || claim?.fact.kind !== "claimed"
    || claim.fact.attempt !== run.envelope.attempt) throw refuse();
  return { claim: claim.fact, steps: facts.filter(row => row.cursor > claim.cursor && (next === undefined || row.cursor < next.cursor)) };
}

type FailureProof = ReturnType<typeof claimFacts> & { failure: { occurredAt: string }; endedAt: string };

function failureWithinStep(proof: FailureProof, startedAt: string, finishedAt: string) {
  const failedAt = Date.parse(proof.failure.occurredAt);
  return Date.parse(proof.claim.at) <= Date.parse(startedAt) && Date.parse(startedAt) <= failedAt
    && failedAt <= Date.parse(finishedAt) && Date.parse(finishedAt) <= Date.parse(proof.endedAt);
}

export function failedExtractStep(run: RunRecord, proof: FailureProof,
  [first, last]: ReturnType<typeof claimFacts>["steps"]) {
  if (!first || !last || first.cursor >= last.cursor) return false;
  const start = proof.steps.find(row => row.cursor === first.cursor)?.fact;
  const end = proof.steps.find(row => row.cursor === last.cursor)?.fact;
  return start?.kind === "step-started" && end?.kind === "step-finished"
    && start.execution === `${run.envelope.traceId}/extract#${run.claimGeneration}.1`
    && end.execution === start.execution && end.outcome === "failed" && end.notRunReason === null
    && failureWithinStep(proof, start.at, end.at);
}

function successfulStep(repositories: AuthorityRepositories, run: RunRecord, checkpoint: RunCheckpointRecord) {
  const { claim, steps } = claimFacts(repositories, run, checkpoint.claimGeneration);
  const matching = steps.filter(({ fact }) => {
    if (!("execution" in fact) || fact.attempt !== checkpoint.attempt) return false;
    const attempt = Number(fact.execution.split(".").at(-1));
    return Number.isSafeInteger(attempt) && attempt > 0
      && fact.execution === taskSpanPath(run.envelope.traceId, checkpoint.nodeId, attempt, checkpoint.claimGeneration);
  });
  const started = matching.at(-2), finished = matching.at(-1);
  if (matching.length !== 2 || started?.fact.kind !== "step-started" || finished?.fact.kind !== "step-finished"
    || finished.fact.outcome !== "done" || finished.fact.notRunReason !== null
    || started.fact.execution !== finished.fact.execution || Date.parse(started.fact.at) < Date.parse(claim.at)
    || Date.parse(checkpoint.writtenAt) < Date.parse(started.fact.at) || Date.parse(checkpoint.writtenAt) > Date.parse(finished.fact.at)
    || run.lifecycle.state === "terminal" && Date.parse(finished.fact.at) > Date.parse(run.lifecycle.endedAt)) throw refuse();
  return { execution: started.fact.execution, startedAt: started.fact.at, started: started.cursor, finished: finished.cursor, finishedAt: finished.fact.at };
}

function pageContract(checkpoint: RunCheckpointRecord) {
  return checkpoint.nodeId === "extract" ? ExtractFormPage : ReadOcrPageReading;
}

export function checkpointPublication(repositories: AuthorityRepositories, child: RunRecord, checkpoint: RunCheckpointRecord, extract?: RunCheckpointRecord) {
  const event = repositories.timelineEvents.get(deriveStableUuid("timeline-checkpoint-recorded", checkpointLookupKey(checkpoint)), child.envelope.runId);
  verifyPublication(child, checkpoint, event, undefined);
  const contract = pageContract(checkpoint);
  if (event?.source.kind !== "native" || checkpoint.assertion !== undefined
    || checkpoint.output.schemaHash !== deriveSchemaHash(contract.output, "output")
    || checkpoint.implFingerprint !== taskImplFingerprint(contract)) throw refuse();
  if (checkpoint.runId !== child.envelope.runId || checkpoint.workflowId !== child.envelope.workflow
    || checkpoint.itemId !== child.envelope.itemId || checkpoint.attempt !== child.envelope.attempt
    || checkpoint.output.protectedBindings !== undefined) throw refuse();
  const step = successfulStep(repositories, child, checkpoint);
  const observed = observation(repositories, child, step, event.cursor);
  if (!observed || !matchesEvidence(checkpoint, observed, extract)) throw new UnprovedPageReading(child);
  return { event: event.cursor, step };
}

function observation(repositories: AuthorityRepositories, child: RunRecord, step: ReturnType<typeof successfulStep>, through: number) {
  const { runId, attempt, workflow, traceId } = child.envelope;
  const events = repositories.timelineEvents.page({ runId, through, spanTypes: ["data.observed"], limit: 1000 });
  const matching = events.flatMap(({ source, payload, scope }) => source.kind === "native" && scope.kind === "run" && scope.runId === runId
    && payload.kind === "span" && payload.event.t === "data.observed" && payload.event.spanPath === step.execution ? [payload.event] : []);
  const [event] = matching;
  if (events.length === 1000 || matching.length !== 1 || event === undefined || event.runId !== runId || event.attempt !== attempt
    || event.workflow !== workflow || event.traceId !== traceId || event.observedAt !== event.ts || Date.parse(event.ts) < Date.parse(step.startedAt)) return;
  return event;
}

type Observation = NonNullable<ReturnType<typeof observation>>;

function matchesOrigins(checkpoint: RunCheckpointRecord, event: Observation, output: ReturnType<typeof JsonValueSchema.parse>) {
  if (output === null || typeof output !== "object" || Array.isArray(output) || checkpoint.observationOrigins === undefined) return false;
  const fields = new Map(Object.entries(output));
  const identity = { runId: checkpoint.runId, attempt: checkpoint.attempt, nodeId: checkpoint.nodeId, taskId: event.taskId, spanPath: event.spanPath };
  const expected = [];
  const recorded = [];
  const taskId = pageContract(checkpoint).id;
  const execution = { runId: checkpoint.runId, attempt: checkpoint.attempt, traceId: event.traceId,
    workflowId: checkpoint.workflowId, nodeId: checkpoint.nodeId, taskId };
  for (const point of event.points) {
    const value = fields.get(point.field);
    if (point.direction !== "read" || value === undefined || !fields.delete(point.field)) return false;
    recorded.push(RecordedDataPointSchema.parse({ execution, recordedAt: event.observedAt, direction: point.direction, field: point.field, value }));
    for (const path of observationLeafPaths(value)) {
      expected.push({ path: [point.field, ...path], origin: resolveObservationOrigin(identity, { field: point.field }, path) });
    }
  }
  return fields.size === 0 && canonicalJsonStringify(redactObservedDataPoints(taskId, recorded)) === canonicalJsonStringify(event.points)
    && canonicalJsonStringify(expected) === canonicalJsonStringify(checkpoint.observationOrigins);
}

function matchesEvidence(checkpoint: RunCheckpointRecord, event: Observation, extract: RunCheckpointRecord | undefined) {
  const contract = pageContract(checkpoint);
  if (event.nodeId !== checkpoint.nodeId || event.taskId !== contract.id || Date.parse(event.ts) > Date.parse(checkpoint.writtenAt)
    || checkpoint.operationSources !== undefined || checkpoint.output.reusedWrite !== undefined) return false;
  const parsed = contract.output.safeParse(checkpoint.output.value);
  if (!parsed.success || canonicalJsonStringify(parsed.data) !== canonicalJsonStringify(checkpoint.output.value)) return false;
  const source = "extraction" in parsed.data ? parsed.data.extraction.source : parsed.data.source;
  if (source.kind !== "provider" || source.providerId !== "chatgpt-subscription" || source.modelId !== CHATGPT_OCR_MODEL) return false;
  return matchesProvenance(checkpoint, event, JsonValueSchema.parse(parsed.data), extract);
}

function matchesProvenance(checkpoint: RunCheckpointRecord, event: Observation, output: ReturnType<typeof JsonValueSchema.parse>,
  extract: RunCheckpointRecord | undefined) {
  const contract = pageContract(checkpoint);
  const originalObservedAt = checkpoint.nodeId === "extract" ? event.observedAt : extract?.provenance[0]?.originalObservedAt;
  if (originalObservedAt === undefined) return false;
  const provenance = jsonLeafPaths(output).map(path => ({ path, source: contract.provenance.default, observedAt: event.observedAt, originalObservedAt }));
  return canonicalJsonStringify(provenance) === canonicalJsonStringify(checkpoint.provenance) && matchesOrigins(checkpoint, event, output);
}
