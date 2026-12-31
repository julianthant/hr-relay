import { z } from "zod";
import { SpanEventWireSchema, type RunQueuedWire, type SpanEventWire } from "../../../models/events/span-wire.js";
import type { TimelineLine } from "../../storage/events/timeline-reader.js";
import { nodeIdOfTaskSpanPath } from "../lifecycle/support.js";
import {
  SpanOutcomeWireSchema, RunOutcomeSchema, TerminalNotRunReasonSchema,
} from "../../../models/run/lifecycle-vocabulary.js";

const TaskSpanFoldSchema = z.strictObject({
  nativeEventId: z.uuid().optional(),
  attempt: z.number().int().positive(),
  spanPath: z.string().min(1),
  name: z.string().min(1),
  startedAt: z.iso.datetime({ offset: true }).optional(),
  endedAt: z.iso.datetime({ offset: true }).optional(),
  outcome: SpanOutcomeWireSchema.optional(),

  notRunReason: TerminalNotRunReasonSchema.optional(),
});

const RunFoldRecordSchema = z.strictObject({
  queued: z.custom<RunQueuedWire>((value) => SpanEventWireSchema.parse(value) !== undefined),
  attempt: z.number().int().positive(),
  claimedBy: z.string().min(1).optional(),
  requeues: z.number().int().nonnegative(),
  taskSpans: z.array(TaskSpanFoldSchema),
  openGates: z.array(z.strictObject({ gate: z.string().min(1), openedAt: z.iso.datetime({ offset: true }) })),
  resolvedGates: z.array(z.strictObject({
    gate: z.string().min(1),
    resolutionKey: z.string().min(1),
    resultHash: z.string().min(1),
    resolvedAt: z.iso.datetime({ offset: true }),
  })),
  ended: z.strictObject({
    outcome: RunOutcomeSchema,
    endedAt: z.iso.datetime({ offset: true }),
    failureId: z.string().min(1).optional(),
  }).optional(),
  memberRunIds: z.array(z.string().min(1)),
  lastEventAt: z.iso.datetime({ offset: true }),
  eventCount: z.number().int().positive(),
});
export type RunFoldRecord = z.infer<typeof RunFoldRecordSchema>;

type ProjectedRunLogEvent = Extract<SpanEventWire, { t: "data.observed" | "transaction.fenced" }>;

export interface ProjectedRunLogEntry {
  readonly line: TimelineLine;
  readonly event: ProjectedRunLogEvent;
  readonly revision: number;
}

export interface ProjectedRunLogSnapshot {
  readonly projectionGeneration: number;
  readonly snapshotRevision: number;
  readonly entries: readonly ProjectedRunLogEntry[];
}

export class RunTimelineFold {
  readonly #rows = new Map<string, RunFoldRecord>();
  readonly #pendingMembers = new Map<string, string[]>();
  readonly #runLogs = new Map<string, ProjectedRunLogEntry[]>();

  read(runId: string): RunFoldRecord | undefined {
    return this.#rows.get(runId);
  }

  logSnapshot(runId: string, projectionGeneration: number): ProjectedRunLogSnapshot {
    const entries = this.#runLogs.get(runId) ?? [];
    return Object.freeze({
      projectionGeneration,
      snapshotRevision: entries.at(-1)?.revision ?? 0,
      entries: Object.freeze([...entries]),
    });
  }

  apply(event: SpanEventWire, line?: TimelineLine): void {
    this.#fold(event, line);
    if (line !== undefined && (event.t === "data.observed" || event.t === "transaction.fenced")) {
      const entries = this.#runLogs.get(event.runId) ?? [];
      if (entries.length === 0) this.#runLogs.set(event.runId, entries);
      entries.push(Object.freeze({ event, line, revision: entries.length + 1 }));
    }
  }

  #row(runId: string, eventType: string): RunFoldRecord {
    const row = this.#rows.get(runId);
    if (row === undefined) {
      throw new Error(`${eventType} names run ${runId}, which has no run.queued span in the fold`);
    }
    return row;
  }

  #fold(event: SpanEventWire, line: TimelineLine | undefined): void {
    if (event.t === "run.queued") return this.#queued(event);
    if (event.t === "run.claimed") {
      const row = this.#row(event.runId, event.t);
      row.claimedBy = event.workerId;
      row.attempt = event.attempt;
      row.lastEventAt = event.ts;
      row.eventCount += 1;
      return;
    }

    if (event.t === "run.requeued") {
      const row = this.#row(event.runId, event.t);
      delete row.claimedBy;
      row.attempt = event.nextAttempt;
      row.requeues += 1;
      row.lastEventAt = event.ts;
      row.eventCount += 1;
      return;
    }

    if (event.t === "gate.opened" || event.t === "gate.resolved") return this.#gate(event);
    if (event.t === "span.started") {
      if (event.kind === "task") {
        const row = this.#row(event.runId, event.t);
        row.taskSpans.push({
          ...(line === undefined ? {} : { nativeEventId: line.file.path.replace(/^timeline:/u, "") }),
          attempt: event.attempt,
          spanPath: event.spanPath,
          name: event.name,
          startedAt: event.ts,
        });
        row.lastEventAt = event.ts;
        row.eventCount += 1;
        return;
      }
      return;
    }
    if (event.t === "span.ended") this.#ended(event, line);
  }

  #queued(event: Extract<SpanEventWire, { t: "run.queued" }>) {
    if (this.#rows.has(event.runId)) {
      throw new Error(`run.queued replayed for ${event.runId}; identity attributes are write-once`);
    }
    this.#rows.set(event.runId, RunFoldRecordSchema.parse({
      queued: event,
      attempt: event.attempt,
      requeues: 0,
      taskSpans: [],
      openGates: [],
      resolvedGates: [],
      memberRunIds: this.#pendingMembers.get(event.runId) ?? [],
      lastEventAt: event.ts,
      eventCount: 1,
    }));
    this.#pendingMembers.delete(event.runId);
    if (event.parentRunId !== undefined) {
      const parent = this.#rows.get(event.parentRunId);
      const members = parent?.memberRunIds ?? this.#pendingMembers.get(event.parentRunId) ?? [];
      members.push(event.runId);
      if (parent === undefined) this.#pendingMembers.set(event.parentRunId, members);
    }
  }

  #gate(event: Extract<SpanEventWire, { t: "gate.opened" | "gate.resolved" }>) {
    if (event.t === "gate.opened") {
      const row = this.#row(event.runId, event.t);
      row.openGates.push({ gate: event.gate, openedAt: event.ts });
      row.lastEventAt = event.ts;
      row.eventCount += 1;
      return;
    }

    if (event.t === "gate.resolved") {
      const row = this.#row(event.runId, event.t);
      row.openGates = row.openGates.filter(({ gate }) => gate !== event.gate);
      row.resolvedGates.push({
        gate: event.gate,
        resolutionKey: event.resolutionKey,
        resultHash: event.resultHash,
        resolvedAt: event.ts,
      });
      row.lastEventAt = event.ts;
      row.eventCount += 1;
      return;
    }
  }

  #ended(event: Extract<SpanEventWire, { t: "span.ended" }>, line?: TimelineLine) {
    if (event.kind === "task") {
      const row = this.#row(event.runId, event.t);
      let span: z.infer<typeof TaskSpanFoldSchema> | undefined;
      for (let index = row.taskSpans.length - 1; index >= 0; index -= 1) {
        const candidate = row.taskSpans[index];
        if (candidate === undefined) continue;
        if (candidate.attempt !== event.attempt || candidate.spanPath !== event.spanPath) continue;
        if (candidate.endedAt !== undefined) continue;
        span = candidate;
        break;
      }
      if (span === undefined) {

        span = {
          ...(line === undefined ? {} : { nativeEventId: line.file.path.replace(/^timeline:/u, "") }),
          attempt: event.attempt,
          spanPath: event.spanPath,
          name: nodeIdOfTaskSpanPath(event.spanPath) ?? event.spanPath,
        };
        row.taskSpans.push(span);
      }
      span.endedAt = event.ts;
      span.outcome = event.outcome;
      if (event.notRunReason !== undefined) span.notRunReason = event.notRunReason;
      row.lastEventAt = event.ts;
      row.eventCount += 1;
      return;
    }
    if (event.kind === "run") this.#endRun(event);
  }

  #endRun(event: Extract<SpanEventWire, { t: "span.ended" }>) {
    if (event.kind === "run") {
      const row = this.#row(event.runId, event.t);
      if (event.outcome === "skipped") {
        throw new Error(`run span ${event.runId} ended as skipped; skipped is a task-span outcome`);
      }
      row.ended = {
        outcome: event.outcome,
        endedAt: event.ts,
        ...(event.failureId === undefined ? {} : { failureId: event.failureId }),
      };
      row.lastEventAt = event.ts;
      row.eventCount += 1;
    }
  }
}
