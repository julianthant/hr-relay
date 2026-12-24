import { projectDecision, type ServedOption } from "../../../../src/backend/runs/decisions/project-decision.js";
import { RunDecisionWireSchema, type CandidateTableWire, type RunDecisionType, type RunDecisionWire } from "../../../../src/models/dashboard/run-decision.js";
import type { LogDecision } from "../../../../src/dashboard/surfaces/run-detail/logs/log-decision-model.js";
import type { UcpathFoundPresentation } from "../../../../src/dashboard/surfaces/run-detail/logs/ucpath-found-model.js";
import type { LogEntry, LogScreenshot, LogStep } from "../../../../src/dashboard/surfaces/run-detail/logs/log-feed-model.js";
import type { RecordReviewProps, ReviewField, ReviewRecordView, ReviewSourcePage } from "../../../../src/dashboard/surfaces/run-detail/review/review-record-model.js";
import { correctedOcrRecord, ocrReviewCards } from "../../../../src/dashboard/surfaces/run-detail/review/review-model.js";
import { contactSelectionBlockers } from "../../../../src/dashboard/surfaces/run-detail/review/review-contact-address.js";
import { runDecisionStep } from "../../../../src/dashboard/state/run-log-notes.js";
import { ocrReviewPageFixture } from "./ocr-review.js";
import { decisionScenarios, separationLogs } from "./log-preview/log-fixture.js";
import { logDecisionExamples } from "./log-preview/log-decision-fixture.js";

const action = (id: string, extra: Partial<ServedOption> = {}): ServedOption => ({ id, send: { via: "action", actionKey: id }, ...extra });
const rowAction = (id: string, actionKey: string): ServedOption => ({ id, send: { via: "row-action", actionKey } });

const PEOPLE: CandidateTableWire = {
  title: "Matching rows",
  columns: [{ id: "name", label: "Name" }, { id: "department", label: "Department" }, { id: "row", label: "Row" }],
  rows: [
    { id: "row-4", name: "Alex Morgan · row 4", rowNumber: 4, cells: [{ columnId: "name", value: "Morgan, Alex" }, { columnId: "department", value: "Campus Services" }, { columnId: "row", value: "4" }] },
    { id: "row-9", name: "Alex Morgan · row 9", rowNumber: 9, cells: [{ columnId: "name", value: "Morgan, Alex" }, { columnId: "department", value: "Library", tone: "attention" }, { columnId: "row", value: "9" }] },
  ],
  typed: { label: "Row number", placeholder: "4", pattern: "^\\d+$" },
};

const decision = (title: string, state: LogDecision["state"], served: LogDecision["served"], message?: string): LogDecision =>
  ({ title, state, ...(message === undefined ? {} : { message }), footer: "Alex Morgan · DEMO-1042", ...(served === undefined ? {} : { served }) });

export function exampleDecision(id: string): LogDecision {
  const entry = logDecisionExamples.find(example => example.id === id)?.entry;
  if (entry?.kind !== "decision") throw new Error(`log decision example ${id} is missing`);
  return entry.decision;
}

const LONG_PEOPLE: CandidateTableWire = {
  title: "Search results",
  columns: [{ id: "name", label: "Name" }, { id: "status", label: "HR status" }, { id: "eid", label: "Employee ID" }, { id: "department", label: "Department" }],
  rows: ([["Morgan, Alex A.", "10000001", "Campus Dining Operations", "Active"], ["Hernandez, Christopher", "10000042", "Environmental Services", "Active"],
    ["Christopherson, Maximiliano", "10000077", "Telecommunications Administration", "On leave"]] as const).map(([name, eid, department, status]) => ({ id: eid, name, eid, cells: [
    { columnId: "name", value: name }, { columnId: "eid", value: eid }, { columnId: "department", value: department },
    { columnId: "status", value: status, ...(status === "On leave" ? { tone: "attention" as const } : {}) }] })),
  typed: { label: "Enter employee ID", placeholder: "8 digits", pattern: "^\\d{8}$" },
};

export const LONG_PICK = decision("Which Alex Morgan is this run about?", "review", projectDecision("pick-person",
  [action("confirm", { input: { kind: "candidate", table: LONG_PEOPLE } })], { title: "Which Alex Morgan is this run about?", context: "3 UCPath name matches" }));

export const ONE_PICK = decision("Which Alex Morgan is this run about?", "review", projectDecision("pick-person",
  [action("confirm", { input: { kind: "candidate", table: { ...LONG_PEOPLE, rows: LONG_PEOPLE.rows.slice(0, 1) } } })],
  { title: "Which Alex Morgan is this run about?", context: "1 UCPath name matches" }));

const HIRE_MATCHES: CandidateTableWire = {
  title: "UCPath matches",
  columns: [{ id: "name", label: "Name" }, { id: "check", label: "UCPath check" }, { id: "eid", label: "Employee ID" }],
  rows: LONG_PEOPLE.rows.map(({ id, name, eid }) => ({ id, name, eid, cells: [
    { columnId: "name", value: name },
    { columnId: "eid", value: `••••${id.slice(-4)}` },
    { columnId: "check", value: "No Person Org record", tone: "attention" },
  ] })),
};

export const HIRE_REVIEW_CONTEXT = "Legal: Alex Morgan · UCPath: 3 matches, 0 confirmed · Searched: name, DOB";
export const HIRE_REVIEW = decision("Review before writing", "review", projectDecision("review-before-write", [
  { id: "existing-person", label: "Use existing employee", send: { via: "gate-arm", gateNodeId: "review-write", expectedVersion: 3, arm: "existing-person" },
    input: { kind: "candidate", table: HIRE_MATCHES } },
  { id: "new-hire", label: "File as a new hire", send: { via: "gate-arm", gateNodeId: "review-write", expectedVersion: 3, arm: "new-hire" } },
], { context: HIRE_REVIEW_CONTEXT }));

type FoundPresentation = Extract<UcpathFoundPresentation, { state: "found" }>;
type FoundRow = FoundPresentation["rows"][number];
const foundRow = (transactionNumber: string, person: string, employeeId: string, state: Pick<FoundRow, "match" | "detailVerified">): FoundRow => ({
  transactionNumber, person, employeeId, ...state,
  transactionType: state.match === "different" ? "Data Change" : "Termination", effectiveDate: "12/31/2026", submittedAt: "12/21/2026 09:31",
});
export const FOUND_TRANSACTIONS: FoundPresentation = { state: "found", complete: true, authoritative: true, rows: [
  foundRow("T009000001", "Morgan, Alex A.", "10000001", { match: "exact", detailVerified: true }),
  foundRow("T009000002", "Hernandez, Christopher", "10000042", { match: "ambiguous", detailVerified: true }),
  foundRow("T009000003", "Christopherson, Maximiliano", "10000077", { match: "different", detailVerified: true }),
  foundRow("T009000004", "Morgan, Alex A.", "10000001", { match: "ambiguous", detailVerified: false }),
  foundRow("T009000005", "Morgan, Alexandria", "10000002", { match: "different", detailVerified: true }),
] };

type Comparison = NonNullable<LogDecision["comparison"]>;
const comparing = (comparison: Comparison): LogDecision => ({ ...exampleDecision("review-identity"), screenshots: undefined, comparison });
const LONG_COMPARISON: Comparison = [
  { label: "Name", expected: "Maximiliano Alexander Christopherson-Montgomery", observed: "Christopherson-Montgomery, Maximiliano Alexander" },
  { label: "Employee ID", expected: "DEMO-1042", observed: "DEMO-1042" },
  { label: "Department", expected: "Housing, Dining and Hospitality Environmental Services Administration", observed: "Telecommunications Administration" },
  { label: "Preferred name", expected: "", observed: "Max" },
];
const TEN_COMPARISONS: Comparison = ["Name", "Employee ID", "Department", "Job title", "Start date", "End date", "Supervisor", "Work location", "Employment", "Name search"]
  .map((label, index) => ({ label, expected: `Sample value ${String(index + 1)}`, observed: index === 3 ? "Another value" : `Sample value ${String(index + 1)}` }));
const differing = (title: string, spreadsheetDifferences: NonNullable<RunDecisionWire["spreadsheetDifferences"]>): LogDecision => decision(title, "review",
  projectDecision("review-before-write", [
    { id: "continue", label: "Continue anyway", send: { via: "gate-arm", gateNodeId: "reference-field-review", expectedVersion: 3, arm: "continue" } },
    { ...rowAction("cancel-run", "cancel"), label: "Cancel run" },
  ], { title, spreadsheetDifferences }));
const ROSTER_ROW = "Sample reference roster › Spring 2026, row 14";
const SPREADSHEET_DIFFERENCES = {
  "spreadsheet-one-field": differing("Legal name differs from the spreadsheet", [{ source: ROSTER_ROW, rows: [{ label: "Legal name", run: "Alex Morgan", spreadsheet: "Alexis Morgan" }] }]),
  "spreadsheet-several-fields": differing("3 values differ from the spreadsheet", [{ source: ROSTER_ROW, rows: [
    { label: "Legal name", run: "Alex Morgan", spreadsheet: "Alexis Morgan" }, { label: "Start date", run: "09/01/2026", spreadsheet: "08/25/2026" },
    { label: "Department", run: "Campus Services", spreadsheet: "" },
  ] }]),
  "spreadsheet-two-worksheets": differing("2 values differ from the spreadsheet", [{ source: ROSTER_ROW, rows: [{ label: "Legal name", run: "Alex Morgan", spreadsheet: "Alexis Morgan" }] },
    { source: "Sample reference roster › Fall 2026, row 3", rows: [{ label: "Legal name", run: "Alex Morgan", spreadsheet: "Morgan, A." }] }]),
};
export const COMPARISONS = { "long-values": comparing(LONG_COMPARISON), "one-row": comparing(LONG_COMPARISON.slice(1, 2)), "ten-rows": comparing(TEN_COMPARISONS), ...SPREADSHEET_DIFFERENCES };

export const RUN_DECISIONS: Readonly<Record<RunDecisionType, LogDecision>> = {
  "identity-mismatch": exampleDecision("review-identity"),
  "pick-person": exampleDecision("review-candidates"),
  "pick-row": decision("Pick a row", "review", projectDecision("pick-row", [action("confirm", { input: { kind: "candidate", table: PEOPLE } })],
    { context: "Two rows match Alex Morgan in the work-study sheet." })),
  "review-before-write": decision("Review before writing", "review", projectDecision("review-before-write", [
    { id: "approve-write", label: "File the termination", send: { via: "gate-arm", gateNodeId: "review-write", expectedVersion: 3, arm: "approve" } },
    { id: "skip-write", label: "Skip this person", hint: "Files nothing.", send: { via: "gate-arm", gateNodeId: "review-write", expectedVersion: 3, arm: "skip" } },
  ], { context: "Relay will file the termination for DEMO-1042 on 09/26/2026." })),
  "write-parked": exampleDecision("parked"),
  "write-unknown": exampleDecision("parked-kuali"),
  "read-back-failed": exampleDecision("parked-read-back"),
  "failed-retryable": exampleDecision("failure-no-write"),
  "failed-after-write": exampleDecision("failure-committed"),
  "member-failed": decision("Member failed", "failed", projectDecision("member-failed", [action("retry")]), "UCPath could not find Alex Morgan. The other people are unchanged."),
  "correct-value": exampleDecision("employee-not-found"),
  "workbook-row": decision("Pick the row to write", "review", projectDecision("workbook-row", [action("confirm", { input: { kind: "candidate", table: PEOPLE } })],
    { context: "Pick the row the termination date comes from." })),
  "sign-in": decision("Sign in to continue", "held", RunDecisionWireSchema.parse({ type: "sign-in", title: "Sign in to continue", choiceLabel: "Next step", options: [
    { id: "sign-in-again", label: "Sign in again", hint: "Needs Duo.", send: { via: "command", family: "worker-browser", type: "refresh-browser" } },
    { id: "reopen-browser", label: "Reopen browser", send: { via: "command", family: "worker-browser", type: "reopen-browser" } },
  ] }), "UCPath signed this browser out."),
  paused: decision("Run paused", "held", projectDecision("paused", [rowAction("resume", "resume"), rowAction("cancel-run", "cancel")])),
  stalled: decision("Run interrupted", "held", projectDecision("stalled", [])),
  refused: decision("Request refused", "failed", RunDecisionWireSchema.parse({ type: "refused", title: "Request refused", options: [] }),
    "The run changed before Relay could send this. Reload and try again."),
  cancelling: decision("Cancelling", "recorded", projectDecision("cancelling", []), "Relay stops after the current step."),
};

export function decisionSteps(entryId: string, value: LogDecision): readonly LogStep[] {
  const entry: LogEntry = { id: entryId, kind: "decision", time: "09:32:39", decision: value };
  return [...separationLogs.slice(0, 6), { id: "run-decision", time: "09:32:39", title: "Run decision", header: false, entries: [entry] }];
}

export const INTERRUPTED_STEPS: readonly LogStep[] = [...separationLogs.slice(0, 6), ...runDecisionStep(RUN_DECISIONS.stalled.served, "09:32:39")];

export function exampleScenario(id: string) {
  const scenario = decisionScenarios.find(candidate => candidate.id === id);
  if (scenario === undefined) throw new Error(`log decision scenario ${id} is missing`);
  return scenario;
}

export function captureImage(width: number, height: number, label: string): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${String(width)}" height="${String(height)}"><rect width="100%" height="100%" fill="#eef1f6"/><rect x="24" y="24" width="${String(width - 48)}" height="56" fill="#cdd5e3"/><text x="40" y="60" font-family="sans-serif" font-size="20" fill="#273244">${label}</text></svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

export function captureOf(kind: LogScreenshot["kind"], label: string, height = 300, src = captureImage(850, height, label)): LogScreenshot {
  return { src, alt: `${label} for Alex Morgan`, label, time: "09:31:17", system: "UCPath", width: 850, height, ...(kind === undefined ? {} : { kind }) };
}

export function captureStep(shot: LogScreenshot): LogStep {
  return { id: "capture", time: "09:31:17", title: "Search employee name", system: "UCPath", entries: [{ id: "capture-entry", kind: "fields", title: "Matching employees",
    fields: [{ id: "capture-field", time: "09:31:17", kind: "read", label: "Employee", value: "Morgan, Alex · DEMO-1042" }], screenshots: [shot] }] };
}

const FIELDS: readonly ReviewField[] = [
  { key: "name", label: "Employee name", value: "Example, Avery", section: "Employee" },
  { key: "eid", label: "Employee ID", value: "12345678", section: "Employee" },
  { key: "contactName", label: "Contact name", value: "Example, Robin", section: "Emergency Information" },
  { key: "relationship", label: "Relationship", value: "Parent", kind: "relationship", section: "Emergency Information" },
];
const UNREAD_FIELDS = FIELDS.map(field => field.key === "relationship" ? { ...field, value: "", problem: "Needs review" } : field);
const PAGE: ReviewSourcePage = { page: 1, imageUrl: captureImage(612, 792, "Scanned form, page 1"), label: "Page 1" };

function reviewCard(name: string, record: Partial<ReviewRecordView>, disposition?: { label: string; tone: "success" | "neutral" }) {
  return { name, pages: [PAGE], ...(disposition === undefined ? {} : { disposition }),
    record: { id: `record-${name}`, page: 1, kind: "emergency-contact", fields: FIELDS, selected: true, warnings: [], ...record } satisfies ReviewRecordView };
}

function reviewAddressCard(mode: "same-as-employee" | "explicit", state?: "conflict" | "repair") {
  const page = ocrReviewPageFixture();
  const record = page.ocr?.revision.records[0];
  if (record === undefined) throw new Error("Missing address story record");
  const formAddress = mode === "same-as-employee" ? "employee" : "contact";
  Object.assign(record, correctedOcrRecord(page, record.recordId, {
    "employee.employeeId": "10800000", [`${formAddress}.address1`]: "1 Example Street",
    [`${formAddress}.city`]: "Example City", [`${formAddress}.state`]: "CA", [`${formAddress}.postalCode`]: "92093",
    "contactAddress.kind": mode, "contactAddress.fields.address2": "Unit 2", "contactAddress.fields.country": "United States",
  }));
  if (state !== undefined) Object.assign(record, correctedOcrRecord(page, record.recordId, { "contact.address1": "2 Example Street" }));
  const drafts = state === "repair" ? { [record.recordId]: { "contactAddress.fields.address1": "2 Example Street" } } : {};
  const [card] = ocrReviewCards(page, () => PAGE.imageUrl, drafts);
  return { ...card, approvalError: contactSelectionBlockers([record]).get(record.recordId) };
}

export const REVIEW_CARDS = {
  "employee-address": [reviewAddressCard("same-as-employee")],
  "separate-address": [reviewAddressCard("explicit")],
  "address-conflict": [reviewAddressCard("explicit", "conflict")],
  "address-repair": [reviewAddressCard("explicit", "repair")],
  ready: [reviewCard("Example, Avery", {})],
  unconfirmed: [reviewCard("Example, Avery", { unconfirmed: "Several UCPath matches", blockers: ["Several UCPath matches"] })],
  "needs-review": [reviewCard("Example, Avery", { blockers: ["Relationship needs review"], fields: UNREAD_FIELDS })],
  several: [
    reviewCard("Example, Avery", {}),
    reviewCard("Sample, Jordan", { blockers: ["Relationship needs review"], fields: UNREAD_FIELDS }),
    reviewCard("Montgomery-Rivera Example, Alexandria Guadalupe", { selected: false }),
  ],
  "no-page": [{ ...reviewCard("Example, Avery", {}), pages: [] }],
  approved: [reviewCard("Example, Avery", {}, { label: "Approved", tone: "success" })],
  empty: [],
} satisfies Record<string, RecordReviewProps["cards"]>;

const inlined = (shot: LogScreenshot): LogScreenshot => shot.src.startsWith("/logs-preview/") ? { ...shot, src: captureImage(shot.width, shot.height, shot.label ?? shot.alt) } : shot;
const inlineEntry = (entry: LogEntry): LogEntry => {
  if (entry.kind === "decision") return entry.decision.screenshots === undefined ? entry : { ...entry, decision: { ...entry.decision, screenshots: entry.decision.screenshots.map(inlined) } };
  if (entry.kind === "note" || entry.screenshots === undefined) return entry;
  return { ...entry, screenshots: entry.screenshots.map(inlined) };
};

export const withInlineCaptures = (steps: readonly LogStep[]): readonly LogStep[] => steps.map(step => ({ ...step, entries: step.entries.map(inlineEntry) }));
