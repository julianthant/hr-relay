import assert from "node:assert/strict";
import { createReadModel } from "../../../../../src/backend/storage/sqlite/read-model/read-model.js";
import type { ModelFrame } from "../../../../../src/backend/storage/sqlite/read-model/model-protocol.js";
import { expect } from "vitest";
import { RunDetailWireSchema } from "../../../../../src/models/dashboard/run-detail.js";
import type { DashboardStreamEnvelope, RunPanel, StreamRow } from "../../../../../src/models/dashboard/subscription.js";
import type { DashboardStreamConnection } from "../../../../../src/backend/transports/http/subscriptions/dashboard-stream.js";
import type { RunId } from "../../../../../src/rules/identity/ids.js";
import { traceOf } from "../../../../support/helpers/backend/dashboard-harness.js";

export function expectReadDiagnostic(diagnostics: unknown[], code: string, outcomeCode = "DASHBOARD_READ_FAILED"): void {
  const [outcome] = diagnostics;
  assert.ok(outcome && typeof outcome === "object" && "correlationId" in outcome && typeof outcome.correlationId === "string");
  assert.match(outcome.correlationId, /^[0-9a-f-]{36}$/u);
  const common = { category: "sse", phase: "failed", area: "run-panel", correlationId: outcome.correlationId };
  expect(diagnostics).toEqual([expect.objectContaining({ ...common, code: outcomeCode, reason: "row-read-refused" }),
    expect.objectContaining({ ...common, code, reason: "row-read-cause" })]);
  assert.doesNotMatch(JSON.stringify(diagnostics), /PRIVATE_/u);
}

type AvailablePanel = Extract<RunPanel, { state: "available" }>;

export function panelOf(runId: string, rowRevision: number): AvailablePanel {
  const detail = RunDetailWireSchema.parse({
    runId, rowRevision, panelKind: "run",
    header: { runId, traceId: traceOf(1), workflowId: "person-lookup", title: "10000001", status: "running", attempt: 1 },
    timeline: { steps: [], events: [] }, gate: { state: "absent", reason: "no gate" },
    outcome: { state: "absent", reason: "the run has not ended" },
    context: { dataFacts: 0, evidenceFacts: 0, attempts: 1 }, availableSections: ["logs"],
  });
  const logs: AvailablePanel["logs"] = { runId: detail.runId, rows: [], nextCursor: { state: "absent", reason: "end-of-page" } };
  return { state: "available", detail, logs, logsPosition: 0, sections: [] };
}
interface HeldRead {
  readonly runId: RunId;
  readonly signal: AbortSignal;
  resolve(rowRevision: number): void;
  reject(error: unknown): void;
}
export function heldReader() {
  const reads: HeldRead[] = [];
  return {
    reads,
    read(runId: RunId, signal: AbortSignal): Promise<AvailablePanel> {
      return new Promise((resolve, reject) => {
        reads.push({ runId, signal, resolve: (revision) => resolve(panelOf(runId, revision)), reject });
      });
    },
  };
}
export function manualTimers() {
  const timers: { delayMs: number; task: () => void; cancelled: boolean }[] = [];
  return {
    timers,
    schedule: (delayMs: number, task: () => void): (() => void) => {
      const timer = { delayMs, task, cancelled: false };
      timers.push(timer);
      return () => { timer.cancelled = true; };
    },
    fire(): number {
      const due = timers.splice(0).filter(timer => !timer.cancelled);
      for (const timer of due) timer.task();
      return due.length;
    },
    fireOldest(): void {
      const index = timers.findIndex(timer => !timer.cancelled);
      const [timer] = index === -1 ? [] : timers.splice(index, 1);
      if (timer === undefined) assert.fail("no live timer to fire");
      timer.task();
    },
    live(): number {
      return timers.filter(timer => !timer.cancelled).length;
    },
  };
}

export function changeOf(envelope: DashboardStreamEnvelope | undefined): Extract<DashboardStreamEnvelope, { type: "change" }> {
  if (envelope?.type !== "change") assert.fail(`expected a change, got ${String(envelope?.type)}`);
  return envelope;
}

export function snapshotOf(envelope: DashboardStreamEnvelope | undefined): Extract<DashboardStreamEnvelope, { type: "snapshot" }> {
  if (envelope?.type !== "snapshot") assert.fail(`expected a snapshot, got ${String(envelope?.type)}`);
  return envelope;
}

export function panelRevisions(rows: readonly StreamRow[]): (number | string)[] {
  return rows.flatMap(row => row.model !== "run-panel" ? [] : [row.value.state === "available" ? row.value.detail.rowRevision : row.value.error.code]);
}

export async function settledWithin(promise: Promise<DashboardStreamEnvelope | undefined>): Promise<DashboardStreamEnvelope | "waiting" | undefined> {
  return Promise.race([promise, new Promise<"waiting">(resolve => setTimeout(() => resolve("waiting"), 20))]);
}

export async function take(connection: DashboardStreamConnection, count: number): Promise<DashboardStreamEnvelope[]> {
  const out: DashboardStreamEnvelope[] = [];
  while (out.length < count) {
    const envelope = await connection.next();
    if (envelope === undefined) assert.fail(`the connection closed after ${String(out.length)} of ${String(count)} envelopes`);
    out.push(envelope);
  }
  return out;
}

export function syntheticModel(seq: number, send: Parameters<typeof createReadModel>[0] = () => {}) {
  let issued = 0;
  const { readModel, publish } = createReadModel(request => {
    if ("request" in request) issued = request.request;
    send(request);
  });
  const listeners = new Set<(frame: ModelFrame) => void>();
  const emit = (frame: ModelFrame) => {
    const reply = frame.state === "live" && frame.acknowledged === 0 ? { ...frame, acknowledged: issued } : frame;
    publish(reply);
    for (const listener of listeners) listener(reply);
  };
  const live: Extract<ModelFrame, { state: "live" }> = { state: "live", seq, acknowledged: 0, views: [], removed: [] };
  const stream = {
    model: readModel,
    onModelFrame(listener: (frame: ModelFrame) => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
  return { emit, live, stream, listeners };
}
