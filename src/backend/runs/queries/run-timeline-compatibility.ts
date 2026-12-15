import { runTimelineOwnerResolver } from "../../../rules/runs/run-timeline-owner.js";
import type { TimelineEventRecord } from "../../../models/events/timeline.js";
import type { NoteWire } from "../../../models/events/span-wire.js";
import type { RunRecord } from "../../../models/run/record.js";
import type { DeclaredActionOccurrence } from "../../../rules/workflow/task-provenance.js";
import type { RunFoldRecord } from "../projections/run-queue-projection.js";
import { LogIdentityRefusedError } from "../commands/refusals.js";
import { nodeIdOfTaskSpanPath } from "../lifecycle/support.js";
import { readTimelineRecords } from "../../storage/events/timeline-reader.js";
import type { RunDetailDescriptorView, RunDetailQueryDeps } from "./run-detail-types.js";

export type RunTimelineEvidenceSource = Pick<RunDetailQueryDeps, "timeline"> & {
  authority: Pick<RunDetailQueryDeps["authority"], "listCheckpoints" | "listGateResults">;
};
type RecordedAction = NonNullable<NonNullable<NoteWire["action"]>["operation"]> | DeclaredActionOccurrence;

export function assertRunStateTimelineCompatible(run: RunRecord, timeline: RunDetailDescriptorView["timeline"],
  authority: RunTimelineEvidenceSource["authority"], steps: readonly { spanPath: string }[]) {
  if (timeline === undefined) return;
  const { node } = compatibleNodes(timeline, false);
  for (const step of steps) node(nodeIdOfTaskSpanPath(step.spanPath));
  assertStateNodes(run, authority, node);
}

export function hasRunDescriptorDrift(run: RunRecord,
  descriptor: Pick<RunDetailDescriptorView, "version" | "contractFingerprint"> | undefined): boolean {
  return descriptor?.version !== undefined && descriptor.contractFingerprint !== undefined
    && (descriptor.version !== run.envelope.descriptorVersion || descriptor.contractFingerprint !== run.envelope.contractFingerprint);
}

function compatibleNodes(timeline: NonNullable<RunDetailDescriptorView["timeline"]>, allowHistoricalNodes: boolean) {
  const historicalNodes = new Set<string>();
  if (timeline.some(category => category.key === undefined)) throw new LogIdentityRefusedError("timeline category identity is missing");
  const resolveOwner = runTimelineOwnerResolver(timeline);
  const node = (id: string | undefined) => {
    const owner = resolveOwner(id);
    if (id === undefined || owner.kind === "ambiguous" || !allowHistoricalNodes && owner.kind !== "owned") {
      throw new LogIdentityRefusedError("timeline node has no unique declared category");
    }
    if (owner.kind !== "owned") historicalNodes.add(id);
  };
  return { node, historicalNodes };
}

function assertStateNodes(run: RunRecord, authority: RunTimelineEvidenceSource["authority"], node: (id: string | undefined) => void) {
  for (const checkpoint of authority.listCheckpoints(run.envelope.workflow, run.envelope.itemId, run.envelope.runId)) {
    if (checkpoint.runId === run.envelope.runId) node(checkpoint.nodeId);
  }
  for (const gate of authority.listGateResults(run.envelope.runId)) {
    node(gate.nodeId);
    node(gate.gateId);
  }
  if (run.lifecycle.state === "parked-gate") {
    node(run.lifecycle.gateId);
    node(run.lifecycle.resumeAt);
  }
  if (run.lifecycle.state === "running" && run.lifecycle.currentNodeId !== undefined) node(run.lifecycle.currentNodeId);
}

type VisitNode = (id: string | undefined) => void;
type VisitIdentity = (value: Readonly<{ runId: string; nodeId: string }> | undefined) => void;
type Producer = NonNullable<NonNullable<RecordedAction["value"]>["producer"]>;

function visitChildInputs(producer: Extract<Producer, { kind: "child-output" }>, run: RunRecord, node: VisitNode,
  identity: VisitIdentity) {
  for (const input of producer.inputs ?? []) {
    if (input.identity?.runId === run.envelope.runId || input.identities?.some(value => value.runId === run.envelope.runId)) node(input.source.entryId);
    identity(input.identity);
    for (const upstream of input.identities ?? []) identity(upstream);
  }
}

function visitTransformationInputs(producer: Extract<Producer, { kind: "transformation" }>, node: VisitNode,
  identity: VisitIdentity) {
  for (const input of producer.inputs ?? []) {
    if (input.source.kind === "task-output" || input.source.kind === "child-output") node(input.source.entryId);
    for (const child of input.childResults ?? []) node(child.source.entryId);
    for (const upstream of input.identities) identity(upstream);
  }
}

function visitAction(value: RecordedAction | undefined, run: RunRecord, node: VisitNode) {
  const identity: VisitIdentity = value => {
    if (value?.runId === run.envelope.runId) node(value.nodeId);
  };
  if (value === undefined) return;
  identity(value);
  const producer = value.value?.producer;
  if (producer?.kind === "task-output") {
    node(producer.entryId);
    identity(producer.source);
  } else if (producer?.kind === "transformation") {
    visitTransformationInputs(producer, node, identity);
  } else if (producer?.kind === "child-output") {
    node(producer.entryId);
    identity(producer.source);
    visitChildInputs(producer, run, node, identity);
  }
}

function visitNote(note: NoteWire, run: RunRecord, node: VisitNode) {
  const action = (value: RecordedAction | undefined) => visitAction(value, run, node);
  if (!("runId" in note) || note.runId !== run.envelope.runId) return;
  if (note.action !== undefined) {
    node(note.action.operation?.nodeId ?? nodeIdOfTaskSpanPath(note.spanPath));
    action(note.action.operation);
  }
  if (note.confirmedAction !== undefined) {
    action(note.confirmedAction.action);
    if (note.confirmedAction.kind === "fact") {
      action(note.confirmedAction.proof.verifier);
      if (note.confirmedAction.durableProof !== undefined) node(note.confirmedAction.durableProof.checkpointNodeId);
    }
  }
}

function visitSpan(event: Extract<TimelineEventRecord["payload"], { kind: "span" }>["event"], run: RunRecord, node: VisitNode) {
  if ("runId" in event && event.runId !== run.envelope.runId) return;
  if ((event.t === "span.started" || event.t === "span.ended") && event.kind === "task") node(nodeIdOfTaskSpanPath(event.spanPath));
  else if (event.t === "gate.opened" || event.t === "gate.resolved") node(event.gate);
  else if (event.t === "data.observed") node(event.nodeId);
  else if (event.t === "transaction.fenced" || event.t === "transaction.previewed") node(event.node);
}

function visitRecord({ payload }: TimelineEventRecord, run: RunRecord, node: VisitNode) {
  if (payload.kind === "span") visitSpan(payload.event, run, node);
  else if (payload.kind === "checkpoint-recorded" || payload.kind === "checkpoint-replayed" || payload.kind === "operation-confirmed") {
    node(payload.checkpoint.nodeId);
  } else if (payload.kind === "write-parked") node(payload.nodeId);
  else if (payload.kind === "note") visitNote(payload.note, run, node);
}

export function assertRunTimelineCompatible(
  run: RunRecord,
  timeline: RunDetailDescriptorView["timeline"],
  source: RunTimelineEvidenceSource,
  { row, records, allowHistoricalNodes = false }: { row?: RunFoldRecord; records?: readonly TimelineEventRecord[]; allowHistoricalNodes?: boolean } = {}
): ReadonlySet<string> {
  if (timeline === undefined) return new Set();
  const { node, historicalNodes } = compatibleNodes(timeline, allowHistoricalNodes);
  for (const span of row?.taskSpans ?? []) node(nodeIdOfTaskSpanPath(span.spanPath));
  for (const gate of [...row?.openGates ?? [], ...row?.resolvedGates ?? []]) node(gate.gate);
  assertStateNodes(run, source.authority, node);
  for (const record of records ?? readTimelineRecords(source.timeline, 0, run.envelope.runId).records) {
    visitRecord(record, run, node);
  }
  return historicalNodes;
}
