import { LogIdentityRefusedError } from "../../commands/refusals.js";
import { projectFailureDisplay } from "../../../../models/dashboard/failure-display.js";
import type { FailureDisplaySchema } from "../../../../models/dashboard/failure-display.js";
import type { TimelineEventRecord } from "../../../../models/events/timeline.js";
import { projectObservedOperatorFields } from "../run-logs.js";
import { hasRunDescriptorDrift } from "../run-timeline-compatibility.js";
import { nodeIdOfTaskSpanPath } from "../../lifecycle/support.js";
import { retainedRunProtectedBindings } from "../../../../models/write-safety/protected-input.js";
import { z } from "zod";
import { projectFailureForOperator, type FailureRecord } from "../../../../models/trust/failure.js";
import type { RunRecord } from "../../../../models/run/record.js";
import type { RunDetailQueryDeps } from "../run-detail-types.js";

function failureSpan(record: TimelineEventRecord, failure: FailureRecord) {
  if (Date.parse(record.occurredAt) > Date.parse(failure.occurredAt)) return undefined;
  const payload = record.payload;
  if (payload.kind !== "span" && payload.kind !== "note") return undefined;
  const identity = payload.kind === "span" ? payload.event : payload.note;
  if (!("runId" in identity) || identity.attempt !== failure.attempt) return undefined;
  if (identity.traceId !== failure.traceId) throw new LogIdentityRefusedError("RUN_LOG_FAILURE_NATIVE_IDENTITY_MISMATCH");
  if (payload.kind !== "span") return undefined;
  const event = payload.event;
  return event;
}

type Observation = Extract<NonNullable<ReturnType<typeof failureSpan>>, { t: "data.observed" }>;
type Display = z.infer<typeof FailureDisplaySchema>;

function observedProgress(event: Observation, failure: FailureRecord,
  { descriptor, historical, protectedInput }: { descriptor: ReturnType<RunDetailQueryDeps["descriptors"]["resolve"]>; historical: boolean; protectedInput: boolean },
  progress: { lastCompleted?: string; field?: Display["field"] }) {
  if (Date.parse(event.observedAt) > Date.parse(failure.occurredAt)) return;
  if (event.nodeId !== nodeIdOfTaskSpanPath(event.spanPath)) throw new LogIdentityRefusedError("RUN_LOG_FAILURE_NATIVE_IDENTITY_MISMATCH");
  const origin = descriptor?.dataOrigins?.find(entry => entry.nodeId === event.nodeId && entry.taskId === event.taskId);
  const fields = historical ? origin?.operatorFields?.filter(field => field.display === undefined) : origin?.operatorFields;
  for (const observed of projectObservedOperatorFields(event, fields)) {
    const outcome = observedOutcome(observed, event, failure);
    if (outcome === undefined) continue;
    progress.lastCompleted = `${outcome} ${observed.label}`;
    if (!protectedInput && observed.point.values.every(value => value.state === "allowed")) {
      progress.field = { label: observed.label, value: observed.value, outcome };
    }
  }
}

function observedOutcome(observed: ReturnType<typeof projectObservedOperatorFields>[number], event: Observation, failure: FailureRecord) {
  return observed.direction === "read" ? "Read"
    : observed.direction === "write" && observed.point.field === "emplId"
      && event.taskId === "ucpath/read-paypath-position" && event.taskId === failure.taskId
      && event.nodeId === failure.nodeId && failure.code === "UNEXPECTED_PAGE_STATE" ? "Provided" : undefined;
}

export function failureDisplayFacts(deps: RunDetailQueryDeps, run: RunRecord, failure: FailureRecord,
  records: readonly TimelineEventRecord[]): z.infer<typeof FailureDisplaySchema> {
  const descriptor = deps.descriptors.resolve(run.envelope.workflow);
  const historical = hasRunDescriptorDrift(run, descriptor);
  const labels = new Map(descriptor?.timeline?.flatMap(step => step.nodes.map(node => [node.id, node.label] as const)));
  const title = failure.nodeId === undefined ? undefined : labels.get(failure.nodeId);
  const protectedInput = retainedRunProtectedBindings(run).length > 0;
  const projected = projectFailureForOperator(failure, protectedInput);
  const display = { ...projectFailureDisplay(projected), ...(title === undefined ? {} : { title }), observation: projected.summary };
  const progress: { lastCompleted?: string; field?: Display["field"] } = {};
  for (const record of records) {
    const event = failureSpan(record, failure);
    if (event === undefined) continue;
    if (event.t === "span.ended" && event.kind === "task" && event.outcome === "done") {
      const nodeId = nodeIdOfTaskSpanPath(event.spanPath);
      const label = nodeId === undefined ? undefined : labels.get(nodeId);
      if (label !== undefined) progress.lastCompleted = label;
    } else if (event.t === "data.observed") {
      observedProgress(event, failure, { descriptor, historical, protectedInput }, progress);
    }
  }
  return { ...display, ...(title === undefined ? {} : { attemptedAction: title }), ...progress };
}
