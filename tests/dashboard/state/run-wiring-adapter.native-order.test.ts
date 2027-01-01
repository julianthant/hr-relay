import assert from "node:assert/strict";
import { describe, it } from "vitest";
import type { RunLogSnapshot } from "../../../src/dashboard/state/run-log-adapter.js";
import { projectRunLogs } from "../../../src/dashboard/state/run-wiring-adapter.js";
import { NativeRunEventWireSchema, NotePageSchema, RunDetailWireSchema, RunDetailSectionResponseSchema } from "../../../src/models/dashboard/run-detail.js";
import { FIXTURE_IDENTITY_GATE, FIXTURE_PARKED_WRITE } from "../../support/fixtures/dashboard/run-detail/gates-park.js";

const RUN = "00000000-0000-4000-8000-000000000001";
const TRACE = "pl-100000-0001";
const AT = "2026-08-03T12:00:00.000Z";
const LATER = "2026-08-03T12:01:00.000Z";
const GATE = "reference-field-review-document";
const id = (value: number) => `10000000-0000-4000-8000-${String(value).padStart(12, "0")}`;
const native = (order: number, nodeId = "first", spanPath = `${TRACE}/${nodeId}#1`) => NativeRunEventWireSchema.parse({
  eventId: id(order), order, runId: RUN, attempt: 1, traceId: TRACE, nodeId, spanPath,
});
function snapshot(): RunLogSnapshot {
  const note = { native: native(5, "local"), noteId: id(105), runId: RUN, sequence: 1,
    at: AT, level: "info", message: "Same label" };
  return {
    detail: RunDetailWireSchema.parse({ runId: RUN, rowRevision: 1, panelKind: "run",
      header: { runId: RUN, traceId: TRACE, workflowId: "person-lookup", title: "Fixture", status: "running", attempt: 1 },
      timeline: { steps: ["first", "crm", "local"].map(nodeId => ({ key: nodeId, label: "Same label", state: "done",
        members: [{ nodeId, categoryKey: nodeId, label: "Same label", state: "done" }] })),
      events: [{ native: native(1), categoryKey: "first", noteId: id(101), sequence: 0,
        at: "2026-08-03T23:00:00.000Z", label: "Same label", state: "skipped", notRun: { state: "present", reason: "condition-false" } }] },
      gate: { state: "absent", reason: "no gate" }, outcome: { state: "absent", reason: "running" },
      context: { dataFacts: 0, evidenceFacts: 0, attempts: 1 }, availableSections: ["logs"] }),
    logs: NotePageSchema.parse({ runId: RUN, rows: [
      { kind: "transaction-fenced", native: native(7), logId: id(107), sequence: 0,
        at: AT, attempt: 1, traceId: TRACE, spanPath: `${TRACE}/first#1`, producer: { nodeId: "first", step: "Same label", taskId: "ucpath/create-termination", system: "ucpath" } },
      { kind: "note", native: note.native, logId: note.noteId, sequence: 1, note },
      { kind: "transaction-fenced", native: native(3, "crm"), logId: id(103), sequence: 2,
        at: "2026-08-03T22:00:00.000Z", attempt: 1, traceId: TRACE, spanPath: `${TRACE}/crm#1`, producer: { nodeId: "crm", step: "Same label", taskId: "crm/read-onboarding-dates", system: "crm" } },
    ], notes: [note], nextCursor: { state: "absent", reason: "end-of-page" } }),
    sections: [], unavailableEvidence: [],
  };
}
const client = { artifactUrl: () => "unused" };
const servedReview = { type: "review-before-write", title: "Review identity now",
  options: [{ id: "continue", label: "Continue anyway", send: { via: "gate-arm", gateNodeId: GATE, expectedVersion: 1, arm: "continue" } }] };
const recordedAnswer = { optionId: "approve", label: "Approved", at: LATER, actor: { kind: "person" } };
const gateEvent = (order: number, attempt: number, at: string, state: "blocked" | "done") => ({
  native: { ...native(order, GATE, TRACE), attempt }, categoryKey: "identity", noteId: id(100 + order),
  sequence: order, at, state, label: `gate:${GATE}`, notRun: { state: "absent", reason: "operator gate" },
});

function gateSnapshot(state: "open" | "resolved", events: ReturnType<typeof gateEvent>[]): RunLogSnapshot {
  const base = snapshot();
  const gate = state === "open" ? { openedAt: LATER, decision: servedReview }
    : { resolvedAt: LATER, resolvedBy: "local-operator", resolution: "approved", answer: recordedAnswer };
  const stepState = state === "open" ? "blocked" : "done";
  return { ...base, detail: RunDetailWireSchema.parse({ ...base.detail,
    header: { ...base.detail.header, attempt: 2 },
    gate: { state, gateId: id(120), nodeId: GATE, label: "Identity approval", revision: 1, ...gate },
    timeline: { events: [...base.detail.timeline.events, ...events], steps: [...(base.detail.timeline.steps ?? []),
      { key: "identity", label: "Identity approval", state: stepState,
        members: [{ nodeId: GATE, categoryKey: "identity", label: "Identity approval", state: stepState }] }] } }) };
}


describe("native Logs chronology and exact joins", () => {
  it("orders interleaved UCPath, CRM and local history by native cursor despite clocks and repeated labels, focusing by key", () => {
    const projected = projectRunLogs(snapshot(), client);
    assert.deepEqual(projected.steps.map(step => step.id), [id(101), id(103), id(105), id(107)]);
    assert.deepEqual(projected.timeline.map(stage => [stage.id, stage.stepId]), [
      ["first", id(101)], ["crm", id(103)], ["local", id(105)],
    ]);
  });


  it("keeps historical gate notes and places the actionable review on its exact current opening", () => {
    const source = gateSnapshot("open", [gateEvent(2, 1, LATER, "blocked"), gateEvent(4, 2, AT, "blocked"), gateEvent(6, 2, LATER, "blocked")]);
    const result = projectRunLogs(source, client);
    const notes = result.steps.flatMap(step => step.entries);
    assert.ok(notes.some(entry => entry.kind === "note" && entry.id === id(102) && entry.message === "Reference field review document · Wait recorded in an earlier attempt"));
    assert.ok(notes.some(entry => entry.kind === "note" && entry.id === id(104) && entry.message === "Waiting"));
    const card = result.steps.find(step => step.id === id(120));
    assert.ok(card);
    assert.equal(result.steps.at(-2)?.id, card.id);
    assert.equal(result.timeline.find(stage => stage.id === "identity")?.stepId, id(102));
    assert.deepEqual(card.entries, [{ kind: "decision", id: id(120), time: card.time,
      decision: { state: "review", title: servedReview.title, served: servedReview } }]);
  });

  it("attaches a settled answer only to the uniquely matching resolution event", () => {
    const events = [gateEvent(2, 1, AT, "blocked"), gateEvent(4, 1, LATER, "done"), gateEvent(6, 2, AT, "done")];
    const result = projectRunLogs(gateSnapshot("resolved", events), client);
    const answered = result.steps.find(step => step.id === id(120));
    assert.ok(answered);
    const answer = answered.entries[0];
    assert.equal(answer.kind === "decision" && answer.decision.answered?.label, "Approved");
    assert.deepEqual(result.steps.map(step => step.id), [id(101), id(102), id(103), id(120), id(105), id(106), id(107)]);
    const ambiguous = projectRunLogs(gateSnapshot("resolved", [...events, gateEvent(8, 2, LATER, "done")]), client);
    assert.ok(!ambiguous.steps.some(step => step.id === id(120)));
    assert.deepEqual(ambiguous.steps.map(step => step.id), [id(101), id(102), id(103), id(104), id(105), id(106), id(107), id(108)]);
  });

  it("enriches the exact gate-open mirror once and refuses a contradictory decision identity", () => {
    const base = snapshot();
    const gate = { ...FIXTURE_IDENTITY_GATE, runId: RUN, expectedVersion: 1,
      actions: FIXTURE_IDENTITY_GATE.actions.map(action => ({ ...action, expectedVersion: 1 })), order: 6, parkedAt: AT };
    const section = RunDetailSectionResponseSchema.parse({ section: "identity-gate", payload: { state: "available", value: gate } });
    const detail = RunDetailWireSchema.parse({ ...base.detail,
      gate: { state: "open", gateId: id(106), nodeId: "identity-approval", label: gate.label, openedAt: AT, revision: 1 },
      timeline: { steps: [...(base.detail.timeline.steps ?? []), { key: "identity", label: gate.label, state: "blocked",
        members: [{ nodeId: "identity-approval", categoryKey: "identity", label: gate.label, state: "blocked" }] }],
      events: [...base.detail.timeline.events, { noteId: id(106), sequence: 6, at: AT, label: gate.label, state: "blocked",
        native: native(6, "identity-approval"), categoryKey: "identity", notRun: { state: "absent", reason: "operator gate" } }] },
    });
    const projected = projectRunLogs({ ...base, detail, sections: [section] }, client);
    assert.deepEqual(projected.steps.map(step => step.id), [id(101), id(103), id(105), gate.gateRef, id(107)]);
    assert.equal(projected.timeline.find(stage => stage.id === "identity")?.stepId, gate.gateRef);
    const later = RunDetailWireSchema.parse({ ...detail, header: { ...detail.header, attempt: 2 } });
    assert.throws(() => projectRunLogs({ ...base, detail: later, sections: [section] }, client), /GATE_IDENTITY_MISMATCH/);
    const otherTime = RunDetailWireSchema.parse({ ...detail, gate: { ...detail.gate, openedAt: LATER } });
    assert.throws(() => projectRunLogs({ ...base, detail: otherTime, sections: [section] }, client), /GATE_IDENTITY_MISMATCH/);
    const contradictory = RunDetailSectionResponseSchema.parse({ section: "identity-gate", payload: {
      state: "available", value: { ...gate, order: 7 } } });
    assert.throws(() => projectRunLogs({ ...base, detail, sections: [contradictory] }, client), /DECISION_IDENTITY_DUPLICATE/);
    const wrongNode = RunDetailWireSchema.parse({ ...detail, gate: { ...detail.gate, nodeId: "another-gate" } });
    assert.throws(() => projectRunLogs({ ...base, detail: wrongNode, sections: [section] }, client), /GATE_IDENTITY_MISMATCH/);
  });

  it("places a parked decision by its event and refuses missing native evidence", () => {
    const base = snapshot();
    const parked = RunDetailSectionResponseSchema.parse({ section: "parked-write", payload: { ...FIXTURE_PARKED_WRITE,
      runId: RUN, native: { ...native(6), spanPath: undefined } } });
    assert.deepEqual(projectRunLogs({ ...base, sections: [parked] }, client).steps.map(step => step.id),
      [id(101), id(103), id(105), FIXTURE_PARKED_WRITE.writeIntentId, id(107)]);
    const logs = NotePageSchema.parse({ ...base.logs, rows: [], notes: [] });
    const continuation = projectRunLogs({ ...base, logs, sections: [parked] }, client).steps;
    assert.deepEqual(continuation.map(step => [step.id, step.header]), [[id(101), undefined], [FIXTURE_PARKED_WRITE.writeIntentId, false]]);
    const missing = RunDetailSectionResponseSchema.parse({ section: "parked-write", payload: { ...FIXTURE_PARKED_WRITE, runId: RUN, native: undefined } });
    assert.throws(() => projectRunLogs({ ...base, sections: [missing] }, client), /NATIVE_IDENTITY/);
  });

  it("refuses missing, duplicate and contradictory native/category identities", () => {
    const base = snapshot();
    for (const rows of [
      base.logs.rows?.map((row, index) => index === 0 ? { ...row, native: undefined } : row),
      base.logs.rows?.map((row, index) => index === 0 ? { ...row, native: native(3) } : row),
      base.logs.rows?.map((row, index) => index === 0 ? { ...row, native: { ...native(7), attempt: 2 } } : row),
    ]) assert.throws(() => projectRunLogs({ ...base, logs: { ...base.logs, rows } } as RunLogSnapshot, client), /IDENTITY/);
    assert.throws(() => projectRunLogs({ ...base, detail: { ...base.detail, timeline: { ...base.detail.timeline,
      steps: base.detail.timeline.steps?.map((step, index) => index === 0 ? { ...step, key: "crm" } : step) } } }, client), /CATEGORY/);
  });
});
