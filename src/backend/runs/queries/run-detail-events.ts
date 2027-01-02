import type { RunDetailDescriptorView, RunDetailQueryDeps } from "./run-detail-types.js";
import { assertRunTimelineCompatible, hasRunDescriptorDrift, type RunTimelineEvidenceSource } from "./run-timeline-compatibility.js";
import { readStoredRunTimeline } from "./stored-run-read.js";
import type { NativeRunEventWire } from "../../../models/dashboard/run-detail.js";
import { NativeRunEventWireSchema, type TimelineDuration } from "../../../models/dashboard/run-detail.js";
import type { RunRecord } from "../../../models/run/record.js";
import type { RunFoldRecord } from "../projections/run-queue-projection.js";
import { deterministicUuid, nodeIdOfTaskSpanPath } from "../lifecycle/support.js";
import { taskStateOf } from "../../../rules/runs/run-status.js";
import { LogIdentityRefusedError } from "../commands/refusals.js";
import type { TimelineEventRecord } from "../../../models/events/timeline.js";
import { referenceComparisonForGate } from "../../../models/processing/workbooks/reference-fields.js";
import { runTimelineOwnerResolver } from "../../../rules/runs/run-timeline-owner.js";
import { projectRunTimeline } from "../../../workflow-kit/workflow-definition.js";
import { spanDuration, spanNotRunReason, type TimelineNotRunReason } from "./run-detail-steps.js";

type EventInput = {
  authority: RunRecord;
  runId: string;
  row: RunFoldRecord | undefined;
  timeline: ReturnType<typeof projectRunTimeline> | undefined;
  nativeRecords: ReturnType<typeof readStoredRunTimeline>;
  descriptorDrift: boolean;
  workflowAvailable: boolean;
};

function differsFromStored(view: RunDetailDescriptorView | undefined, authority: RunRecord) {
  return view?.version !== authority.envelope.descriptorVersion || view?.contractFingerprint !== authority.envelope.contractFingerprint;
}

function hasEmptyFold(row: RunFoldRecord | undefined) {
  return row !== undefined && row.taskSpans.length === 0 && row.openGates.length === 0 && row.resolvedGates.length === 0;
}

export function readDetailTimeline({ deps, authority, row, descriptorView, evidence }: {
  deps: RunDetailQueryDeps; authority: RunRecord; row: RunFoldRecord | undefined;
  descriptorView: RunDetailDescriptorView | undefined; evidence: RunTimelineEvidenceSource["authority"];
}) {
  const plan = descriptorView?.timeline === undefined ? undefined : { timeline: descriptorView.timeline, nodes: descriptorView.nodes };
  let timeline = plan === undefined ? undefined : projectRunTimeline(plan);
  if (timeline?.some(category => category.key === undefined)) {
    throw new LogIdentityRefusedError("timeline category identity is missing");
  }
  const descriptorDrift = hasRunDescriptorDrift(authority, descriptorView);
  const olderDescriptor = differsFromStored(descriptorView, authority);
  const skipTimeline = hasEmptyFold(row);
  const nativeRecords = skipTimeline
    ? []
    : readStoredRunTimeline(deps, authority);
  if (!olderDescriptor) return { timeline, descriptorDrift, nativeRecords };
  const historicalNodes = assertRunTimelineCompatible(authority, timeline, {
    timeline: deps.timeline, authority: evidence,
  }, { row, records: skipTimeline ? undefined : nativeRecords, allowHistoricalNodes: descriptorDrift });
  if (plan !== undefined && historicalNodes.size > 0) {
    const labels = new Map(row?.taskSpans.map(span => [nodeIdOfTaskSpanPath(span.spanPath), span.name]));
    timeline = projectRunTimeline(plan, [...historicalNodes].map(id => ({
      id, label: referenceComparisonForGate(id) === undefined ? labels.get(id) ?? id : "Review reference spreadsheet differences",
    })));
  }
  return { timeline, descriptorDrift, nativeRecords };
}

function eventIdentity({ authority, runId, timeline, descriptorDrift }: EventInput) {
  const nativeOf = (record: EventInput["nativeRecords"][number], nodeId?: string): NativeRunEventWire => {
    if (record.payload.kind !== "span" || !("runId" in record.payload.event)) throw new LogIdentityRefusedError("timeline event has no run identity");
    const event = record.payload.event;
    if (event.runId !== runId || event.traceId !== authority.envelope.traceId || event.attempt > authority.envelope.attempt) {
      throw new LogIdentityRefusedError("timeline event identity contradicts run authority");
    }
    return NativeRunEventWireSchema.parse({ eventId: record.eventId, order: record.cursor, runId: event.runId, traceId: event.traceId,
      attempt: event.attempt, spanPath: event.spanPath, ...(nodeId === undefined ? {} : { nodeId }) });
  };
  const resolveOwner = runTimelineOwnerResolver(timeline);
  const categoryOf = (nodeId: string | undefined) => {
    if (timeline === undefined) return undefined;
    const owner = resolveOwner(nodeId);
    if (owner.kind !== "owned") throw new LogIdentityRefusedError("timeline node has no unique declared category");
    return owner.step.key;
  };
  const omitUnownedReference = (nodeId: string | undefined) =>
    (timeline === undefined || descriptorDrift)
    && resolveOwner(nodeId).kind === "unowned-reference";
  return { nativeOf, categoryOf, omitUnownedReference };
}

type Entry = {
  at: string;
  label: string;
  state: "pending" | "active" | "done" | "failed" | "blocked" | "cancelled" | "skipped";
  notRun: { state: "absent"; reason: string } | { state: "present"; reason: TimelineNotRunReason };
  durationMs: TimelineDuration;
  seed: string;
  native: NativeRunEventWire;
  categoryKey?: string;
};

function reviewedGates(row: RunFoldRecord | undefined) {
  return new Set([...(row?.openGates ?? []), ...(row?.resolvedGates ?? [])].map(gate => gate.gate));
}

function taskEvents(input: EventInput, identity: ReturnType<typeof eventIdentity>, timelineEntries: Entry[], nativeById: ReadonlyMap<string, TimelineEventRecord>) {
  const { row, authority } = input;
  const { nativeOf, categoryOf, omitUnownedReference } = identity;
  const referenceReviews = reviewedGates(row);
  for (const span of row?.taskSpans ?? []) {
    const nodeId = nodeIdOfTaskSpanPath(span.spanPath);
    const state = taskStateOf(span.outcome);
    if (omitUnownedReference(nodeId) || nodeId !== undefined && referenceComparisonForGate(nodeId) !== undefined
      && state !== "skipped" && !referenceReviews.has(nodeId)) continue;

    const notRun = spanNotRun(span, nodeId, state);
    const record = taskRecord(nativeById, span);
    timelineEntries.push({
      native: nativeOf(record, nodeId),
      categoryKey: categoryOf(nodeId),
      at: span.startedAt ?? span.endedAt ?? authority.envelope.enqueuedAt,
      label: span.name,
      state,
      notRun,
      durationMs: spanDuration(span),
      seed: record.eventId,
    });
  }
  return referenceReviews;
}

function spanNotRun(span: RunFoldRecord["taskSpans"][number], nodeId: string | undefined, state: ReturnType<typeof taskStateOf>) {
  const spanReason = spanNotRunReason(span, nodeId);
  return state !== "skipped"
    ? { state: "absent", reason: "this step ran" } as const
    : spanReason === undefined
      ? { state: "absent", reason: "this step did not run; its span recorded no reason" } as const
      : { state: "present", reason: spanReason } as const;
}

function taskRecord(nativeById: ReadonlyMap<string, TimelineEventRecord>, span: RunFoldRecord["taskSpans"][number]) {
  const record = span.nativeEventId === undefined ? undefined : nativeById.get(span.nativeEventId);
  if (record?.payload.kind !== "span" || !("runId" in record.payload.event)
    || record.payload.event.spanPath !== span.spanPath || record.payload.event.attempt !== span.attempt) {
    throw new LogIdentityRefusedError("task span has no exact native event identity");
  }
  return record;
}

type CurrentGate = Readonly<{ state: "blocked" | "done"; at: string }>;

export function projectDetailEvents(input: EventInput) {
  const { nativeRecords, runId, workflowAvailable } = input;
  const identity = eventIdentity(input);
  const { nativeOf, categoryOf, omitUnownedReference } = identity;
  const timelineEntries: Entry[] = [];
  const gateDuration = {
    state: "absent",
    reason: "a gate is not a task span; the executor measures no duration for it",
  } as const;
  const nativeById = new Map(nativeRecords.map(record => [record.eventId, record]));
  const referenceReviews = taskEvents(input, identity, timelineEntries, nativeById);
  const currentGates = new Map<string, CurrentGate>();
  const gateNotRun = { state: "absent", reason: "a gate is not a workflow step" } as const;
  for (const record of nativeRecords) {
    if (record.payload.kind !== "span") continue;
    const event = record.payload.event;
    if (event.t !== "gate.opened" && event.t !== "gate.resolved") continue;
    if (omitUnownedReference(event.gate)) continue;
    const opened = event.t === "gate.opened";
    const gateNode = workflowAvailable ? event.gate : undefined;
    const native = nativeOf(record, gateNode);
    const state = opened ? "blocked" : "done";
    if (gateNode !== undefined && native.attempt === input.authority.envelope.attempt) {
      currentGates.set(gateNode, { state, at: event.ts });
    }
    timelineEntries.push({ at: event.ts, label: gateNode !== undefined ? `gate:${gateNode}` : opened ? "Gate opened" : "Gate resolved",
      state, notRun: gateNotRun, durationMs: gateDuration, seed: record.eventId, native, categoryKey: categoryOf(gateNode) });
  }
  timelineEntries.sort((a, b) => a.native.order - b.native.order);
  const timelineWire = timelineEntries.map(event => ({
    noteId: deterministicUuid(`timeline:${runId}:${event.seed}`),
    sequence: event.native.order,
    native: event.native,
    categoryKey: event.categoryKey,
    at: event.at,
    label: event.label,
    state: event.state,
    notRun: event.notRun,
    durationMs: event.durationMs,
  }));
  return { timelineWire, referenceReviews, nativeById, currentGates };
}
