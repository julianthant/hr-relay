// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, it, vi } from "vitest";
import { createRowStore, type DashboardClient } from "../../../src/dashboard/client/index.js";
import type { DashboardCommandBinding } from "../../../src/dashboard/app/dashboard-app-model.js";
import { keptRunLogsState, readRunLogs, type RunLogSnapshot } from "../../../src/dashboard/state/run-log-adapter.js";
import { projectRunLogs, useRunWiring } from "../../../src/dashboard/state/run-wiring-adapter.js";
import { LogDecisionBlock } from "../../../src/dashboard/surfaces/run-detail/logs/log-decision.js";
import { logPlainText } from "../../../src/dashboard/surfaces/run-detail/logs/log-feed-model.js";
import type { LogSelection } from "../../../src/dashboard/surfaces/run-detail/logs/log-selection-model.js";
import { NotePageSchema, RunDetailSectionResponseSchema, RunDetailWireSchema } from "../../../src/models/dashboard/run-detail.js";
import { RowRevisionSchema } from "../../../src/models/dashboard/primitives.js";
import { RunIdSchema, TraceIdSchema, WorkflowIdSchema } from "../../../src/rules/identity/ids.js";
import { FIXTURE_IDENTITY_GATE, FIXTURE_PARKED_WRITE } from "../../support/fixtures/dashboard/run-detail/gates-park.js";
import { initialMockDraft } from "../../support/fixtures/dashboard/workflow-mocks/workflow-mock-model.js";
import { mockQueueSurface } from "../../support/fixtures/dashboard/workflow-mocks/workflow-queue-model.js";
import { workbookReferenceChoice } from "../../support/fixtures/workbook-reference-choice.js";
import { serveRunPanel } from "../../support/helpers/dashboard/serve-run-panel.js";

type Fields = Readonly<Record<string, unknown>>;
type Row = Fields & { readonly note?: Fields };
type Case = readonly [name: string, snapshot: () => RunLogSnapshot, code: string];

const uuid = (value: number) => `10000000-0000-4000-8000-${String(value).padStart(12, "0")}`;
const RUN = uuid(1001);
const OTHER_RUN = uuid(1002);
const OTHER_TRACE = "zz-090000-0001";
const AT = "2026-08-03T12:00:00.000Z";
const REVISION = 5;
const mockRow = mockQueueSurface({ id: RUN, workflowId: "separations", title: "Separation 4502", subject: "Separation 4502",
  draft: initialMockDraft("separations"), approved: true, seeded: true }, AT);
const SELECTION: LogSelection = { workflowLabel: "Separations",
  row: { ...mockRow, runId: RunIdSchema.parse(RUN), attempt: 2, rowRevision: RowRevisionSchema.parse(REVISION) } };
const TRACE = SELECTION.row.traceId;

const wire = (value: unknown): unknown => JSON.parse(JSON.stringify(value));
const native = (order: number, change: Fields = {}): Fields => ({ eventId: uuid(order), order, runId: RUN, attempt: 2, traceId: TRACE,
  nodeId: "first", spanPath: `run/${String(order)}`, ...change });
const noteRow = (order: number, identity = native(order), note: Fields = {}): Row => ({ kind: "note", native: identity, logId: uuid(order), sequence: order,
  note: { native: identity, noteId: uuid(order), runId: RUN, sequence: order, at: AT, level: "info", message: "Read the document", ...note } });
const fenceRow = (change: Fields = {}): Row => ({ kind: "transaction-fenced", native: native(2), logId: uuid(2), sequence: 2, at: AT, attempt: 2, traceId: TRACE,
  spanPath: "run/2", producer: { nodeId: "first", step: "First", taskId: "ocr/extract-form-page" }, ...change });
const event = (order: number, identity = native(order), change: Fields = {}): Fields => ({ native: identity, categoryKey: "first", noteId: uuid(order),
  sequence: order, at: AT, label: "First", state: "done", notRun: { state: "absent", reason: "ran" }, ...change });
const step = (key: string, member: Fields = {}, change: Fields = {}): Fields => ({ key, label: key, state: "done",
  members: [{ nodeId: key, categoryKey: key, label: key, state: "done", ...member }], ...change });
const STEPS = ["first", "job-summary", "choose-roster-row", "identity-approval"].map(key => step(key));
const header = (change: Fields = {}): Fields => ({ runId: RUN, workflowId: "separations", traceId: TRACE, title: "Separation 4502", status: "running", attempt: 2, ...change });
const openGate = (nodeId: string | undefined): Fields => ({ state: "open", gateId: uuid(90), nodeId, label: "Review", openedAt: AT, revision: 1 });
const resolvedGate = (nodeId: string): Fields => ({ state: "resolved", gateId: uuid(90), nodeId, label: "Review", resolution: "approved",
  resolvedBy: "local-operator", resolvedAt: AT, revision: 2 });

interface PanelChange {
  readonly detail?: Fields;
  readonly steps?: readonly Fields[];
  readonly events?: readonly Fields[];
  readonly rows?: readonly Row[];
  readonly logs?: Fields;
  readonly sections?: Fields;
}
function panel({ detail, steps = STEPS, events = [event(3)], rows = [noteRow(1), fenceRow()], logs, sections = {} }: PanelChange = {}): RunLogSnapshot {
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

const withoutSteps = (snapshot: RunLogSnapshot): RunLogSnapshot => ({ ...snapshot, detail: { ...snapshot.detail, timeline: { events: snapshot.detail.timeline.events } } });

const operation = (identity: Fields = native(40)): Fields => ({ native: identity, resolution: { state: "not-required" },
  receipt: { libraryId: uuid(41), operationId: uuid(42), sequence: 1, version: 2, state: "applied", candidates: [], changes: [], source: { kind: "run", runId: RUN }, at: AT } });
const writes = (identity?: Fields) => panel({ sections: { "workbook-writes": { runId: RUN, operations: [operation(identity)] } } });
const foreignWrites = () => panel({ sections: { "workbook-writes": { runId: OTHER_RUN, operations: [] } } });

const referenceNative = (change: Fields = {}): Fields => native(10, { nodeId: undefined, spanPath: TRACE, ...change });
const { choice: servedChoice } = workbookReferenceChoice(REVISION, RUN, TRACE);
const unavailableChoice = (change: Fields = {}) => panel({ sections: { "workbook-writes": { runId: RUN, operations: [], referenceChoices: [{ ...servedChoice,
  native: referenceNative(change), resolution: { state: "unavailable", code: "WORKBOOK_ROW_CHOICE_UNAVAILABLE", candidates: [] } }] } } });
const openChoice = (detail: Fields = {}, gateEvent: Fields = {}, change: Fields = {}) => panel({
  detail: { gate: openGate("choose-roster-row"), ...detail },
  events: [event(10, referenceNative({ nodeId: "choose-roster-row", ...change }), { categoryKey: "choose-roster-row", state: "blocked", ...gateEvent })],
  sections: { "workbook-writes": { runId: RUN, operations: [], referenceChoices: [{ ...servedChoice, native: referenceNative(change) }] } } });

const identityGate = (change: Fields = {}, detail: Fields = {}, events?: readonly Fields[]) => panel({ detail: { gate: openGate("identity-approval"), ...detail }, events,
  sections: { "identity-gate": { state: "available", value: { ...FIXTURE_IDENTITY_GATE, runId: RUN, order: 50, ...change } } } });
const GATE_EVENTS = [event(50, native(50, { nodeId: "identity-approval" }), { categoryKey: "identity-approval", state: "blocked" })];

const parkedWrite = (change: Fields = {}) => panel({ sections: { "parked-write": { ...FIXTURE_PARKED_WRITE, runId: RUN, runAttempt: 2, native: native(50), ...change } } });

const failureNative = (change: Fields = {}) => native(50, { nodeId: "job-summary", ...change });
const failure = (change: Fields = {}, detail: Fields = {}, steps?: readonly Fields[]) => panel({ detail, steps, sections: { failure: { state: "available", value: { runId: RUN, traceId: TRACE, attempt: 2,
  workflowId: "separations", failureId: uuid(60), nodeId: "job-summary", taskId: "ucpath/read-job-summary", fingerprint: "a".repeat(64), code: "EMPLOYEE_NOT_FOUND",
  summary: "Employee absent", transient: false, writeState: "not-attempted", subject: { state: "absent", reason: "No subject" },
  causeChain: [{ code: "EMPLOYEE_NOT_FOUND", summary: "Employee absent", role: "primary", transient: false }],
  remediation: [{ kind: "operator-action", message: "Enter an EID" }], sameFingerprintSeen: 1, diagnosticBundle: { state: "absent", reason: "None" },
  occurredAt: AT, native: failureNative(), ...change } } } });
const recoveryConfirm = { title: "Enter EID", confirmLabel: "Enter EID", tone: "neutral" };
const RECOVERY = { expectedVersion: REVISION, confirm: recoveryConfirm,
  correction: { nodeId: "job-summary", code: "employee-not-found", inputField: "operatorEmployeeId", label: "Employee ID", actionLabel: "Enter EID", pattern: "^10\\d{6}$" },
  retry: { kind: "command", command: "retry", key: "check-again", label: "Check again", intent: "neutral", placement: ["banner"], expectedVersion: REVISION, confirm: recoveryConfirm },
  request: { workflowId: "separations", dryRun: true, browserMode: "headless", captureBrowserScreenshots: false, submissions: [{}], selectedStepKeys: ["identity-check"],
    rerunSource: { runId: RUN, expectedVersion: REVISION, intent: "rerun", selectedStepKeys: ["identity-check"],
      failureCorrection: { failureId: uuid(60), inputField: "operatorEmployeeId" } } } };

const captures = (artifactCount: number) => panel({ detail: { captures: { state: "available", artifactCount } }, sections: { captures: { runId: RUN, artifacts: [{
  artifact: { mediaKind: "image", mediaType: "image/png", artifactId: uuid(70), sha256: "a".repeat(64), byteLength: 1, sensitivity: "restricted",
    redaction: "restricted-access", width: 1280, height: 720 },
  origins: [{ bundleId: uuid(71), originKind: "operator-request" }] }] } } });

const clientOf = (snapshot: RunLogSnapshot): Pick<DashboardClient, "runDetail" | "runSection"> => ({
  runDetail: async () => snapshot.detail,
  runSection: async (_runId, name) => {
    if (name === "logs") return { section: "logs", payload: snapshot.logs };
    const section = snapshot.sections.find(candidate => candidate.section === name);
    if (section === undefined) throw new Error(`fixture has no ${name} section`);
    return section;
  },
});
const read = (client: Pick<DashboardClient, "runDetail" | "runSection">) => readRunLogs(client, SELECTION, new AbortController().signal);
const refusal = (message: string) => ({ code: "LOGS_IDENTITY_REFUSED", message });

const ACCEPTED: readonly (readonly [name: string, snapshot: () => RunLogSnapshot])[] = [
  ["a log with a note and a fenced write", () => panel()],
  ["a workbook write", () => writes()],
  ["a roster choice without a gate", () => unavailableChoice()],
  ["a roster choice on its open gate", () => openChoice()],
  ["an identity review beside the timeline", () => identityGate()],
  ["an identity review on its timeline event", () => identityGate({}, {}, GATE_EVENTS)],
  ["a parked write", () => parkedWrite()],
  ["a failure", () => failure()],
  ["a failure with a recovery", () => failure({ recovery: RECOVERY })],
  ["captures", () => captures(1)],
  ["an unavailable workflow's log without categories", () => withoutSteps(panel({ detail: { header: header({ workflowUnavailable: true }) },
    events: [event(3, native(3), { categoryKey: undefined })] }))],
];

const LOG_PANEL_CASES: readonly Case[] = [
  ["captures are available but not declared", () => panel({ detail: { captures: { state: "available", artifactCount: 1 } } }), "RUN_CAPTURE_CAPABILITY_MISMATCH"],
  ["captures are declared but absent", () => panel({ detail: { availableSections: ["logs", "captures"] } }), "RUN_CAPTURE_CAPABILITY_MISMATCH"],
  ["a row is from a later attempt", () => panel({ rows: [fenceRow({ attempt: 3, native: native(2, { attempt: 3 }) })] }), "RUN_LOG_ROW_IDENTITY_MISMATCH"],
  ["a row is from another trace", () => panel({ rows: [fenceRow({ traceId: OTHER_TRACE, native: native(2, { traceId: OTHER_TRACE }) })] }), "RUN_LOG_ROW_IDENTITY_MISMATCH"],
];

const SECTION_CASES: readonly Case[] = [
  ["workbook writes belong to another run", foreignWrites, "RUN_WORKBOOK_IDENTITY_MISMATCH"],
  ["a roster choice answers another revision", () => openChoice({ rowRevision: REVISION + 1 }), "RUN_GATE_IDENTITY_MISMATCH"],
  ["a roster choice's gate is no longer open", () => openChoice({ gate: resolvedGate("choose-roster-row") }), "RUN_GATE_IDENTITY_MISMATCH"],
  ["a roster choice's gate is another node", () => openChoice({ gate: openGate("first") }), "RUN_GATE_IDENTITY_MISMATCH"],
  ["the capture count differs from the list", () => captures(2), "RUN_CAPTURE_CAPABILITY_MISMATCH"],
  ["an identity review answers another revision", () => identityGate({}, { rowRevision: REVISION + 1 }), "RUN_GATE_IDENTITY_MISMATCH"],
  ["an identity review's gate is no longer open", () => identityGate({}, { gate: resolvedGate("identity-approval") }), "RUN_GATE_IDENTITY_MISMATCH"],
  ["a failure is from another attempt", () => failure({ attempt: 1 }), "RUN_FAILURE_IDENTITY_MISMATCH"],
  ["a failure is from another trace", () => failure({ traceId: OTHER_TRACE }), "RUN_FAILURE_IDENTITY_MISMATCH"],
  ["a failure is from another workflow", () => failure({ workflowId: "onboarding" }), "RUN_FAILURE_IDENTITY_MISMATCH"],
  ["a failure's recovery answers another revision", () => failure({ recovery: RECOVERY }, { rowRevision: REVISION + 1 }), "RUN_FAILURE_IDENTITY_MISMATCH"],
  ["a parked write is from another attempt", () => parkedWrite({ runAttempt: 1 }), "RUN_WRITE_IDENTITY_MISMATCH"],
];

const noteOfAnotherRun = (): RunLogSnapshot => {
  const base = panel();
  return { ...base, logs: { ...base.logs, rows: base.logs.rows?.map(row => row.kind === "note" ? { ...row, note: { ...row.note, runId: RunIdSchema.parse(OTHER_RUN) } } : row) } };
};

const ROW_CASES: readonly Case[] = [
  ["a row has no native identity", () => panel({ rows: [{ ...noteRow(1, native(1), { native: undefined }), native: undefined }] }), "RUN_LOG_NATIVE_IDENTITY_MISMATCH"],
  ["a row's native identity is another run's", () => panel({ rows: [noteRow(1, native(1, { runId: OTHER_RUN }))] }), "RUN_LOG_NATIVE_IDENTITY_MISMATCH"],
  ["a row's native identity is another trace's", () => panel({ rows: [noteRow(1, native(1, { traceId: OTHER_TRACE }))] }), "RUN_LOG_NATIVE_IDENTITY_MISMATCH"],
  ["a row's native identity is a later attempt's", () => panel({ rows: [noteRow(1, native(1, { attempt: 3 }))] }), "RUN_LOG_NATIVE_IDENTITY_MISMATCH"],
  ["a row names no span", () => panel({ rows: [noteRow(1, native(1, { spanPath: undefined }))] }), "RUN_LOG_ROW_IDENTITY_MISMATCH"],
  ["two rows share an event", () => panel({ rows: [noteRow(1), noteRow(2, native(2, { eventId: uuid(1) }))] }), "RUN_LOG_NATIVE_IDENTITY_DUPLICATE"],
  ["two rows share an order", () => panel({ rows: [noteRow(1), noteRow(2, native(2, { order: 1 }))] }), "RUN_LOG_NATIVE_IDENTITY_DUPLICATE"],
  ["a note belongs to another run", noteOfAnotherRun, "RUN_LOG_NOTE_IDENTITY_MISMATCH"],
  ["a note has no native identity", () => panel({ rows: [noteRow(1, native(1), { native: undefined })] }), "RUN_LOG_NOTE_IDENTITY_MISMATCH"],
  ["a note's native identity differs from its row's", () => panel({ rows: [noteRow(1, native(1), { native: native(9) })] }), "RUN_LOG_NOTE_IDENTITY_MISMATCH"],
  ["a row's attempt differs from its native identity", () => panel({ rows: [fenceRow({ attempt: 1 })] }), "RUN_LOG_ROW_IDENTITY_MISMATCH"],
  ["a row's span differs from its native identity", () => panel({ rows: [fenceRow({ spanPath: "run/other" })] }), "RUN_LOG_ROW_IDENTITY_MISMATCH"],
  ["a row's producer differs from its native identity", () => panel({ rows: [fenceRow({ producer: { nodeId: "job-summary", step: "First", taskId: "ocr/extract-form-page" } })] }), "RUN_LOG_ROW_IDENTITY_MISMATCH"],
  ["two rows share a log id", () => panel({ rows: [noteRow(1), fenceRow({ logId: uuid(1) })] }), "RUN_LOG_ROW_IDENTITY_DUPLICATE"],
  ["a row's node is in no category", () => panel({ rows: [noteRow(1, native(1, { nodeId: "undeclared" }))] }), "RUN_LOG_NODE_CATEGORY_MISSING"],
];

const TIMELINE_CASES: readonly Case[] = [
  ["the timeline has no steps", () => withoutSteps(panel()), "RUN_LOG_CATEGORY_IDENTITY_MISSING"],
  ["a category has no key", () => panel({ steps: [...STEPS, step("extra", {}, { key: undefined })] }), "RUN_LOG_CATEGORY_IDENTITY_MISMATCH"],
  ["two categories share a key", () => panel({ steps: [...STEPS, step("first", { nodeId: "extra" })] }), "RUN_LOG_CATEGORY_IDENTITY_MISMATCH"],
  ["a category member names no node", () => panel({ steps: [...STEPS, step("extra", { nodeId: undefined })] }), "RUN_LOG_CATEGORY_MEMBER_IDENTITY_MISMATCH"],
  ["a category member names another category", () => panel({ steps: [...STEPS, step("extra", { categoryKey: "first" })] }), "RUN_LOG_CATEGORY_MEMBER_IDENTITY_MISMATCH"],
  ["two categories own one node", () => panel({ steps: [...STEPS, step("extra", { nodeId: "first" })] }), "RUN_LOG_CATEGORY_MEMBER_IDENTITY_MISMATCH"],
  ["two categories own one additional node", () => panel({ steps: [...STEPS, step("extra", { additionalNodeIds: ["shared"] }), step("more", { additionalNodeIds: ["shared"] })] }), "RUN_LOG_CATEGORY_MEMBER_IDENTITY_MISMATCH"],
  ["a timeline event has no native identity", () => panel({ events: [{ ...event(3), native: undefined }] }), "RUN_LOG_NATIVE_IDENTITY_MISMATCH"],
  ["a timeline event names no node", () => panel({ detail: { header: header({ workflowUnavailable: true }) }, events: [event(3, native(3, { nodeId: undefined }), { categoryKey: undefined })] }), "RUN_LOG_TIMELINE_IDENTITY_MISMATCH"],
  ["a timeline event names another category", () => panel({ events: [event(3, native(3), { categoryKey: "job-summary" })] }), "RUN_LOG_TIMELINE_IDENTITY_MISMATCH"],
  ["a timeline event is in no category", () => panel({ events: [event(3, native(3, { nodeId: "undeclared" }), { categoryKey: undefined })] }), "RUN_LOG_TIMELINE_IDENTITY_MISMATCH"],
  ["a timeline event repeats a row's event", () => panel({ events: [event(3, native(3, { eventId: uuid(1) }))] }), "RUN_LOG_TIMELINE_IDENTITY_MISMATCH"],
  ["a timeline event repeats a row's order", () => panel({ events: [event(3, native(3, { order: 1 }))] }), "RUN_LOG_TIMELINE_IDENTITY_MISMATCH"],
];

const DECISION_CASES: readonly Case[] = [
  ["a workbook write is another trace's", () => writes(native(40, { traceId: OTHER_TRACE })), "RUN_LOG_NATIVE_IDENTITY_MISMATCH"],
  ["a workbook write repeats a row's event", () => writes(native(40, { eventId: uuid(1) })), "RUN_LOG_DECISION_IDENTITY_DUPLICATE"],
  ["a workbook write repeats a row's order", () => writes(native(40, { order: 1 })), "RUN_LOG_DECISION_IDENTITY_DUPLICATE"],
  ["a roster choice is another trace's", () => unavailableChoice({ traceId: OTHER_TRACE }), "RUN_LOG_NATIVE_IDENTITY_MISMATCH"],
  ["a roster choice is not at the run's root span", () => unavailableChoice({ spanPath: "run/10" }), "RUN_LOG_REFERENCE_IDENTITY_MISMATCH"],
  ["a roster choice's node is in no category", () => unavailableChoice({ nodeId: "undeclared" }), "RUN_LOG_REFERENCE_IDENTITY_MISMATCH"],
  ["a roster choice repeats a row's event", () => unavailableChoice({ eventId: uuid(1) }), "RUN_LOG_DECISION_IDENTITY_DUPLICATE"],
  ["a roster choice repeats a row's order", () => unavailableChoice({ order: 1 }), "RUN_LOG_DECISION_IDENTITY_DUPLICATE"],
  ["a roster choice's timeline event is another node", () => openChoice({}, { native: referenceNative({ nodeId: "first" }), categoryKey: "first" }), "RUN_GATE_IDENTITY_MISMATCH"],
  ["a roster choice is from an earlier attempt", () => openChoice({}, {}, { attempt: 1 }), "RUN_GATE_IDENTITY_MISMATCH"],
  ["a roster choice's timeline event is not waiting", () => openChoice({}, { state: "done" }), "RUN_GATE_IDENTITY_MISMATCH"],
  ["a roster choice's timeline event is not the gate's opening", () => openChoice({}, { at: "2026-08-03T12:00:01.000Z" }), "RUN_GATE_IDENTITY_MISMATCH"],
  ["an identity review belongs to another run", () => identityGate({ runId: OTHER_RUN }), "RUN_LOG_GATE_IDENTITY_MISMATCH"],
  ["an identity review's timeline event is another node", () => identityGate({}, { gate: openGate("first") }, GATE_EVENTS), "RUN_LOG_GATE_IDENTITY_MISMATCH"],
  ["an identity review has no log position", () => identityGate({ order: undefined }), "RUN_LOG_NATIVE_IDENTITY_MISSING"],
  ["an identity review repeats a row's order", () => identityGate({ order: 1 }), "RUN_LOG_DECISION_IDENTITY_DUPLICATE"],
  ["a parked write has no native identity", () => parkedWrite({ native: undefined }), "RUN_LOG_NATIVE_IDENTITY_MISMATCH"],
  ["a parked write belongs to another run", () => parkedWrite({ runId: OTHER_RUN }), "RUN_LOG_WRITE_IDENTITY_MISMATCH"],
  ["a parked write's attempt differs from its native identity", () => parkedWrite({ native: native(50, { attempt: 1 }) }), "RUN_LOG_WRITE_IDENTITY_MISMATCH"],
  ["a parked write names no node", () => parkedWrite({ native: native(50, { nodeId: undefined }) }), "RUN_LOG_WRITE_IDENTITY_MISMATCH"],
  ["a failure has no native identity", () => failure({ native: undefined }), "RUN_LOG_NATIVE_IDENTITY_MISMATCH"],
  ["a failure repeats a row's event", () => failure({ native: failureNative({ eventId: uuid(1) }) }), "RUN_LOG_DECISION_IDENTITY_DUPLICATE"],
  ["a failure repeats a row's order", () => failure({ native: failureNative({ order: 1 }) }), "RUN_LOG_DECISION_IDENTITY_DUPLICATE"],
  ["a failure's node is in no category", () => failure({ nodeId: "undeclared", native: failureNative({ nodeId: "undeclared" }) }), "RUN_LOG_NODE_CATEGORY_MISSING"],
  ["a failure belongs to another run", () => failure({ runId: OTHER_RUN }), "RUN_LOG_FAILURE_IDENTITY_MISMATCH"],
  ["a failure's attempt differs from its native identity", () => failure({ native: failureNative({ attempt: 1 }) }), "RUN_LOG_FAILURE_IDENTITY_MISMATCH"],
  ["a failure's node differs from its native identity", () => failure({ native: failureNative({ nodeId: "first" }) }), "RUN_LOG_FAILURE_IDENTITY_MISMATCH"],
];

const PROJECTION_CASES: readonly (readonly [...Case, readCode: string])[] = [
  ["the log belongs to another run", () => panel({ rows: [], logs: { runId: OTHER_RUN } }), "RUN_LOG_NATIVE_IDENTITY_MISMATCH", "RUN_SECTION_IDENTITY_MISMATCH"],
  ["a row's trace differs from its native identity", () => panel({ rows: [fenceRow({ traceId: OTHER_TRACE })] }), "RUN_LOG_ROW_IDENTITY_MISMATCH", "RUN_LOG_ROW_IDENTITY_MISMATCH"],
  ["workbook writes belong to another run", foreignWrites, "RUN_WORKBOOK_IDENTITY_MISMATCH", "RUN_WORKBOOK_IDENTITY_MISMATCH"],
  ["a roster choice answers another revision", () => openChoice({ rowRevision: REVISION + 1 }), "RUN_GATE_IDENTITY_MISMATCH", "RUN_GATE_IDENTITY_MISMATCH"],
  ["a roster choice's gate is another node", () => openChoice({ gate: openGate("first") }), "RUN_GATE_IDENTITY_MISMATCH", "RUN_GATE_IDENTITY_MISMATCH"],
  ["an identity review's gate is no longer open", () => identityGate({}, { gate: resolvedGate("identity-approval") }, GATE_EVENTS), "RUN_LOG_GATE_IDENTITY_MISMATCH", "RUN_GATE_IDENTITY_MISMATCH"],
];

const SIGNER_REASON = "The I-9 audit did not establish whether Section 2 was signed. No profile was created.";
const LOOKUP_REASON = "The I-9 lookup did not establish a result for this hire.";
const SIGNER_DISPLAY = { title: "Look up I-9 profile", observation: SIGNER_REASON };
const FAILED_HIRE = header({ workflowId: "onboarding", status: "failed" });
function signerSteps(fields: Fields = {}, detailHeader = FAILED_HIRE) {
  const nodeId = "i9-lookup";
  return projectRunLogs(failure({ workflowId: "onboarding", code: "ONBOARDING_I9_LOOKUP_UNRESOLVED",
    nodeId, native: failureNative({ nodeId }), display: SIGNER_DISPLAY, ...fields,
  }, { header: detailHeader }, [...STEPS, step(nodeId)]), { artifactUrl: () => "unused" }).steps;
}

describe("readRunLogs", () => {
  it("shows only the catalog signer reason served for the matching Onboarding failure", () => {
    const text = (fields: Fields = {}, detailHeader = FAILED_HIRE) => logPlainText(signerSteps(fields, detailHeader));
    assert.ok(text().includes(SIGNER_REASON));
    assert.ok(text().includes("No changes were made by this step."));
    for (const historical of [
      text({ display: undefined, summary: SIGNER_REASON }),
      text({ display: { ...SIGNER_DISPLAY, observation: `${SIGNER_REASON} Untrusted record text.` } }),
      text({ nodeId: "job-summary", native: failureNative() }),
      text({}, { ...FAILED_HIRE, workflowUnavailable: true }),
    ]) {
      assert.ok(historical.includes(`${LOOKUP_REASON} No profile was created.`));
      assert.ok(!historical.includes(SIGNER_REASON));
      assert.ok(!historical.includes("Untrusted record text."));
    }
  });
  it.each([
    ["prepared", "A change was prepared but not sent.", "failed", "unverified"],
    ["attempting", "The change may not have been sent.", "failed", "older"],
    ["committed", "The change was saved but not confirmed.", "failed", "verified"],
    ["verified", "The change was saved and read back.", "failed", "older"],
    ["unknown", "The result is unknown. Check the system before continuing.", "unconfirmed", "older"],
  ])("renders safe signer failure copy for %s writes with %s caution (%s, %s evidence)", (writeState, caution, state, evidence) => {
    const withheld = "Synthetic Withheld Signer and SYNTHETIC-I9-PROFILE";
    const display = evidence === "older" ? undefined : { ...SIGNER_DISPLAY,
      observation: evidence === "verified" ? SIGNER_REASON : `${withheld}. The delegated I-9 lookup reason could not be verified.`,
      attemptedAction: SIGNER_DISPLAY.title, lastCompleted: "Check UCPath duplicate identity" };
    const entry = signerSteps({ writeState, display, summary: withheld, decision: {
      type: writeState === "committed" || writeState === "verified" ? "failed-after-write" : "failed-retryable",
      title: "A step failed", choiceLabel: "Next step", options: [],
    } }).flatMap(step => step.entries).find(entry => entry.kind === "decision");
    assert.ok(entry?.kind === "decision");
    const host = document.createRange().createContextualFragment(renderToStaticMarkup(createElement(LogDecisionBlock, { decision: entry.decision })));
    const card = host.querySelector("form");
    assert.ok(card);
    assert.equal(card.querySelector("h4")?.textContent, display?.title ?? "Step could not be completed");
    assert.equal(card.querySelector("p")?.textContent, `${LOOKUP_REASON} ${caution}`);
    assert.equal(host.firstElementChild?.getAttribute("data-decision-state"), state);
    assert.equal(card.querySelector(".log-attempted")?.textContent, display && "While trying to Look up I-9 profile");
    assert.equal(card.querySelector(".log-last-completed")?.textContent, display && "Last completed · Check UCPath duplicate identity");
    assert.doesNotMatch(card.innerHTML, /No profile was created|No changes were made|Retry step|Section 2 was signed|Synthetic Withheld Signer|SYNTHETIC-I9-PROFILE/u);
  });
  for (const [name, snapshot] of ACCEPTED) it(`accepts ${name}`, async () => {
    assert.deepEqual(await read(clientOf(snapshot())), snapshot());
  });

  for (const [name, snapshot, code] of [...LOG_PANEL_CASES, ...ROW_CASES, ...TIMELINE_CASES, ...DECISION_CASES]) it(`refuses a panel when ${name}`, async () => {
    await assert.rejects(() => read(clientOf(snapshot())), refusal(code));
  });

  it.each(SECTION_CASES)("refuses a section before its log when %s", async (_name, snapshot, code) => {
    await assert.rejects(() => read(clientOf(withoutSteps(snapshot()))), refusal(code));
  });

  it("keeps an unavailable roster choice without opening a timeline gate", async () => {
    const snapshot = await read(clientOf(unavailableChoice()));
    assert.equal(snapshot.detail.gate.state, "absent");
    const section = snapshot.sections.find(entry => entry.section === "workbook-writes");
    assert.equal(section?.payload.referenceChoices?.[0]?.resolution.state, "unavailable");
  });

  it.each(LOG_PANEL_CASES)("checks the panel before the missing timeline steps when %s", async (_name, snapshot, code) => {
    await assert.rejects(() => read(clientOf(withoutSteps(snapshot()))), refusal(code));
  });

  it("rejects a foreign note both during page parsing and after parsing", async () => {
    const snapshot = noteOfAnotherRun();
    assert.equal(NotePageSchema.safeParse(snapshot.logs).success, false);
    await assert.rejects(() => read(clientOf(snapshot)), refusal("RUN_LOG_NOTE_IDENTITY_MISMATCH"));
  });

  it("names the evidence it could not join instead of refusing the log", async () => {
    const failed = panel({ detail: { captures: { state: "error", code: "DIAGNOSTIC_BUNDLE_BYTES_MISSING", message: "Bytes missing", retryable: false } } });
    assert.deepEqual((await read(clientOf(failed))).unavailableEvidence, ["Captures unavailable"]);
    assert.deepEqual((await read(clientOf(identityGate({}, { gate: openGate(undefined) })))).unavailableEvidence, ["Identity decision join not supplied"]);
  });

  for (const [name, detail] of [
    ["another run", { runId: OTHER_RUN, header: header({ runId: OTHER_RUN }) }],
    ["a revision behind the row", { rowRevision: REVISION - 1 }],
    ["another trace", { header: header({ traceId: OTHER_TRACE }) }],
    ["another attempt", { header: header({ attempt: 1 }) }],
    ["another workflow", { header: header({ workflowId: "onboarding" }) }],
  ] as const) it(`refuses a detail from ${name}`, async () => {
    await assert.rejects(() => read(clientOf(panel({ detail }))), refusal("RUN_DETAIL_IDENTITY_MISMATCH"));
  });

  it("refuses a run that moved past the row, keeping its validated logs", async () => {
    const ahead = panel({ detail: { rowRevision: REVISION + 1 } });
    await assert.rejects(() => read(clientOf(ahead)), { ...refusal("RUN_DETAIL_REVISION_AHEAD"), name: "RunLogSelectionBehindError", snapshot: ahead });
  });

  it("refuses a run without logs, a foreign log page and a cursor that repeats", async () => {
    await assert.rejects(() => read(clientOf(panel({ detail: { availableSections: [] } }))), refusal("RUN_LOGS_UNAVAILABLE"));
    await assert.rejects(() => read(clientOf(panel({ rows: [], logs: { runId: OTHER_RUN } }))), refusal("RUN_SECTION_IDENTITY_MISMATCH"));
    const [write] = parkedWrite().sections;
    await assert.rejects(() => read({ ...clientOf(panel()), runSection: async () => write }), refusal("RUN_SECTION_IDENTITY_MISMATCH"));
    const nextCursor = { state: "present", value: `lc:${"a".repeat(64)}:5` };
    const first = clientOf(panel({ logs: { nextCursor } }));
    const next = clientOf(panel({ rows: [], logs: { nextCursor } }));
    await assert.rejects(() => read({ ...first, runSection: async (runId, name, { cursor } = {}) =>
      cursor === undefined ? first.runSection(runId, name) : write }), refusal("RUN_SECTION_IDENTITY_MISMATCH"));
    await assert.rejects(() => read({ ...first, runSection: async (runId, name, { cursor } = {}) =>
      (cursor === undefined ? first : next).runSection(runId, name) }), refusal("RUN_LOG_CURSOR_REPEATED"));
  });
});

describe("projectRunLogs", () => {
  it.each(PROJECTION_CASES)("refuses a snapshot when %s", async (_name, snapshot, code, readCode) => {
    const input = snapshot();
    await assert.rejects(() => read(clientOf(input)), refusal(readCode));
    assert.throws(() => projectRunLogs(input, { artifactUrl: id => `/artifacts/${id}` }), refusal(code));
  });
});

describe("keptRunLogsState", () => {
  afterEach(() => { document.body.replaceChildren(); vi.unstubAllGlobals(); });

  it("keeps the 20 most recent runs, each only for its own identity and sign-in", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const runs = Array.from({ length: 21 }, (_, index) => uuid(2000 + index));
    const snapshotOf = (runId: string) => panel({ detail: { runId, header: header({ runId }) }, events: [], rows: [], logs: { runId } });
    const client = { artifactUrl: (id: string) => `/artifacts/${id}`, runDetail: async (runId: string) => snapshotOf(runId).detail,
      runSection: async (runId: string) => ({ section: "logs", payload: snapshotOf(runId).logs }) } as unknown as DashboardClient;
    const rows = createRowStore();
    const authority = { epoch: {}, actorId: "operator-a" };
    const binding = { scope: { actorId: authority.actorId }, executor: { retainedAttempts: () => [] }, authority: { epoch: authority.epoch, day: "2026-08-03", nowIso: AT,
      dayState: { rows, request: {}, refresh: () => undefined, day: { state: "loaded" } } } } as unknown as DashboardCommandBinding;
    const rowOf = (runId: string) => ({ ...SELECTION.row, runId: RunIdSchema.parse(runId) });
    function Probe({ runId }: Readonly<{ runId: string }>) { useRunWiring(client, { ...SELECTION, row: rowOf(runId) }, binding); return null; }
    const root = createRoot(document.body.appendChild(document.createElement("div")));
    for (const runId of runs) {
      await act(async () => { await serveRunPanel(rows, client, runId); root.render(createElement(Probe, { key: runId, runId })); });
    }
    await act(async () => root.unmount());

    const [oldest, kept] = runs;
    assert.equal(keptRunLogsState(client, authority, rowOf(oldest)), undefined);
    assert.deepEqual(keptRunLogsState(client, authority, rowOf(kept)), { state: "loading", snapshot: snapshotOf(kept) });
    for (const change of [{ traceId: TraceIdSchema.parse(OTHER_TRACE) }, { attempt: 1 }, { workflowId: WorkflowIdSchema.parse("onboarding") }]) {
      assert.equal(keptRunLogsState(client, authority, { ...rowOf(kept), ...change }), undefined);
    }
    assert.equal(keptRunLogsState(client, { ...authority, actorId: "operator-b" }, rowOf(kept)), undefined);
  });
});
