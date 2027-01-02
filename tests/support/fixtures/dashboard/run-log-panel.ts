import type { RunLogSnapshot } from "../../../../src/dashboard/state/run-log-adapter.js";
import type { LogSelection } from "../../../../src/dashboard/surfaces/run-detail/logs/log-selection-model.js";
import { RowRevisionSchema } from "../../../../src/models/dashboard/primitives.js";
import { NotePageSchema, RunDetailSectionResponseSchema, RunDetailWireSchema } from "../../../../src/models/dashboard/run-detail.js";
import { RunIdSchema } from "../../../../src/rules/identity/ids.js";
import { initialMockDraft } from "./workflow-mocks/workflow-mock-model.js";
import { mockQueueSurface } from "./workflow-mocks/workflow-queue-model.js";

export type Fields = Readonly<Record<string, unknown>>;
type Row = Fields & { readonly note?: Fields };

export const uuid = (value: number) => `10000000-0000-4000-8000-${String(value).padStart(12, "0")}`;
export const RUN = uuid(1001);
export const AT = "2026-08-03T12:00:00.000Z";
export const REVISION = 5;
const mockRow = mockQueueSurface({ id: RUN, workflowId: "separations", title: "Separation 4502", subject: "Separation 4502",
  draft: initialMockDraft("separations"), approved: true, seeded: true }, AT);
export const SELECTION: LogSelection = { workflowLabel: "Separations",
  row: { ...mockRow, runId: RunIdSchema.parse(RUN), attempt: 2, rowRevision: RowRevisionSchema.parse(REVISION) } };
export const TRACE = SELECTION.row.traceId;

const wire = (value: unknown): unknown => JSON.parse(JSON.stringify(value));
export const native = (order: number, change: Fields = {}): Fields => ({ eventId: uuid(order), order, runId: RUN, attempt: 2, traceId: TRACE,
  nodeId: "first", spanPath: `run/${String(order)}`, ...change });
export const noteRow = (order: number, identity = native(order), note: Fields = {}): Row => ({ kind: "note", native: identity, logId: uuid(order), sequence: order,
  note: { native: identity, noteId: uuid(order), runId: RUN, sequence: order, at: AT, level: "info", message: "Read the document", ...note } });
export const fenceRow = (change: Fields = {}): Row => ({ kind: "transaction-fenced", native: native(2), logId: uuid(2), sequence: 2, at: AT, attempt: 2, traceId: TRACE,
  spanPath: "run/2", producer: { nodeId: "first", step: "First", taskId: "ocr/extract-form-page" }, ...change });
export const event = (order: number, identity = native(order), change: Fields = {}): Fields => ({ native: identity, categoryKey: "first", noteId: uuid(order),
  sequence: order, at: AT, label: "First", state: "done", notRun: { state: "absent", reason: "ran" }, ...change });
export const step = (key: string, member: Fields = {}, change: Fields = {}): Fields => ({ key, label: key, state: "done",
  members: [{ nodeId: key, categoryKey: key, label: key, state: "done", ...member }], ...change });
export const STEPS = ["first", "job-summary", "choose-roster-row", "identity-approval"].map(key => step(key));
export const header = (change: Fields = {}): Fields => ({ runId: RUN, workflowId: "separations", traceId: TRACE, title: "Separation 4502", status: "running", attempt: 2, ...change });

interface PanelChange {
  readonly detail?: Fields;
  readonly steps?: readonly Fields[];
  readonly events?: readonly Fields[];
  readonly rows?: readonly Row[];
  readonly logs?: Fields;
  readonly sections?: Fields;
}
export function panel({ detail, steps = STEPS, events = [event(3)], rows = [noteRow(1), fenceRow()], logs, sections = {} }: PanelChange = {}): RunLogSnapshot {
  return {
    detail: RunDetailWireSchema.parse(wire({ runId: RUN, rowRevision: REVISION, panelKind: "run", header: header(), timeline: { steps, events },
      gate: { state: "absent", reason: "No gate" }, outcome: { state: "absent", reason: "Not complete" }, context: { dataFacts: 0, evidenceFacts: 0, attempts: 2 },
      captures: { state: "absent", reason: "No captures" }, availableSections: ["logs", ...Object.keys(sections)], ...detail })),
    logs: NotePageSchema.parse(wire({ runId: RUN, rows, notes: rows.flatMap(row => row.note === undefined ? [] : [row.note]),
      nextCursor: { state: "absent", reason: "end-of-page" }, ...logs })),
    sections: Object.entries(sections).map(([section, payload]) => RunDetailSectionResponseSchema.parse(wire({ section, payload }))),
    unavailableEvidence: [],
  };
}

export const failureNative = (change: Fields = {}) => native(50, { nodeId: "job-summary", ...change });
export const failure = (change: Fields = {}, detail: Fields = {}, steps?: readonly Fields[]) => panel({
  detail, steps, sections: { failure: { state: "available", value: { runId: RUN, traceId: TRACE, attempt: 2,
  workflowId: "separations", failureId: uuid(60), nodeId: "job-summary", taskId: "ucpath/read-job-summary", fingerprint: "a".repeat(64), code: "EMPLOYEE_NOT_FOUND",
  summary: "Employee absent", transient: false, writeState: "not-attempted", subject: { state: "absent", reason: "No subject" },
  causeChain: [{ code: "EMPLOYEE_NOT_FOUND", summary: "Employee absent", role: "primary", transient: false }],
  remediation: [{ kind: "operator-action", message: "Enter an EID" }], sameFingerprintSeen: 1, diagnosticBundle: { state: "absent", reason: "None" },
  occurredAt: AT, native: failureNative(), ...change } } } });
