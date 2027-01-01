import { assertLaunchEvidence } from "../lifecycle/failed-launch.js";
import { UNAVAILABLE_WORKFLOW_ID, UNAVAILABLE_WORKFLOW_LABEL } from "../../../models/dashboard/projection.js";
import type { TimelineEventRecord } from "../../../models/events/timeline.js";
import type { ObservedDataPointWire } from "../../../models/events/span-wire.js";
import type { RunRecord } from "../../../models/run/record.js";
import type { RunExistence } from "../../../models/config/authority.js";
import type { FailureDetailWire, RunCaptureArtifactWire } from "../../../models/dashboard/run-detail.js";
import { projectFailureDisplay } from "../../../models/dashboard/failure-display.js";
import { LogIdentityRefusedError } from "../commands/refusals.js";
import { isLiveRunNote } from "../../storage/events/log-mutations.js";
import { readTimelineRecords } from "../../storage/events/timeline-reader.js";
import type { RunDetailDescriptorView, RunDetailQueryDeps } from "./run-detail-types.js";
import { runTimelineOwnerResolver } from "../../../rules/runs/run-timeline-owner.js";
import { retainedRunProtectedBindings } from "../../../models/write-safety/protected-input.js";
import type { BulkRunCommandOutcome } from "../../../rules/commands/commands.js";

const UNAVAILABLE_GATE_ID = "unavailable-gate";
const unownedGate = runTimelineOwnerResolver();

export function storedWorkflowView<Descriptor>(resolve: (id: string) => Descriptor | undefined, workflowId: string) {
  const descriptor = resolve(workflowId);
  return descriptor === undefined ? { state: "unavailable" as const, label: UNAVAILABLE_WORKFLOW_LABEL, workflowId: UNAVAILABLE_WORKFLOW_ID }
    : { state: "registered" as const, descriptor, workflowId };
}

type RegisteredRunExistence = Exclude<RunExistence, { state: "absent" }>
  | (Extract<RunExistence, { state: "absent" }> & { readonly workflowUnavailable?: true });

export function registeredRunReader(reader: Readonly<{ read(runId: string): RunExistence }>, resolve: (workflowId: string) => unknown) {
  return { read(runId: string): RegisteredRunExistence {
    const existence = reader.read(runId);
    if (existence.state !== "present" || resolve(existence.run.envelope.workflow) !== undefined) return existence;
    if (existence.run.envelope.runId !== runId) throw new Error(`TRUST_RUN_IDENTITY_MISMATCH: ${runId}`);
    return { state: "absent", runId: existence.run.envelope.runId, workflowUnavailable: true };
  } };
}

export interface StoredCommandWorkflows {
  resolve(workflowId: string): unknown;
  runWorkflow(runId: string): string | undefined;
  workerWorkflow?(workerId: string): string | undefined;
}

export function isRetiredStoredCommand(ports: StoredCommandWorkflows, request: Readonly<{ target: object }>, result?: object): boolean {
  const workflowOf = (target: object): string | undefined => {
    if ("workflowId" in target && typeof target.workflowId === "string") return target.workflowId;
    if ("runId" in target && typeof target.runId === "string") return ports.runWorkflow(target.runId);
    if ("workerId" in target && typeof target.workerId === "string") return ports.workerWorkflow?.(target.workerId);
    return undefined;
  };
  const affected: unknown = result !== undefined && "affectedTargets" in result ? result.affectedTargets : [];
  const listed: readonly unknown[] = Array.isArray(affected) ? affected : [];
  const targets = [request.target, ...listed].filter((target): target is object => typeof target === "object" && target !== null);
  return targets.some(target => {
    const workflow = workflowOf(target);
    return workflow !== undefined && ports.resolve(workflow) === undefined;
  });
}

export function readStoredBulkChildOutcome(outcome: BulkRunCommandOutcome, retired: boolean): BulkRunCommandOutcome {
  return retired ? { ...outcome, detail: UNAVAILABLE_WORKFLOW_LABEL } : outcome;
}

export function readStoredRunWorkflow(deps: Pick<RunDetailQueryDeps, "canonical" | "descriptors">, run: RunRecord) {
  if (run.lifecycle.state === "terminal" && run.lifecycle.launchFailure !== undefined) {
    assertLaunchEvidence(deps.canonical?.database.authority, run);
  }
  const descriptors = deps.canonical?.descriptors ?? deps.descriptors;
  return storedWorkflowView<RunDetailDescriptorView>(id => descriptors.resolve(id), run.envelope.workflow);
}

export type StoredRunWorkflow = ReturnType<typeof readStoredRunWorkflow>;

export function readStoredCaptureArtifacts(artifacts: readonly RunCaptureArtifactWire[], workflow: StoredRunWorkflow) {
  if (workflow.state === "registered") return artifacts;
  return artifacts.map(({ artifact, origins }) => ({ artifact, origins: origins.map(({ bundleId, originKind }) => ({ bundleId, originKind })) }));
}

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
  return records.flatMap(record => historicalEvents(record, workflow, run));
}

function historicalEvents(record: TimelineEventRecord, workflow: StoredRunWorkflow, run: RunRecord): TimelineEventRecord[] {
  const { payload } = record;
  if (payload.kind === "note" && !(payload.note.action?.kind === "screenshot" && payload.note.action.targetId.endsWith(".browser-capture"))) {
    return [storedRunNote(record, workflow)];
  }
  if (payload.kind === "span" && (payload.event.t === "gate.opened" || payload.event.t === "gate.resolved")) {
    return historicalGate(record, payload.event, run);
  }
  if (payload.kind === "span" && ["span.started", "span.ended"].includes(payload.event.t)
    || payload.kind === "write-parked") return [record];
  return [];
}

export function readLogOrder(deps: Pick<RunDetailQueryDeps, "timeline">, runId: string) {
  const { records, cursor: through } = readTimelineRecords(deps.timeline, 0, runId);
  const cursors = new Map(records.map(record => [record.eventId, record.cursor]));
  return <Native extends { eventId: string; order: number }>(native: Native): Native =>
    ({ ...native, order: cursors.get(native.eventId) ?? through + native.order });
}

type HistoricalSpan = Extract<TimelineEventRecord["payload"], { kind: "span" }>["event"];

function historicalGate(record: TimelineEventRecord, gateEvent: Extract<HistoricalSpan, { t: "gate.opened" | "gate.resolved" }>, run: RunRecord): TimelineEventRecord[] {
  const { parentSpanPath: _parent, ...event } = gateEvent;
  if (event.runId !== run.envelope.runId || event.workflow !== run.envelope.workflow || record.workflow !== run.envelope.workflow) {
    throw new LogIdentityRefusedError("retained gate event identity contradicts run authority");
  }
  if (unownedGate(event.gate).kind === "unowned-reference") return [];
  const neutral = { ...event, workflow: UNAVAILABLE_WORKFLOW_ID, gate: UNAVAILABLE_GATE_ID, spanPath: event.traceId };
  return [{ ...record, workflow: UNAVAILABLE_WORKFLOW_ID, payload: { kind: "span", event: neutral.t === "gate.resolved"
    ? { ...neutral, resolutionKey: "unavailable", resultHash: "0".repeat(64) } : neutral } }];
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

export function readStoredGateRecords(deps: Readonly<{ authority: Pick<RunDetailQueryDeps["authority"], "listGateResults"> }>, run: RunRecord,
  workflow: Readonly<{ state: StoredRunWorkflow["state"] }>) {
  return workflow.state === "registered" ? deps.authority.listGateResults(run.envelope.runId) : [];
}

export function readStoredRunTitle(workflow: Readonly<{ state: StoredRunWorkflow["state"] }>, run: RunRecord, registered: () => string): string {
  if (workflow.state === "registered") return registered();
  return (retainedRunProtectedBindings(run).length > 0 ? undefined : run.displayName) ?? UNAVAILABLE_WORKFLOW_LABEL;
}

export function readStoredParkedWriteChecks<Check>(deps: RunDetailQueryDeps, run: RunRecord,
  audits: { parkedWriteChecks(runId: string): readonly Check[] } | undefined): readonly Check[] {
  return readStoredRunWorkflow(deps, run).state === "registered" ? audits?.parkedWriteChecks(run.envelope.runId) ?? [] : [];
}

const UNAVAILABLE_FAILURE_PROSE = `${UNAVAILABLE_WORKFLOW_LABEL}. Stored failure details are not shown for this historical run.`;

export function readStoredFailureEvidence(failure: FailureDetailWire, workflow: StoredRunWorkflow): FailureDetailWire {
  if (workflow.state === "registered") return failure;
  const { page: _page, action: _action, nodeId: _nodeId, taskId: _taskId, ...rest } = failure;
  return { ...rest, workflowId: UNAVAILABLE_WORKFLOW_ID, summary: UNAVAILABLE_FAILURE_PROSE, display: projectFailureDisplay(failure),
    subject: { state: "absent", reason: UNAVAILABLE_FAILURE_PROSE },
    causeChain: [{ code: failure.code, summary: UNAVAILABLE_FAILURE_PROSE, role: "primary", transient: failure.transient }],
    remediation: [{ kind: "no-safe-action", message: UNAVAILABLE_FAILURE_PROSE }] };
}
