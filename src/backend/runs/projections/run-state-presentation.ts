import type { TimelineEventRecord } from "../../../models/events/timeline.js";
import { timelineCheckpointReference } from "../../../models/events/timeline.js";
import type { RunResultRecord } from "../../../models/run/result.js";
import { lifecycleCommandId } from "../../../rules/identity/identifiers.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import type { SubjectCheckpointSource } from "./run-subject-title.js";
import type { RunCheckpointRecord } from "../../../models/workflow/checkpoint.js";
import type { RunRecord } from "../../../models/run/record.js";
import type { RecordedStep } from "../../../rules/runs/run-status.js";
import { assertRunStateFactOwner, type createRunStateFacts, type RunAdmissionFact, type RunStepFact, type StoredQueueFact } from "../../storage/sqlite/run-state-facts.js";
import { nodeIdOfTaskSpanPath } from "../lifecycle/support.js";
import { displayResult } from "../../storage/sqlite/preview-result.js";
import { isStoredRecordIntegrityFailure } from "../../storage/sqlite/authority-errors.js";
import { ProjectionDegradedError } from "../commands/refusals.js";

export interface StepPresentation {
  attempt: number;
  spanPath: string;
  name: string;
  startedAt?: string;
  endedAt?: string;
  outcome?: Extract<RunStepFact, { kind: "step-finished" }>["outcome"];
}

type StepExecution = Readonly<{ attempt: number; spanPath: string; startedAt?: string | undefined; endedAt?: string | undefined; outcome?: string | undefined }>;

export function executionInstant({ startedAt, endedAt }: Pick<StepExecution, "startedAt" | "endedAt">): string {
  return startedAt ?? endedAt ?? "";
}

export function sinceRetry(executions: readonly StepExecution[], attempt: number): (at: string) => boolean {
  const earlier = executions.filter(execution => execution.attempt < attempt).map(executionInstant);
  const last = earlier.reduce((latest, at) => at > latest ? at : latest, "");
  return at => at > last;
}

export function recordedSteps(
  executions: readonly StepExecution[], attempt: number, reviews: readonly Readonly<{ nodeId: string; at: string }>[],
): readonly RecordedStep[] {
  const recent = sinceRetry(executions, attempt);
  const ran = executions.filter(execution => execution.attempt === attempt && execution.outcome !== "skipped")
    .map(execution => ({ nodeId: nodeIdOfTaskSpanPath(execution.spanPath), at: executionInstant(execution) }));
  return [...reviews.filter(({ at }) => recent(at)), ...ran];
}

export function runStatePresentation(run: RunRecord, source: Pick<ReturnType<typeof createRunStateFacts>, "list">) {
  let admission: RunAdmissionFact | undefined;
  let queueFacts: readonly StoredQueueFact[] = [];
  const steps: StepPresentation[] = [];
  const open = new Map<string, StepPresentation[]>();
  const rows = source.list(run.envelope.runId);
  for (const row of rows) {
    assertRunStateFactOwner(run, row);
    const { fact } = row;
    if (fact.kind === "admitted") {
      if (admission !== undefined) throw new Error("run-state-admission-ambiguous");
      admission = fact;
      continue;
    }
    if (fact.kind === "claimed") continue;
    const key = `${fact.attempt}/${fact.execution}`;
    const pending = open.get(key) ?? [];
    if (fact.kind === "step-started") {
      const step = { attempt: fact.attempt, spanPath: fact.execution, name: fact.name, startedAt: fact.at };
      steps.push(step);
      pending.push(step);
      open.set(key, pending);
    } else {
      let step = pending.pop();
      if (step === undefined) {
        step = { attempt: fact.attempt, spanPath: fact.execution, name: nodeIdOfTaskSpanPath(fact.execution) ?? fact.execution };
        steps.push(step);
      }
      if (fact.attempt === run.envelope.attempt && fact.queueFacts !== undefined) queueFacts = fact.queueFacts;
      step.endedAt = fact.at;
      step.outcome = fact.outcome;
    }
  }
  return { admission, steps, revision: rows.length, queueFacts };
}

export interface ReplayEvidenceSource {
  readReplayEvent?(eventId: string, runId: string): TimelineEventRecord | undefined;
  readRunResult?(runId: string): RunResultRecord | undefined;
}

export class RunReplayResultError extends ProjectionDegradedError {}

function readReplayEvidence<T>(failure: "run-replay-result-invalid" | "run-replay-evidence-invalid", read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (!isStoredRecordIntegrityFailure(error)) throw error;
    throw new RunReplayResultError(failure, { cause: error });
  }
}

function retainedDependencies(authority: RunRecord, source: ReplayEvidenceSource) {
  const { envelope, completion } = authority;
  if (completion?.kind !== "done") return [];
  const read = () => source.readRunResult?.(envelope.runId);
  const result = readReplayEvidence("run-replay-result-invalid", () =>
    envelope.dryRun && envelope.parent?.edgeId === "approved-records" ? displayResult(read) : read());
  if (result === undefined) return [];
  if (result.runId !== envelope.runId || result.workflowId !== envelope.workflow || result.attempt !== envelope.attempt
    || result.descriptorVersion !== envelope.descriptorVersion || result.contractFingerprint !== envelope.contractFingerprint
    || result.configFingerprint !== envelope.configFingerprint || result.configSnapshotId !== envelope.configSnapshotId
    || result.resultDigest !== completion.resultDigest) throw new RunReplayResultError("run-replay-result-identity-mismatch");
  return result.dependencies;
}

function replayedDependency(authority: RunRecord, dependency: ReturnType<typeof retainedDependencies>[number]) {
  if (dependency.state !== "resolved") return undefined;
  const { envelope, claimGeneration } = authority;
  const checkpoint = dependency.checkpoint;
  if (dependency.descriptorVersion !== envelope.descriptorVersion || dependency.contractFingerprint !== envelope.contractFingerprint) return undefined;
  if (checkpoint.workflowId !== envelope.workflow || checkpoint.itemId !== envelope.itemId || checkpoint.attempt > envelope.attempt) return undefined;
  if (checkpoint.runId !== envelope.runId || checkpoint.attempt !== envelope.attempt
    || Number(checkpoint.claimGeneration) !== Number(claimGeneration)) {
    return { attempt: checkpoint.attempt, claimGeneration: checkpoint.claimGeneration };
  }
  return undefined;
}

function authenticatedReplay(authority: RunRecord, source: ReplayEvidenceSource, nodeId: string) {
  const { envelope, claimGeneration } = authority;
  const { runId, workflow, attempt } = envelope;
  const eventId = lifecycleCommandId("timeline-checkpoint-replayed", { runId, nodeId, claimGeneration });
  const event = readReplayEvidence("run-replay-evidence-invalid", () => source.readReplayEvent?.(eventId, runId));
  const payload = event?.payload;
  if (event?.eventId !== eventId || event.source.kind !== "native" || event.workflow !== workflow
    || event.scope.kind !== "run" || event.scope.runId !== runId || payload?.kind !== "checkpoint-replayed"
    || payload.runId !== runId || payload.workflow !== workflow || payload.attempt !== attempt
    || Number(payload.claimGeneration) !== Number(claimGeneration)) return undefined;
  return payload.checkpoint;
}

export function replayPresentation(authority: RunRecord, source: ReplayEvidenceSource, readCheckpoints?: () => readonly RunCheckpointRecord[]) {
  let dependencies: ReadonlyMap<string, ReturnType<typeof retainedDependencies>[number]> | undefined;
  let checkpoints: ReadonlyMap<string, readonly RunCheckpointRecord[]> | undefined;
  return (nodeId: string): { attempt: number; claimGeneration?: number } | undefined => {
    dependencies ??= new Map(retainedDependencies(authority, source).map(entry => [entry.nodeId, entry]));
    const dependency = dependencies.get(nodeId);
    if (dependency !== undefined) return replayedDependency(authority, dependency);
    if (source.readReplayEvent === undefined || readCheckpoints === undefined) return undefined;
    const reference = authenticatedReplay(authority, source, nodeId);
    if (reference === undefined || reference.nodeId !== nodeId || reference.workflowId !== authority.envelope.workflow
      || reference.itemId !== authority.envelope.itemId || reference.attempt > authority.envelope.attempt) return undefined;
    checkpoints ??= readReplayEvidence("run-replay-evidence-invalid", () => Map.groupBy(readCheckpoints(), record => record.nodeId));
    const candidates = checkpoints.get(nodeId)?.filter(record => record.attempt <= authority.envelope.attempt);
    if (!candidates?.some(record => record.descriptorVersion === authority.envelope.descriptorVersion
      && record.contractFingerprint === authority.envelope.contractFingerprint
      && canonicalJsonStringify(timelineCheckpointReference(record)) === canonicalJsonStringify(reference))) return undefined;
    return { attempt: reference.attempt, claimGeneration: reference.claimGeneration };
  };
}

export function checkpointPresentation(readCheckpoints: () => readonly RunCheckpointRecord[]): SubjectCheckpointSource {
  let latestByNode: Map<string, RunCheckpointRecord> | undefined;
  return {
    latestCheckpoint: (_workflowId, _itemId, nodeId) => {
      if (latestByNode === undefined) {
        latestByNode = new Map();
        for (const checkpoint of readCheckpoints()) {
          const latest = latestByNode.get(checkpoint.nodeId);
          if (latest === undefined || checkpoint.attempt > latest.attempt
            || checkpoint.attempt === latest.attempt && checkpoint.claimGeneration > latest.claimGeneration) {
            latestByNode.set(checkpoint.nodeId, checkpoint);
          }
        }
      }
      return latestByNode.get(nodeId);
    },
  };
}
