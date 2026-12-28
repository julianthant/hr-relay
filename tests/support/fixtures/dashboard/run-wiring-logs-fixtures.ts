import { createDashboardClient } from "../../../../src/dashboard/client/index.js";
import { mockQueueSurface } from "./workflow-mocks/workflow-queue-model.js";
import { initialMockDraft } from "./workflow-mocks/workflow-mock-model.js";
import { RunDetailWireSchema, NativeRunEventWireSchema, IdentityGateDetailWireSchema, NotePageSchema } from "../../../../src/models/dashboard/run-detail.js";
import { createIdentityCeremonyFixtures } from "../../helpers/dashboard/identity-ceremony-fixtures.js";
import { RunIdSchema } from "../../../../src/rules/identity/ids.js";
import { RowRevisionSchema } from "../../../../src/models/dashboard/primitives.js";
import type { LogSelection } from "../../../../src/dashboard/surfaces/run-detail/logs/log-selection-model.js";

export const RUN = "00000000-0000-4000-8000-000000000001";
export const OTHER = "00000000-0000-4000-8000-000000000002";
export const GATE_NODE = "identity-approval";
export const NOTE = "00000000-0000-4000-8000-000000000003";
export const AT = "2026-08-03T12:00:00.000Z";
export const selection = (runId = RUN): LogSelection => ({ row: { ...mockQueueSurface({ id: runId, workflowId: "person-lookup", title: "Served subject", subject: "Served subject", draft: initialMockDraft("person-lookup"), approved: true, seeded: true }, "2026-08-03T16:10:00.000Z"), runId: RunIdSchema.parse(runId) }, workflowLabel: "Person lookup" });
export function detail(selected = selection()) {
  const row = selected.row;
  return RunDetailWireSchema.parse({ runId: row.runId, rowRevision: row.rowRevision, panelKind: "run",
    header: { runId: row.runId, workflowId: row.workflowId, traceId: row.traceId, title: row.title, status: row.status, attempt: row.attempt },
    timeline: { steps: ["first", "identity-approval", "second-gate", "cross-verify"].map(nodeId => ({
      key: nodeId, label: nodeId, state: "done", members: [{ nodeId, categoryKey: nodeId, label: nodeId, state: "done" }],
    })), events: [] }, gate: { state: "absent", reason: "No gate" }, outcome: { state: "absent", reason: "Not complete" },
    context: { dataFacts: 0, evidenceFacts: 0, attempts: 1 }, captures: { state: "absent", reason: "not-captured" }, availableSections: ["logs"] });
}
export function page(runId = RUN, sequence = 0, cursor?: string) {
  const noteId = sequence === 0 ? NOTE : OTHER;
  const native = nativeOf(runId, sequence + 1);
  const note = { native, noteId, runId, sequence, at: AT, level: "info", message: `Authoritative note ${sequence}` };
  return NotePageSchema.parse({ runId, rows: [{ kind: "note", native, logId: noteId, sequence, note }], notes: [note],
    nextCursor: cursor === undefined ? { state: "absent", reason: "end-of-page" } : { state: "present", value: cursor } });
}
export function longPage(length: number, ordersBefore = 0) {
  const notes = Array.from({ length }, (_, sequence) => {
    const native = nativeOf(RUN, ordersBefore + sequence + 1);
    return { native, noteId: native.eventId, runId: RUN, sequence, at: AT, level: "info", message: `Entry ${sequence}` };
  });
  return NotePageSchema.parse({ runId: RUN, notes, nextCursor: { state: "absent", reason: "end-of-page" },
    rows: notes.map(note => ({ kind: "note", native: note.native, logId: note.noteId, sequence: note.sequence, note })) });
}
export function nativeOf(runId = RUN, order = 1, nodeId = "first") {
  return NativeRunEventWireSchema.parse({ eventId: `10000000-0000-4000-8000-${String(order).padStart(12, "0")}`,
    order, runId: RunIdSchema.parse(runId), attempt: 1, traceId: selection(runId).row.traceId,
    nodeId, spanPath: "first/span" });
}
export function runIdentityFixtures(runId = RUN) {
  const fixture = createIdentityCeremonyFixtures(AT, "10833507", () => runId);
  return { ...fixture, gateDetail: (...input: Parameters<typeof fixture.gateDetail>) => {
    const gate = fixture.gateDetail(...input);
    return IdentityGateDetailWireSchema.parse({ ...gate, order: 50 });
  } };
}
export function clientFor(read: (path: string, signal?: AbortSignal | null) => unknown) {
  return createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (input, init) => Response.json(await read(new URL(String(input)).pathname, init?.signal)) });
}

export function gateSelection(runId = RUN): LogSelection {
  const selected = selection(runId);
  return { ...selected, row: { ...selected.row, rowRevision: RowRevisionSchema.parse(3) } };
}

export function openIdentityGate(selected: LogSelection, label: string) {
  return RunDetailWireSchema.parse({ ...detail(selected),
    gate: { state: "open", gateId: NOTE, nodeId: GATE_NODE, label, openedAt: AT, revision: 1 },
    availableSections: ["logs", "identity-gate"],
  });
}

export function runningDetail(selected: LogSelection, next: boolean) {
  const events = ["Read request", "Check dates"].slice(0, next ? 2 : 1).map((label, index) => {
    const categoryKey = index === 0 ? "first" : "dates";
    const native = nativeOf(RUN, index + 2, categoryKey);
    return { native, categoryKey, noteId: native.eventId, sequence: index, at: AT, label,
      state: next && index === 0 ? "done" : "active", notRun: { state: "absent", reason: "ran" } };
  });
  const steps = events.map(({ categoryKey, label, state }) => ({
    key: categoryKey, label, state, members: [{ nodeId: categoryKey, categoryKey, label, state }],
  }));
  return RunDetailWireSchema.parse({ ...detail(selected), timeline: { steps, events } });
}

export function restartedDetail(selected: LogSelection, finished: boolean) {
  const current = finished ? "done" : "active";
  const nodes = [
    { nodeId: "previous", label: "Read file", state: "pending" },
    { nodeId: "first", label: "Read request", state: current },
    { nodeId: "dates", label: "Check dates", state: "active" },
  ];
  const steps = nodes.map(({ nodeId, label, state }) => ({
    key: nodeId, label, state, members: [{ nodeId, categoryKey: nodeId, label, state }],
    ...(nodeId === "first" ? { executions: 2 } : {}),
  }));
  const events = [nodes[0], nodes[2], nodes[1], nodes[1]].map(({ nodeId, label }, index) => {
    const order = index + 2;
    const native = { ...nativeOf(RUN, order, nodeId), attempt: index === 0 ? 1 : 2, spanPath: `${nodeId}/span` };
    return { native, categoryKey: nodeId, noteId: native.eventId, sequence: order, at: AT, label,
      state: index === 3 ? current : "active", notRun: { state: "absent", reason: "ran" } };
  });
  const base = detail(selected);
  return RunDetailWireSchema.parse({ ...base, context: { ...base.context, attempts: 2 }, timeline: { steps, events } });
}
