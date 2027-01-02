import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { projectRunLogs } from "../../../src/dashboard/state/run-wiring-adapter.js";
import { withoutRepeatedFacts } from "../../../src/dashboard/surfaces/run-detail/logs/log-feed-model.js";
import { mockQueueSurface } from "../../support/fixtures/dashboard/workflow-mocks/workflow-queue-model.js";
import { initialMockDraft } from "../../support/fixtures/dashboard/workflow-mocks/workflow-mock-model.js";
import { NativeRunEventWireSchema, NotePageSchema, RunDetailWireSchema } from "../../../src/models/dashboard/run-detail.js";
import { QueueSurfaceWireSchema } from "../../../src/models/dashboard/projection.js";
import { RunIdSchema } from "../../../src/rules/identity/ids.js";

const RUN = "00000000-0000-4000-8000-000000000041";
const row = QueueSurfaceWireSchema.parse({
  ...mockQueueSurface({ id: RUN, workflowId: "onboarding", title: "Served subject", subject: "Served subject", draft: initialMockDraft("onboarding"), approved: true, seeded: true }, "2026-08-03T10:57:54.000Z"),
  runId: RunIdSchema.parse(RUN), status: "queued", endedAt: { state: "absent", reason: "still running" } });
const TRACE = row.traceId;
const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const native = (order: number, nodeId: string) => NativeRunEventWireSchema.parse({ eventId: id(order), order, runId: RUN, attempt: 1, traceId: TRACE, nodeId, spanPath: `${TRACE}/${nodeId}#1` });
const logs = NotePageSchema.parse({ runId: RUN, rows: [], notes: [], nextCursor: { state: "absent", reason: "end-of-page" } });
const event = ({ order, nodeId, label, state, at }: { order: number; nodeId: string; label: string; state: "done" | "active" | "blocked"; at: string }) =>
  ({ native: native(order, nodeId), categoryKey: "crm", noteId: id(100 + order), sequence: order, at, label, state, notRun: { state: "absent", reason: "ran" } });
const detail = (status: "interrupted" | "running") => RunDetailWireSchema.parse({ runId: RUN, rowRevision: row.rowRevision, panelKind: "run",
  header: { runId: RUN, workflowId: row.workflowId, traceId: TRACE, title: row.title, status, attempt: row.attempt },
  timeline: { steps: [{ key: "crm", label: "Read hire data", state: "active", system: "crm", members: [
    { nodeId: "a", categoryKey: "crm", label: "Read record", state: "done" }, { nodeId: "b", categoryKey: "crm", label: "Read dates", state: "active" }] }],
    events: [event({ order: 1, nodeId: "a", label: "Read record", state: "done", at: "2026-08-03T10:58:00.000Z" }), event({ order: 2, nodeId: "b", label: "Read dates", state: "active", at: "2026-08-03T10:58:20.000Z" })] },
  gate: { state: "absent", reason: "no gate" }, outcome: { state: "absent", reason: "not complete" },
  context: { dataFacts: 0, evidenceFacts: 0, attempts: 1 }, captures: { state: "absent", reason: "not-captured" }, availableSections: ["logs"] });
function notesOf(run: ReturnType<typeof detail>) {
  const { steps } = projectRunLogs({ detail: run, logs, sections: [], unavailableEvidence: [] }, { artifactUrl: i => i });
  return withoutRepeatedFacts(steps).flatMap(step => step.entries.filter(entry => entry.kind === "note"));
}
const messages = (status: "interrupted" | "running") => notesOf(detail(status)).map(entry => entry.message);

describe("interrupted run log", () => {
  it("names the step the run stopped in", () => {
    assert.deepEqual(messages("interrupted"), ["Read record · Done", "Read dates · Interrupted here. The run stopped before this step finished."]);
  });
  it.each([
    ["interrupted", "Interrupted here. The run stopped before this step finished.", undefined],
    ["running", "Running", "active"],
    ["failed", "Partly recorded", undefined],
  ] as const)("keeps earlier starts and waits historical when the selected attempt is %s", (status, current, currentState) => {
    const run = detail("running"), at = "2026-08-03T10:58:23.000Z";
    const prior = [
      event({ order: 3, nodeId: "a", label: "Confirm identity", state: "blocked", at: "2026-08-02T10:58:21.000Z" }),
      event({ order: 4, nodeId: "b", label: "Read dates", state: "active", at: "2026-08-02T10:58:22.000Z" }),
      { ...event({ order: 5, nodeId: "b", label: "Read dates", state: "active", at }),
        native: { ...native(5, "b"), spanPath: `${TRACE}/b#2` } },
    ];
    const events = [...prior, { ...event({ order: 6, nodeId: "b", label: "Read dates", state: "active", at }),
      native: { ...native(6, "b"), attempt: 2 } }];
    const requeued = RunDetailWireSchema.parse({ ...run, header: { ...run.header, status, attempt: 2 },
      timeline: { ...run.timeline, events }, context: { ...run.context, attempts: 2 },
      outcome: status === "failed" ? { state: "terminal", result: "failed", completedAt: at } : run.outcome });
    assert.deepEqual(notesOf(requeued).map(note => [note.id, note.message, note.state]), [
      [id(103), "Confirm identity · Wait recorded in an earlier attempt", undefined],
      [id(104), "Read dates · Start recorded in an earlier attempt", undefined],
      [id(105), "Read dates · Start recorded in an earlier attempt", undefined],
      [id(106), `Read dates · ${current}`, currentState],
    ]);
  });
  it("leaves a running run's current step as running", () => {
    assert.deepEqual(messages("running"), ["Read record · Done", "Read dates · Running"]);
  });
});
