import assert from "node:assert/strict";
import { expect } from "vitest";
import { NotePageSchema, RunDetailWireSchema } from "../../../../../src/models/dashboard/run-detail.js";
import type { RunPanel } from "../../../../../src/models/dashboard/subscription.js";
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
  const logs = NotePageSchema.parse({ runId, rows: [], notes: [], nextCursor: { state: "absent", reason: "end-of-page" } });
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
