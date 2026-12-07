import { createHash } from "node:crypto";
import type { TimelineEventRecord } from "../../../models/events/timeline.js";
import type { RunQueuedWire, SpanEventWire } from "../../../models/events/types.js";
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

function validateRunEventAgainstRoot(
  root: MutableSpanAuthorityRoot,
  event: Exclude<SpanEventWire, RunQueuedWire>,
  fileName: string,
  lineNumber: number,
  lastAttemptByItem: Map<string, number>,
  native = false,
): void {
  if (!("runId" in event)) return;
  if (event.t === "transaction.fenced") root.possibleExternalWrite = true;
  let label: string | undefined;
  const location = () => label ??= `${spanFileLabel(fileName)}:${String(lineNumber)}`;
  const issue = (detail: string) => addStreamIssue(root, `${event.t} at ${location()} ${detail}`);
  const task = (event.t === "span.started" || event.t === "span.ended") && event.kind === "task";
  const key = task ? `${String(event.attempt)}\0${event.spanPath}` : undefined;
  const expectedRootPath = root.queued.spanPath, rootPrefix = `${expectedRootPath}/`;
  const timestampMs = Date.parse(event.ts);
  const failedEnd = root.priorFailedRunEnd;
  root.priorFailedRunEnd = undefined;
  const taskPath = failedEnd !== undefined && key !== undefined && event.spanPath.startsWith(rootPrefix)
    ? /^([^/#]+)#([1-9]\d*)\.([1-9]\d*)$/u.exec(event.spanPath.slice(rootPrefix.length)) : null;
  const lateFailedTaskEnd = native
    && failedEnd !== undefined
    && key !== undefined
    && event.t === "span.ended" && event.outcome === "failed"
    && failedEnd.pid === event.pid && root.taskSpans.get(key) === event.pid
    && taskPath?.[2] === String(failedEnd.claimGeneration) && NodeIdSchema.safeParse(taskPath[1]).success
    && PositiveIntSchema.safeParse(Number(taskPath[3])).success
    && timestampMs >= failedEnd.priorTimestampMs && timestampMs <= root.lastTimestampMs;
  const segments = root.reopens.get(root.queued.runId);
  const admitted = native && root.terminal && !lateFailedTaskEnd && event.t !== "run.requeued" && admitAfterTerminal(segments, root.reopenState, event, rootPrefix);
  if (native && (event.t === "run.requeued" || admitted)) root.terminal = false;
  if (root.terminal && !lateFailedTaskEnd) issue("appears after its terminal run span");
  else if (!admitted && !lateFailedTaskEnd && lacksReopenedClaim(segments, root.reopenState, event, rootPrefix)) issue("does not match a retained reopened claim");
  if (!lateFailedTaskEnd && timestampMs < root.lastTimestampMs) issue("precedes the prior run event timestamp");
  if (key !== undefined && event.t === "span.started") {
    if (root.taskSpans.has(key)) addStreamIssue(root, `task span at ${location()} opens twice`);
    root.taskSpans.set(key, event.pid);
  }
  if (key !== undefined && event.t === "span.ended" && !root.taskSpans.delete(key)) {
    addStreamIssue(root, `task span at ${location()} ends before its matching start`);
  }
  if (event.t === "span.ended" && event.kind === "run") {
    root.terminal = true;
    if (!closeRunSegment(segments, root.reopenState, { endedAtMs: timestampMs, outcome: event.outcome, claimGeneration: event.claimGeneration, workerId: event.workerId, failureId: event.failureId })) issue("does not match its retained settlement");
    if (native && event.outcome === "failed" && event.failureId !== undefined && event.claimGeneration !== undefined) {
      root.priorFailedRunEnd = {
        pid: event.pid,
        claimGeneration: event.claimGeneration,
        priorTimestampMs: root.lastTimestampMs,
      };
    }
  }
  if (!lateFailedTaskEnd) root.lastTimestampMs = timestampMs;
  if (event.workflow !== root.queued.workflow) issue("workflow does not match root workflow");
  if (event.traceId !== root.queued.traceId) issue(`traceId ${event.traceId} does not match root ${root.queued.traceId}`);
  if (event.attempt !== root.finalAttempt) issue(`attempt ${String(event.attempt)} does not match current root attempt ${String(root.finalAttempt)}`);
  const taskScoped = task || event.t === "transaction.fenced" || event.t === "data.observed";
  if (taskScoped && event.parentSpanPath !== root.queued.traceId) issue("parentSpanPath must equal run root traceId");
  if (isRootLevelRunEvent(event)) {
    if (event.parentSpanPath !== undefined) issue("unexpectedly names a root parentSpanPath");
    if (event.spanPath !== expectedRootPath) issue("spanPath does not match the run root spanPath");
  } else if (!event.spanPath.startsWith(rootPrefix)) {
    issue("spanPath is not beneath the run root spanPath");
  }
  if (event.parentSpanPath !== undefined && event.parentSpanPath !== expectedRootPath && !event.parentSpanPath.startsWith(rootPrefix)) {
    issue("parentSpanPath is outside the run root spanPath");
  }
  if (event.t === "run.requeued") {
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

export function spanAuthorityFold(sidecar = false, known?: TerminalReopens, eager = false) {
  const reopens = new Map<string, TerminalSegments>(known);
  const roots: MutableSpanAuthorityRoot[] = [];
  const firstRoot = new Map<string, MutableSpanAuthorityRoot>();
  const attempts = new Map<string, number>();
  const pending = new Map<string, number>();
  const validate = (root: MutableSpanAuthorityRoot, row: TimelineEventRecord, refreshes?: Parameters<TimelineAuthorityVisit>[2]): void => {
    if (row.payload.kind !== "span" || row.payload.event.t === "run.queued") return;
    const event = row.payload.event;
    loadTerminalSegments(reopens, root.queued.runId, refreshes, row.source.kind === "native" && event.t !== "run.requeued"
      && (root.terminal || eager && event.t === "span.ended" && event.kind === "run"));
    validateRunEventAgainstRoot(root, row.payload.event, `timeline:${row.workflow}:${row.retentionDate}`,
      row.cursor, attempts, row.source.kind === "native");
  };
  const visit = (row: TimelineEventRecord, earlier: EarlierRunEvents, refreshes?: Parameters<TimelineAuthorityVisit>[2]): void => {
    if (row.payload.kind !== "span" || !("runId" in row.payload.event)) return;
    const event = row.payload.event;
    if (event.t !== "run.queued") {
      const root = firstRoot.get(event.runId);
      if (root !== undefined) validate(root, row, refreshes);
      else pending.set(event.runId, row.cursor);
      return;
    }
    const root: MutableSpanAuthorityRoot = {
      queued: event,
      finalAttempt: event.attempt,
      possibleExternalWrite: false,
      streamIssues: [],
      lastTimestampMs: Date.parse(event.ts),
      terminal: false,
      reopens, reopenState: { closed: undefined, ends: 0, refreshed: false },
      priorFailedRunEnd: undefined,
      taskSpans: new Map(),
    };
    roots.push(root);
    if (event.spanPath !== event.traceId) addStreamIssue(root, "run.queued root spanPath does not equal traceId");
    if (event.parentSpanPath !== undefined) addStreamIssue(root, "run.queued root unexpectedly names parentSpanPath");
    const duplicate = firstRoot.get(event.runId);
    if (duplicate === undefined) firstRoot.set(event.runId, root);
    else {
      const issue = `duplicate run.queued root for run ${event.runId}`;
      addStreamIssue(duplicate, issue);
      addStreamIssue(root, issue);
    }
    const key = `${event.workflow}\0${event.itemId}`;
    const previous = attempts.get(key);
    if (previous !== undefined && event.attempt <= previous) {
      addStreamIssue(root, `run.queued item attempt ${String(event.attempt)} did not strictly increase after ${String(previous)}`);
    }
    attempts.set(key, event.attempt);
    const lastPrior = pending.get(event.runId);
    pending.delete(event.runId);
    if (lastPrior !== undefined) {
      if (event.repair !== undefined) {
        const repair = event.repair;
        if (!sidecar && repair.kind === "timeline-authority-reconstruction" && lastPrior > repair.priorCursor) {
          addStreamIssue(root, "timeline repair does not cover the preceding event cursor");
        }
        earlier(event.runId, row.cursor, (entry) => validate(root, entry, refreshes));
      } else addStreamIssue(root, "run.queued appears after prior run event(s) without authority-reconstruction repair");
    }
  };
  return { visit, roots: () => roots.map(immutableSpanRoot), reopens: (): TerminalReopens => reopens };
}
