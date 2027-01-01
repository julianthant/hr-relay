import { projectRunLogs } from "../../../../src/dashboard/state/run-log-adapter.js";
import { WorkflowExplorerWireSchema } from "../../../../src/models/dashboard/explorer.js";
import { RunDetailSectionResponseSchema, RunDetailWireSchema } from "../../../../src/models/dashboard/run-detail.js";
import { ONBOARDING_ROSTER_GATE_ID } from "../../../../src/models/workflows/onboarding/roster.js";
import wireJson from "./explorer-story-wire.json" with { type: "json" };
import { ROSTER_A, ROSTER_B, servedRosterConflict } from "./roster-conflict-choice.js";

const EMAIL = "casey.hire@example.test";
const SHEET = "Hires";
const LONG_WORKBOOK = "Onboarding_hires_academic_personnel_2026";
const WAITING_SINCE = "2026-01-01T09:31:03.000Z";
const GATE_RECORD_ID = "40000000-0000-4000-8000-000000000004";
const GATE_LABEL = "Choose roster row";
const REFERENCE_STAGE = "reference-check";

const ROWS = [
  { ...ROSTER_A, label: `${LONG_WORKBOOK} · ${SHEET} · Row 12`, legalName: "Casey", livedName: "Cas" },
  { ...ROSTER_B, label: `Roster B · ${SHEET} · Row 8`, legalName: "Kasey", livedName: "Cas" },
];
const SHARED_NUMBER_ROWS = [ROWS[0], { ...ROWS[1], label: `Roster B · ${SHEET} · Row 12`, rowNumber: 12 }];
const SEVERAL_DIFFERENCES_ROWS = [ROWS[0], { ...ROWS[1], livedName: "Kas", eid: "10800001" }];
const FOUR_ROWS = [...ROWS,
  { ...ROSTER_B, digest: "c".repeat(64), label: `Roster C · ${SHEET} · Row 21`, rowNumber: 21, legalName: "Casey", livedName: "Case" },
  { ...ROSTER_B, digest: "d".repeat(64), label: `Roster D · ${SHEET} · Row 3`, rowNumber: 3, legalName: "Casie", livedName: "Cas" },
];

function onboardingStages() {
  const workflow = WorkflowExplorerWireSchema.parse(wireJson).workflows.find(({ id }) => String(id) === "onboarding");
  if (workflow === undefined) throw new Error("The Explorer story wire has no Onboarding workflow");
  const labels = new Map(workflow.nodes.map(({ id, label }) => [String(id), label]));
  const stateOf = (nodeId: string) => nodeId === ONBOARDING_ROSTER_GATE_ID ? "blocked" : "pending";
  return workflow.timeline.filter(({ key }) => String(key) !== REFERENCE_STAGE).map(({ key, label, system, nodes }) => ({
    key, label, ...(system === undefined ? {} : { system }),
    state: nodes.some(id => stateOf(id) === "blocked") ? "blocked" : "pending",
    members: nodes.map(id => ({ nodeId: id, categoryKey: key, label: labels.get(id), state: stateOf(id) })),
  }));
}

function waitingRun(rows: typeof ROWS) {
  const { choice, resolution: { target } } = servedRosterConflict(rows, { email: EMAIL, sheet: SHEET });
  const { native } = choice;
  const { runId, attempt, traceId } = native;
  const steps = onboardingStages();
  const nodeId = ONBOARDING_ROSTER_GATE_ID;
  const categoryKey = steps.find(({ state }) => state === "blocked")?.key;
  const detail = RunDetailWireSchema.parse({ runId, rowRevision: target.expectedVersion, panelKind: "run",
    header: { runId, workflowId: "onboarding", traceId, title: EMAIL, status: "awaiting-approval", attempt },
    timeline: { steps, events: [{ native: { ...native, nodeId }, categoryKey, noteId: native.eventId, sequence: 0, at: WAITING_SINCE,
      label: GATE_LABEL, state: "blocked", notRun: { state: "absent", reason: "This gate was reached" } }] },
    gate: { state: "open", gateId: GATE_RECORD_ID, nodeId, label: GATE_LABEL, openedAt: WAITING_SINCE, revision: 1 },
    outcome: { state: "absent", reason: "Not complete" }, context: { dataFacts: 0, evidenceFacts: 0, attempts: attempt },
    captures: { state: "absent", reason: "No captures" }, availableSections: ["logs", "workbook-writes"] });
  const logs = RunDetailSectionResponseSchema.parse({ section: "logs",
    payload: { runId, notes: [], rows: [], nextCursor: { state: "absent", reason: "end-of-page" } } });
  if (logs.section !== "logs") throw new Error("The roster story needs a Logs section");
  const workbooks = RunDetailSectionResponseSchema.parse({ section: "workbook-writes", payload: { runId, operations: [], referenceChoices: [choice] } });
  return projectRunLogs({ detail, logs: logs.payload, sections: [workbooks], unavailableEvidence: [] }, { artifactUrl: () => "unused" });
}

export const ROSTER_CONFLICT_RUN = { name: EMAIL, ...waitingRun(ROWS) };
export const ROSTER_SHARED_NUMBER_RUN = { name: EMAIL, ...waitingRun(SHARED_NUMBER_ROWS) };
export const ROSTER_SEVERAL_DIFFERENCES_RUN = { name: EMAIL, ...waitingRun(SEVERAL_DIFFERENCES_ROWS) };
export const ROSTER_FOUR_ROWS_RUN = { name: EMAIL, ...waitingRun(FOUR_ROWS) };
