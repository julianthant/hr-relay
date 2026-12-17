import { createHash } from "node:crypto";
import type { TimelineEventRecord } from "../../../models/events/timeline.js";
import type { RunQueuedWire, SpanEventWire } from "../../../models/events/span-wire.js";
import { NodeIdSchema, PositiveIntSchema } from "../../../rules/identity/ids.js";
import { type TimelineAuthorityVisit } from "./authority-doctor-reads.js";
import type { EarlierRunEvents } from "./authority-repositories.js";
import { SpanAuthorityRunRootSchema, type SpanAuthorityRunRoot } from "./recovery-contracts.js";
import { admitAfterTerminal, closeRunSegment, lacksReopenedClaim, loadTerminalSegments, type TerminalReopenState, type TerminalReopens, type TerminalSegments } from "./terminal-reopen-authority.js";

function spanFileLabel(fileName: string): string {
  return `sha256:${createHash("sha256").update(fileName).digest("hex").replace(/(.{4})(?=.)/gu, "$1-")}`;
}

type PriorFailedRunEnd = Readonly<{
  pid: number;
  claimGeneration: number;
  priorTimestampMs: number;
}>;

type MutableSpanAuthorityRoot = {
  readonly queued: RunQueuedWire;
  finalAttempt: number;
  possibleExternalWrite: boolean;
  readonly streamIssues: string[];
  lastTimestampMs: number;
  terminal: boolean;
  readonly reopens: TerminalReopens; readonly reopenState: TerminalReopenState;
  priorFailedRunEnd: PriorFailedRunEnd | undefined;
  readonly taskSpans: Map<string, number>;
};

function addStreamIssue(root: MutableSpanAuthorityRoot, issue: string): void {
  if (!root.streamIssues.includes(issue)) root.streamIssues.push(issue);
}

function isRootLevelRunEvent(event: SpanEventWire): boolean {
  if (!("runId" in event)) return false;
  if (event.t === "span.started" || event.t === "span.ended") return event.kind === "run";
  return event.t === "run.claimed"
    || event.t === "run.requeued"
    || event.t === "gate.opened"
    || event.t === "gate.resolved"
    || event.t === "transaction.previewed";
}

type RunScopedEvent = Extract<Exclude<SpanEventWire, RunQueuedWire>, { runId: string }>;

type RunEventSource = Readonly<{
  fileName: string;
  lineNumber: number;
  lastAttemptByItem: Map<string, number>;
  native: boolean;
}>;

type RunEventCheck = Readonly<{
  root: MutableSpanAuthorityRoot;
  event: RunScopedEvent;
  native: boolean;
  key: string | undefined;
  rootPrefix: string;
  timestampMs: number;
  location: () => string;
  issue: (detail: string) => void;
}>;

function isFailedClaimTaskPath(relativePath: string, claimGeneration: number): boolean {
  const taskPath = /^([^/#]+)#([1-9]\d*)\.([1-9]\d*)$/u.exec(relativePath);
  return taskPath?.[2] === String(claimGeneration) && NodeIdSchema.safeParse(taskPath[1]).success
    && PositiveIntSchema.safeParse(Number(taskPath[3])).success;
}

function isLateFailedTaskEnd({ root, event, native, key, rootPrefix, timestampMs }: RunEventCheck, failedEnd: PriorFailedRunEnd | undefined): boolean {
  if (!native || failedEnd === undefined || key === undefined || !event.spanPath.startsWith(rootPrefix)) return false;
  if (event.t !== "span.ended" || event.outcome !== "failed") return false;
  if (failedEnd.pid !== event.pid || root.taskSpans.get(key) !== event.pid) return false;
  return isFailedClaimTaskPath(event.spanPath.slice(rootPrefix.length), failedEnd.claimGeneration)
    && timestampMs >= failedEnd.priorTimestampMs && timestampMs <= root.lastTimestampMs;
}

function checkRunOrder({ root, event, native, rootPrefix, timestampMs, issue }: RunEventCheck, lateFailedTaskEnd: boolean): void {
  const segments = root.reopens.get(root.queued.runId);
  const admitted = native && root.terminal && !lateFailedTaskEnd && event.t !== "run.requeued" && admitAfterTerminal(segments, root.reopenState, event, rootPrefix);
  if (native && (event.t === "run.requeued" || admitted)) root.terminal = false;
  if (root.terminal && !lateFailedTaskEnd) issue("appears after its terminal run span");
  else if (!admitted && !lateFailedTaskEnd && lacksReopenedClaim(segments, root.reopenState, event, rootPrefix)) issue("does not match a retained reopened claim");
  if (!lateFailedTaskEnd && timestampMs < root.lastTimestampMs) issue("precedes the prior run event timestamp");
}

function trackTaskSpans({ root, event, key, location }: RunEventCheck): void {
  if (key === undefined) return;
  if (event.t === "span.started") {
    if (root.taskSpans.has(key)) addStreamIssue(root, `task span at ${location()} opens twice`);
    root.taskSpans.set(key, event.pid);
  }
  if (event.t === "span.ended" && !root.taskSpans.delete(key)) {
    addStreamIssue(root, `task span at ${location()} ends before its matching start`);
  }
}

function settleRunEnd({ root, event, native, timestampMs, issue }: RunEventCheck): void {
  if (event.t !== "span.ended" || event.kind !== "run") return;
  root.terminal = true;
  const segments = root.reopens.get(root.queued.runId);
  if (!closeRunSegment(segments, root.reopenState, { endedAtMs: timestampMs, outcome: event.outcome, claimGeneration: event.claimGeneration, workerId: event.workerId, failureId: event.failureId })) issue("does not match its retained settlement");
  if (native && event.outcome === "failed" && event.failureId !== undefined && event.claimGeneration !== undefined) {
    root.priorFailedRunEnd = {
      pid: event.pid,
      claimGeneration: event.claimGeneration,
      priorTimestampMs: root.lastTimestampMs,
    };
  }
}

function checkRunPaths({ root, event, rootPrefix, issue }: RunEventCheck): void {
  const expectedRootPath = root.queued.spanPath;
  if (isRootLevelRunEvent(event)) {
    if (event.parentSpanPath !== undefined) issue("unexpectedly names a root parentSpanPath");
    if (event.spanPath !== expectedRootPath) issue("spanPath does not match the run root spanPath");
  } else if (!event.spanPath.startsWith(rootPrefix)) {
    issue("spanPath is not beneath the run root spanPath");
  }
  if (event.parentSpanPath !== undefined && event.parentSpanPath !== expectedRootPath && !event.parentSpanPath.startsWith(rootPrefix)) {
    issue("parentSpanPath is outside the run root spanPath");
  }
}

function checkRunIdentity(check: RunEventCheck, task: boolean): void {
  const { root, event, issue } = check;
  if (event.workflow !== root.queued.workflow) issue("workflow does not match root workflow");
  if (event.traceId !== root.queued.traceId) issue(`traceId ${event.traceId} does not match root ${root.queued.traceId}`);
  if (event.attempt !== root.finalAttempt) issue(`attempt ${String(event.attempt)} does not match current root attempt ${String(root.finalAttempt)}`);
  const taskScoped = task || event.t === "transaction.fenced" || event.t === "data.observed";
  if (taskScoped && event.parentSpanPath !== root.queued.traceId) issue("parentSpanPath must equal run root traceId");
  checkRunPaths(check);
}

function advanceRequeuedAttempt({ root, native, issue }: RunEventCheck, event: Extract<RunScopedEvent, { t: "run.requeued" }>,
  lastAttemptByItem: Map<string, number>): void {
  if (native && event.nextAttempt === event.attempt) return;
  if (event.nextAttempt <= event.attempt) {
    issue(`next attempt ${String(event.nextAttempt)} did not strictly increase after ${String(event.attempt)}`);
    return;
  }
  const itemKey = `${root.queued.workflow}\u0000${root.queued.itemId}`;
  const previousItemAttempt = lastAttemptByItem.get(itemKey);
  if (previousItemAttempt !== undefined && event.nextAttempt <= previousItemAttempt) {
    addStreamIssue(
      root,
      `run.requeued item attempt ${String(event.nextAttempt)} did not strictly increase after ${String(previousItemAttempt)}`,
    );
  } else {
    lastAttemptByItem.set(itemKey, event.nextAttempt);
  }
  root.finalAttempt = event.nextAttempt;
}

function validateRunEventAgainstRoot(root: MutableSpanAuthorityRoot, event: Exclude<SpanEventWire, RunQueuedWire>, source: RunEventSource): void {
  if (!("runId" in event)) return;
  if (event.t === "transaction.fenced") root.possibleExternalWrite = true;
  let label: string | undefined;
  const location = () => label ??= `${spanFileLabel(source.fileName)}:${String(source.lineNumber)}`;
  const task = (event.t === "span.started" || event.t === "span.ended") && event.kind === "task";
  const check: RunEventCheck = {
    root, event, native: source.native, location,
    key: task ? `${String(event.attempt)}\0${event.spanPath}` : undefined,
    rootPrefix: `${root.queued.spanPath}/`,
    timestampMs: Date.parse(event.ts),
    issue: (detail) => addStreamIssue(root, `${event.t} at ${location()} ${detail}`),
  };
  const failedEnd = root.priorFailedRunEnd;
  root.priorFailedRunEnd = undefined;
  const lateFailedTaskEnd = isLateFailedTaskEnd(check, failedEnd);
  checkRunOrder(check, lateFailedTaskEnd);
  trackTaskSpans(check);
  settleRunEnd(check);
  if (!lateFailedTaskEnd) root.lastTimestampMs = check.timestampMs;
  checkRunIdentity(check, task);
  if (event.t === "run.requeued") advanceRequeuedAttempt(check, event, source.lastAttemptByItem);
}

function immutableSpanRoot(root: MutableSpanAuthorityRoot): SpanAuthorityRunRoot {
  const queued = root.queued;
  return SpanAuthorityRunRootSchema.parse({
    ...(root.possibleExternalWrite ? { possibleExternalWrite: true } : {}),
    runId: queued.runId,
    workflow: queued.workflow,
    itemId: queued.itemId,
    traceId: queued.traceId,
    spanPath: queued.spanPath,
    parentRunId: queued.parentRunId,
    shape: queued.shape,
    priority: queued.priority,
    dryRun: queued.dryRun,
    retryOf: queued.retryOf,
    descriptorVersion: queued.descriptorVersion,
    contractFingerprint: queued.contractFingerprint,
    resolvedInstance: queued.resolvedInstance,
    configFingerprint: queued.configFingerprint,
    configSnapshotId: queued.configSnapshotId,
    queuedAt: queued.ts,
    reconstructed: queued.repair !== undefined,
    initialAttempt: queued.attempt,
    finalAttempt: root.finalAttempt,
    streamIssues: root.streamIssues,
  });
}

type TimelineRefreshes = Parameters<TimelineAuthorityVisit>[2];

type SpanFoldState = Readonly<{
  sidecar: boolean;
  eager: boolean;
  reopens: Map<string, TerminalSegments>;
  roots: MutableSpanAuthorityRoot[];
  firstRoot: Map<string, MutableSpanAuthorityRoot>;
  attempts: Map<string, number>;
  pending: Map<string, number>;
}>;

function validateFoldedEvent(state: SpanFoldState, root: MutableSpanAuthorityRoot, row: TimelineEventRecord, refreshes?: TimelineRefreshes): void {
  if (row.payload.kind !== "span" || row.payload.event.t === "run.queued") return;
  const event = row.payload.event;
  loadTerminalSegments(state.reopens, root.queued.runId, refreshes, row.source.kind === "native" && event.t !== "run.requeued"
    && (root.terminal || state.eager && event.t === "span.ended" && event.kind === "run"));
  validateRunEventAgainstRoot(root, event, {
    fileName: `timeline:${row.workflow}:${row.retentionDate}`,
    lineNumber: row.cursor,
    lastAttemptByItem: state.attempts,
    native: row.source.kind === "native",
  });
}

function openQueuedRoot(state: SpanFoldState, event: RunQueuedWire): MutableSpanAuthorityRoot {
  const root: MutableSpanAuthorityRoot = {
    queued: event,
    finalAttempt: event.attempt,
    possibleExternalWrite: false,
    streamIssues: [],
    lastTimestampMs: Date.parse(event.ts),
    terminal: false,
    reopens: state.reopens, reopenState: { closed: undefined, ends: 0, refreshed: false },
    priorFailedRunEnd: undefined,
    taskSpans: new Map(),
  };
  state.roots.push(root);
  if (event.spanPath !== event.traceId) addStreamIssue(root, "run.queued root spanPath does not equal traceId");
  if (event.parentSpanPath !== undefined) addStreamIssue(root, "run.queued root unexpectedly names parentSpanPath");
  const duplicate = state.firstRoot.get(event.runId);
  if (duplicate === undefined) state.firstRoot.set(event.runId, root);
  else {
    const issue = `duplicate run.queued root for run ${event.runId}`;
    addStreamIssue(duplicate, issue);
    addStreamIssue(root, issue);
  }
  const key = `${event.workflow}\0${event.itemId}`;
  const previous = state.attempts.get(key);
  if (previous !== undefined && event.attempt <= previous) {
    addStreamIssue(root, `run.queued item attempt ${String(event.attempt)} did not strictly increase after ${String(previous)}`);
  }
  state.attempts.set(key, event.attempt);
  return root;
}

function visitFoldRow(state: SpanFoldState, row: TimelineEventRecord, earlier: EarlierRunEvents, refreshes?: TimelineRefreshes): void {
  if (row.payload.kind !== "span" || !("runId" in row.payload.event)) return;
  const event = row.payload.event;
  if (event.t !== "run.queued") {
    const root = state.firstRoot.get(event.runId);
    if (root !== undefined) validateFoldedEvent(state, root, row, refreshes);
    else state.pending.set(event.runId, row.cursor);
    return;
  }
  const root = openQueuedRoot(state, event);
  const lastPrior = state.pending.get(event.runId);
  state.pending.delete(event.runId);
  if (lastPrior === undefined) return;
  if (event.repair === undefined) {
    addStreamIssue(root, "run.queued appears after prior run event(s) without authority-reconstruction repair");
    return;
  }
  const repair = event.repair;
  if (!state.sidecar && repair.kind === "timeline-authority-reconstruction" && lastPrior > repair.priorCursor) {
    addStreamIssue(root, "timeline repair does not cover the preceding event cursor");
  }
  earlier(event.runId, row.cursor, (entry) => validateFoldedEvent(state, root, entry, refreshes));
}

export function spanAuthorityFold(sidecar = false, known?: TerminalReopens, eager = false) {
  const state: SpanFoldState = {
    sidecar, eager,
    reopens: new Map<string, TerminalSegments>(known),
    roots: [], firstRoot: new Map(), attempts: new Map(), pending: new Map(),
  };
  const visit = (row: TimelineEventRecord, earlier: EarlierRunEvents, refreshes?: TimelineRefreshes): void => {
    visitFoldRow(state, row, earlier, refreshes);
  };
  return { visit, roots: () => state.roots.map(immutableSpanRoot), reopens: (): TerminalReopens => state.reopens };
}
