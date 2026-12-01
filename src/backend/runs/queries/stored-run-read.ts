import { UNAVAILABLE_WORKFLOW_ID, UNAVAILABLE_WORKFLOW_LABEL } from "../../../models/dashboard/projection.js";
import type { TimelineEventRecord } from "../../../models/events/timeline.js";
import type { ObservedDataPointWire } from "../../../models/events/types.js";
import type { RunRecord } from "../../../models/run/record.js";
import { LogIdentityRefusedError } from "../commands/refusals.js";
import { isLiveRunNote } from "../../storage/events/log-mutations.js";
import { readTimelineRecords } from "../../storage/events/timeline-reader.js";
import type { RunDetailDescriptorView, RunDetailQueryDeps } from "./run-detail-types.js";

export function storedWorkflowView<Descriptor>(resolve: (id: string) => Descriptor | undefined, workflowId: string) {
  const descriptor = resolve(workflowId);
  return descriptor === undefined ? { state: "unavailable" as const, label: UNAVAILABLE_WORKFLOW_LABEL, workflowId: UNAVAILABLE_WORKFLOW_ID }
    : { state: "registered" as const, descriptor, workflowId };
}

export function readStoredRunWorkflow(deps: Pick<RunDetailQueryDeps, "canonical" | "descriptors">, run: RunRecord) {
  const descriptors = deps.canonical?.descriptors ?? deps.descriptors;
  return storedWorkflowView<RunDetailDescriptorView>(id => descriptors.resolve(id), run.envelope.workflow);
}

export type StoredRunWorkflow = ReturnType<typeof readStoredRunWorkflow>;

function storedRunNote(record: TimelineEventRecord, workflow: StoredRunWorkflow): TimelineEventRecord {
  if (workflow.state === "registered" || record.payload.kind !== "note") return record;
  const { note } = record.payload;
  const { pid, ts, workflow: workflowId, spanPath, level } = note;
  const body = { pid, ts, workflow: workflowId, spanPath, level, message: workflow.label };
  return { ...record, payload: { kind: "note", note: "runId" in note
    ? { ...body, runId: note.runId, traceId: note.traceId, attempt: note.attempt }
    : { ...body, workerId: note.workerId } } };
}

export function readStoredCommittedNotes(records: readonly TimelineEventRecord[], workflow: StoredRunWorkflow) {
  return records.map(record => {
    if (!isLiveRunNote(record)) throw new LogIdentityRefusedError("committed run note does not match Logs authority");
    return storedRunNote(record, workflow);
  });
}

export interface StoredStepNoteSource {
  stepNoteKeys(runId: string): readonly { id: string; cursor: number }[];
  searchStepNotes(query: string, runId: string): readonly TimelineEventRecord[];
}

export function readStoredStepNoteMatches(source: StoredStepNoteSource, workflow: StoredRunWorkflow, query: string, runId: string) {
  return workflow.state === "registered" ? source.searchStepNotes(query, runId) : [];
}

export function readStoredRunTimeline(deps: RunDetailQueryDeps, run: RunRecord) {
  const records = readTimelineRecords(deps.timeline, 0, run.envelope.runId).records;
  const workflow = readStoredRunWorkflow(deps, run);
  if (workflow.state === "registered") return records;
  return records.flatMap((record): TimelineEventRecord[] => {
    const { payload } = record;
    if (payload.kind === "note" && !(payload.note.action?.kind === "screenshot" && payload.note.action.targetId.endsWith(".browser-capture"))) {
      return [storedRunNote(record, workflow)];
    }
    if (payload.kind === "span" && (payload.event.t === "gate.opened" || payload.event.t === "gate.resolved")) {
      // The gate ID stays for timeline ownership checks; run detail serves no gate ID for an unavailable workflow.
      const { parentSpanPath: _parent, ...event } = payload.event;
      const neutral = { ...event, spanPath: event.traceId };
      return [{ ...record, payload: { kind: "span", event: neutral.t === "gate.resolved"
        ? { ...neutral, resolutionKey: "unavailable", resultHash: "0".repeat(64) } : neutral } }];
    }
    if (payload.kind === "span" && ["span.started", "span.ended"].includes(payload.event.t)
      || payload.kind === "write-parked") return [record];
    return [];
  });
}

export function readStoredLogSpans(deps: RunDetailQueryDeps, run: RunRecord, workflow: StoredRunWorkflow) {
  const entries = deps.projection.runLogSnapshot(run.envelope.runId).entries;
  if (workflow.state === "registered") return entries;
  return entries.map(({ line, event }) => {
    if (event.t !== "data.observed") return { line, event };
    const points: ObservedDataPointWire[] = event.points.slice(0, 1).map(({ direction }) => ({
      direction, field: "historicalObservation", values: [{ key: "historicalObservation", value: "Unavailable for this historical run",
        state: "allowed", classification: "safe-diagnostic", transform: "allow" }],
    }));
    return { line: { ...line, text: "" }, event: { ...event, points } };
  });
}

export function readStoredGateRecords(deps: RunDetailQueryDeps, run: RunRecord) {
  return readStoredRunWorkflow(deps, run).state === "registered" ? deps.authority.listGateResults(run.envelope.runId) : [];
}
