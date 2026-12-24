import { LogIdentityRefusedError } from "../commands/refusals.js";
import { timelineNoteLocation } from "../../storage/events/timeline-reader.js";
import { RedactedFieldSchema } from "../../../rules/redaction/redaction.js";
import { maskObservedOcrSsn } from "../../../models/trust/evidence-classification.js";
import { z } from "zod";
import { LogPageCursorSchema, ObservedLogRowWireSchema, LogRowWireSchema, NotePageSchema, NoteWireSchema, type RunDetailSectionResponse } from "../../../models/dashboard/run-detail.js";
import type { RunRecord } from "../../../models/run/record.js";
import type { TimelineLine } from "../../storage/events/timeline-reader.js";
import type { TimelineEventRecord } from "../../../models/events/timeline.js";
import { NoteWireSchema as NoteAtRestSchema, type NoteWire as NoteAtRest, type SpanEventWire } from "../../../models/events/span-wire.js";
import type { RunFoldRecord } from "../projections/run-queue-projection.js";
import { nodeIdOfTaskSpanPath } from "../lifecycle/support.js";
import type { RunDetailQueryDeps, RunDetailDescriptorView, RunDetailDataOriginView } from "./run-detail-types.js";
import { hasRunDescriptorDrift } from "./run-timeline-compatibility.js";
import { serveRunProjection, type ServedRunProjection } from "../projections/served-run-projection.js";
import { dryRunPreviewForLogs } from "./run-logs-dry-run.js";
import { readStoredCommittedNotes, readStoredLogSpans, readStoredRunTimeline, readStoredRunWorkflow, readStoredStepNoteMatches, type StoredRunWorkflow, type StoredStepNoteSource } from "./stored-run-read.js";

import { LOGS_PAGE_SIZE, logIdAt, logIdOf, logSnapshotsFor, type RunNoteScanCache } from "./run-log-snapshots.js";
import { logRowOf, observationRowOf, observedFieldsForLogs, unreadReadFields, type ObservedOperatorField } from "./run-log-rows.js";
export { createRunNoteScanCache, type RunNoteScanCache } from "./run-log-snapshots.js";
export { projectObservedOperatorFields } from "./run-log-rows.js";

type RunLogsSection = Extract<RunDetailSectionResponse, { section: "logs" }>;
type RunAtRestNote = Readonly<{
  runId: string;
  attempt: number;
  traceId: string;
  spanPath: string;
  ts: string;
  level: "error" | "warn" | "waiting" | "step" | "success" | "debug";
  message: string;
  fields?: NoteAtRest["fields"];
  action?: NoteAtRest["action"];
  confirmedAction?: NoteAtRest["confirmedAction"];
}>;

type RunLogProducer = Readonly<{ nodeId: string; step: string; taskId: string; system?: string;
  operatorFields?: RunDetailDataOriginView["operatorFields"]; presentationUnavailable?: true }>;

export type ObservationScan = Readonly<{ kind: "observed"; line: TimelineLine; event: Extract<SpanEventWire, { t: "data.observed" }>;
  producer: RunLogProducer }>;

export type RunLogScanEntry =
  | Readonly<{ kind: "note"; line: TimelineLine; note: RunAtRestNote }>
  | ObservationScan & Readonly<{ fields: readonly ObservedOperatorField[] }>
  | Readonly<{ kind: "transaction-fenced"; line: TimelineLine; event: Extract<SpanEventWire, { t: "transaction.fenced" }>; producer: RunLogProducer }>;

export type RunNoteScanEntry = RunLogScanEntry;

function assertScopedSpanWorkflow(
  event: Extract<SpanEventWire, { runId: string }>,
  line: TimelineLine,
): void {
  if (event.workflow !== line.file.workflow) {
    throw new Error(
      `spans line ${line.file.path}:${String(line.lineNumber)} is filed in workflow ${line.file.workflow} but names `
      + `workflow ${event.workflow}; refusing a span whose durable partition and identity disagree`,
    );
  }
}

function assertRunLogIdentity(
  source: "note" | "span",
  identity: Readonly<{ runId: string; workflow: string; traceId: string; attempt: number }>,
  line: TimelineLine,
  { runId, authority }: { runId: string; authority: RunRecord },
): void {
  const location = `${source}s line ${line.file.path}:${String(line.lineNumber)}`;
  if (identity.runId !== runId) {
    throw new Error(`${location} was indexed for run ${runId} but names run ${identity.runId}`);
  }
  if (identity.workflow !== authority.envelope.workflow) {
    throw new Error(
      `${location} for run ${runId} names workflow ${identity.workflow}, but authority names ${authority.envelope.workflow}`,
    );
  }
  if (identity.traceId !== authority.envelope.traceId) {
    throw new Error(
      `${location} for run ${runId} names ${source} trace ${identity.traceId}, but authority trace is ${authority.envelope.traceId}`,
    );
  }
  const firstAttempt = 1;
  const lastAttempt = authority.envelope.attempt;
  if (identity.attempt < firstAttempt || identity.attempt > lastAttempt) {
    throw new Error(
      `${location} for run ${runId} names attempt ${String(identity.attempt)}, outside the run's legal attempts `
      + `${String(firstAttempt)}..${String(lastAttempt)}`,
    );
  }
}

function producerOf(
  descriptor: RunDetailDescriptorView | undefined,
  event: Extract<SpanEventWire, { t: "data.observed" | "transaction.fenced" }>,
  line: TimelineLine,
  historical: boolean,
): RunLogProducer {
  const nodeId = event.t === "data.observed" ? event.nodeId : event.node;
  const matches = (descriptor?.dataOrigins ?? []).filter((origin) =>
    origin.nodeId === nodeId && origin.taskId === event.taskId);
  if (matches.length === 0 && (historical || descriptor === undefined)) {
    if (!event.spanPath.startsWith(`${event.traceId}/`) || nodeIdOfTaskSpanPath(event.spanPath) !== nodeId) {
      throw new LogIdentityRefusedError(`node ${nodeId} disagrees with the recorded span at ${line.file.path}:${String(line.lineNumber)}`);
    }
    return { nodeId, step: nodeId, taskId: event.taskId, presentationUnavailable: true };
  }
  if (matches.length !== 1) {
    throw new Error(
      `spans line ${line.file.path}:${String(line.lineNumber)} cannot resolve one system for ${event.t} node ${nodeId} `
      + `task ${event.taskId}: descriptor has ${String(matches.length)} matching data origins`,
    );
  }
  const origin = matches[0];
  if (origin === undefined) {
    throw new Error(
      `spans line ${line.file.path}:${String(line.lineNumber)} cannot resolve producer for ${event.t} node ${nodeId} `
      + `task ${event.taskId}: its matching descriptor data origin disappeared`,
    );
  }
  return {
    nodeId: origin.nodeId,
    step: origin.step,
    taskId: origin.taskId,
    ...(origin.operatorFields === undefined ? {} : { operatorFields: origin.operatorFields }),
    ...(origin.system === undefined ? {} : { system: origin.system }),
  };
}

function runNoteEntry(record: TimelineEventRecord, authority: RunRecord, runId: string): Extract<RunLogScanEntry, { kind: "note" }> | undefined {
  if (record.payload.kind !== "note") return undefined;
  const line = timelineNoteLocation(record);
  const note = NoteAtRestSchema.parse(record.payload.note);
  if (note.workflow !== line.file.workflow) {
    throw new Error(
      `notes line ${line.file.path}:${String(line.lineNumber)} is filed in workflow ${line.file.workflow} but names `
      + `workflow ${note.workflow}; refusing a note whose durable partition and identity disagree`,
    );
  }
  if (!("runId" in note) || note.runId !== runId) return undefined;
  assertRunLogIdentity("note", note, line, { runId, authority });
  if (note.action?.kind === "screenshot" && note.action.targetId.endsWith(".browser-capture")) return undefined;
  return { kind: "note", line, note };
}

export function projectCommittedRunNotes(authority: RunRecord, workflow: StoredRunWorkflow, notes: readonly TimelineEventRecord[], getRun: (id: string) => RunRecord | undefined) {
  return readStoredCommittedNotes(notes, workflow).map(record => {
    const entry = runNoteEntry(record, authority, authority.envelope.runId);
    if (entry === undefined) throw new LogIdentityRefusedError("committed run note does not match Logs authority");
    const row = LogRowWireSchema.parse(logRowOf(entry, record.cursor));
    if (row.kind !== "note") throw new LogIdentityRefusedError("committed run note projected as a different row");
    return serveRunProjection(NoteWireSchema, row.note, authority, getRun);
  });
}

function logLinesForRun(
  deps: RunDetailQueryDeps,
  authority: RunRecord,
  runId: string,
): readonly RunLogScanEntry[] {
  const matches: RunLogScanEntry[] = [];

  for (const record of readStoredRunTimeline(deps, authority)) {
    const entry = runNoteEntry(record, authority, runId);
    if (entry !== undefined) matches.push(entry);
  }
  const workflow = readStoredRunWorkflow(deps, authority);
  const descriptor = workflow.state === "registered" ? deps.descriptors.resolve(authority.envelope.workflow) : undefined;
  const historical = hasRunDescriptorDrift(authority, descriptor);
  for (const { line, event } of readStoredLogSpans(deps, authority, workflow)) {
    if (event.t === "data.observed") {
      assertScopedSpanWorkflow(event, line);
      assertRunLogIdentity("span", event, line, { runId, authority });
      const producer = producerOf(descriptor, event, line, historical);
      const entry: ObservationScan = { kind: "observed", line, event: retainedObservation(event), producer };
      const fields = observedFieldsForLogs(entry, historical);
      if (fields.length > 0) matches.push({ ...entry, fields });
      continue;
    }
    assertScopedSpanWorkflow(event, line);
    assertRunLogIdentity("span", event, line, { runId, authority });
    matches.push({ kind: "transaction-fenced", line, event, producer: producerOf(descriptor, event, line, historical) });
  }
  return matches.sort((left, right) => left.line.lineNumber - right.line.lineNumber);
}

function retainedObservation(event: Extract<SpanEventWire, { t: "data.observed" }>): Extract<SpanEventWire, { t: "data.observed" }> {
  return { ...event, points: event.points.map((point) => ({ ...point,
    values: point.values.map((value) => maskObservedOcrSsn(RedactedFieldSchema.parse(value))),
  })) };
}

export function runDataObservationsForRun(
  deps: RunDetailQueryDeps,
  authority: RunRecord,
  runId: string,
): readonly z.infer<typeof ObservedLogRowWireSchema>[] {
  const workflow = readStoredRunWorkflow(deps, authority);
  if (workflow.state === "unavailable") return [];
  const descriptor = deps.descriptors.resolve(authority.envelope.workflow);
  if (descriptor === undefined) return [];
  deps.projection.runFold(runId);
  const historical = hasRunDescriptorDrift(authority, descriptor);
  const observed: ObservationScan[] = [];
  for (const { line, event } of readStoredLogSpans(deps, authority, workflow)) {
    if (event.t !== "data.observed") continue;
    assertScopedSpanWorkflow(event, line);
    assertRunLogIdentity("span", event, line, { runId, authority });
    observed.push({ kind: "observed", line, event: retainedObservation(event), producer: producerOf(descriptor, event, line, historical) });
  }
  observed.sort((left, right) => left.event.observedAt.localeCompare(right.event.observedAt));
  return observed.map((entry, sequence) => ObservedLogRowWireSchema.parse(observationRowOf(entry, sequence)));
}

export function searchRunStepNotes(authority: RunRecord, workflow: StoredRunWorkflow, query: string, source: StoredStepNoteSource) {
  const runId = authority.envelope.runId;
  const matches = readStoredStepNoteMatches(source, workflow, query, runId);
  const matchedNoteIds = matches.map(record => {
    if (record.payload.kind !== "note" || !("runId" in record.payload.note) || record.payload.note.level !== "step") {
      throw new LogIdentityRefusedError("log-search-step-note-invalid");
    }
    const line = timelineNoteLocation(record);
    assertRunLogIdentity("note", record.payload.note, line, { runId, authority });
    return logIdAt(line);
  });
  const indexedNoteIds = source.stepNoteKeys(runId).map(({ id, cursor }) => logIdAt({ file: { path: `timeline:${id}` }, lineNumber: cursor }));
  return { runId, matchedNoteIds, indexedNoteIds };
}

export function buildRunLogsSection(
  deps: RunDetailQueryDeps,
  runId: string,
  row: RunFoldRecord | undefined,
  { authority, cursorInput, noteScanCache }: { authority: RunRecord; cursorInput?: string; noteScanCache?: RunNoteScanCache }
): RunDetailSectionResponse {
  const snapshots = logSnapshotsFor(deps, noteScanCache);
  if (cursorInput === undefined) {
    const snapshot = snapshots.start(runId, () => logLinesForRun(deps, authority, runId), authority.envelope.attempt);
    return { section: "logs", payload: NotePageSchema.parse(logsPage({ deps, runId, authority, row }, snapshot, 0, LOGS_PAGE_SIZE)) };
  }
  const cursor = LogPageCursorSchema.parse(cursorInput);
  const [, snapshotId, offsetText] = cursor.split(":");
  if (snapshotId === undefined || offsetText === undefined) throw new Error(`log cursor ${cursor} is incomplete`);
  const page = logsPage({ deps, runId, authority, row }, snapshots.resume(runId, snapshotId, authority.envelope.attempt), Number(offsetText), LOGS_PAGE_SIZE);
  return { section: "logs", payload: NotePageSchema.parse(page) };
}

export function buildRunLogsWhole(
  deps: RunDetailQueryDeps,
  runId: string,
  row: RunFoldRecord | undefined,
  authority: RunRecord,
): { section: "logs"; payload: ServedRunProjection<RunLogsSection["payload"]> } {
  const entries = logLinesForRun(deps, authority, runId);
  const page = logsPage({ deps, runId, authority, row }, { id: "whole", entries }, 0, entries.length);
  return { section: "logs", payload: serveRunProjection(NotePageSchema, page, authority, id => deps.authority.getRun(id)) };
}

type Snapshot = ReturnType<RunNoteScanCache["resume"]>;
const snapshotFields = new WeakMap<Snapshot, {
  version: number;
  eventCount: number | undefined;
  unread: ReturnType<typeof unreadReadFields>;
  dryRunPreview: ReturnType<typeof dryRunPreviewForLogs>;
}>();

function logsPage(
  { deps, runId, authority, row }: { deps: RunDetailQueryDeps; runId: string; authority: RunRecord; row: RunFoldRecord | undefined },
  snapshot: Snapshot,
  offset: number,
  size: number,
) {
  const all = snapshot.entries;
  const { dryRun } = authority.envelope;
  let fields = snapshotFields.get(snapshot);
  if (fields === undefined || fields.version !== authority.version || fields.eventCount !== row?.eventCount) {
    fields = { version: authority.version, eventCount: row?.eventCount,
      unread: unreadReadFields(deps, authority, all), dryRunPreview: dryRun ? dryRunPreviewForLogs(deps, authority, row) : undefined };
    snapshotFields.set(snapshot, fields);
  }
  const { unread, dryRunPreview } = fields;
  const rows = all.slice(offset, offset + size).map((entry, index) => logRowOf(entry, offset + index,
    { dryRun, unreadLabels: unread?.logId === logIdOf(entry) ? unread.labels : [] }));
  return {
    runId,
    ...(dryRun ? { dryRunPreview } : {}),
    rows,
    notes: rows.flatMap((row) => row.kind === "note" ? [row.note] : []),
    nextCursor: offset + size < all.length
      ? { state: "present", value: `lc:${snapshot.id}:${String(offset + size)}` }
      : { state: "absent", reason: "end-of-page" },
  };
}
