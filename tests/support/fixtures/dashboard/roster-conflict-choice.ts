import { projectDecision } from "../../../../src/backend/runs/decisions/project-decision.js";
import { ActionDescriptorWireSchema } from "../../../../src/models/dashboard/actions.js";
import type { RunDecisionWire } from "../../../../src/models/dashboard/run-decision.js";
import { RunWorkbookWritesWireSchema } from "../../../../src/models/dashboard/run-detail.js";
import { ONBOARDING_ROSTER_FIELDS, ONBOARDING_ROSTER_GATE_ID, ONBOARDING_ROSTER_TYPE_ID } from "../../../../src/models/workflows/onboarding/roster.js";

const RUN_ID = "10000000-0000-4000-8000-000000000001";
const LIBRARY_ID = "20000000-0000-4000-8000-000000000002";
const EVENT_ID = "30000000-0000-4000-8000-000000000003";
const SAVED = { email: "sample.hire@example.test", sheet: "People" };

type RosterRow = Readonly<{ digest: string; version: number; rowId: string; label: string; rowNumber?: number;
  legalName: string; livedName?: string; eid?: string; transactionNumber?: string }>;
export const ROSTER_A: RosterRow = { digest: "a".repeat(64), version: 3, rowId: "person", label: '"Roster A" · People · Row 12', rowNumber: 12,
  legalName: "Sample hire, first spelling", livedName: "Sample lived name" };
export const ROSTER_B: RosterRow = { ...ROSTER_A, digest: "b".repeat(64), version: 7, label: '"Roster B" · People · Row 8', rowNumber: 8, legalName: "Sample hire, second spelling" };

const rosterPicks = (rows: readonly RosterRow[], email: string) => rows.map(({ digest, version, rowId, label, rowNumber, legalName, livedName, eid, transactionNumber }) => {
  const values = { email, fullName: legalName, livedName, eid, transactionNumber };
  return { sheetId: "people", rowId, label, rowNumber, referenceDigest: digest, workbookVersion: version,
    values: ONBOARDING_ROSTER_FIELDS.map(fieldId => ({ fieldId, value: values[fieldId] ?? null })) };
});
const rosterAction = (target: Readonly<Record<string, unknown>>) => ActionDescriptorWireSchema.parse({ kind: "command", command: "resolve-workbook-reference-row",
  key: "resolve-workbook-reference-row", label: "Choose a roster row", intent: "primary", placement: ["review"], expectedVersion: 4, referenceTarget: target });
type Decide = (title: string, action: ReturnType<typeof rosterAction>, picks: ReturnType<typeof rosterPicks>) => RunDecisionWire;

export function rosterConflictChoice(decide: Decide, rows: readonly RosterRow[] = [ROSTER_A, ROSTER_B], typeId: string = ONBOARDING_ROSTER_TYPE_ID, { email, sheet } = SAVED) {
  const base = { libraryId: LIBRARY_ID, typeId, referenceDigest: ROSTER_A.digest, key: email };
  const target = { ...base, runId: RUN_ID, expectedVersion: 4, workbookVersion: 3, gateId: ONBOARDING_ROSTER_GATE_ID };
  const picks = rosterPicks(rows, email);
  const action = rosterAction(target);
  const choice = RunWorkbookWritesWireSchema.parse({ runId: RUN_ID, operations: [], referenceChoices: [{ ...base, reason: "row-ambiguous",
    native: { eventId: EVENT_ID, order: 10, runId: RUN_ID, attempt: 1, traceId: "onb-120000-0001", spanPath: "onb-120000-0001" },
    resolution: { state: "available", target, action, candidates: picks.map(({ rowNumber: _rowNumber, ...candidate }) => candidate),
      decision: decide(sheet, action, picks) } }] }).referenceChoices?.[0];
  if (choice?.resolution.state !== "available") throw new Error("roster choice fixture invalid");
  return { choice, resolution: choice.resolution };
}

const COLUMNS = [["row", "Row"], ["email", "Email"], ["fullName", "Legal name"], ["livedName", "Lived name"], ["eid", "Employee ID"], ["transactionNumber", "Transaction Number"]]
  .map(([id, label]) => ({ id, label }));

const TYPED = { label: "Enter row number", placeholder: "Row number", pattern: "^[1-9]\\d*$" };
const numbered = (picks: ReturnType<typeof rosterPicks>) => picks.every(({ rowNumber }, index) =>
  rowNumber !== undefined && picks.findIndex(pick => pick.rowNumber === rowNumber) === index);

const serve: Decide = (title, action, picks) => projectDecision("pick-row", [{ id: "confirm", send: { via: "action", actionKey: action.key },
  input: { kind: "candidate", table: { title, columns: COLUMNS,
    rows: picks.map(({ referenceDigest, sheetId, rowId, label, rowNumber, values }) => ({ id: `${referenceDigest}/${sheetId}/${rowId}`, name: label, sheetId, rowId,
      ...(rowNumber === undefined ? {} : { rowNumber }),
      cells: [{ columnId: "row", value: label }, ...values.map(({ fieldId, value }) => ({ columnId: fieldId, value: value ?? "" }))] })),
    ...(numbered(picks) ? { typed: TYPED } : {}) } } }],
  { title: "Which row should Relay use?", context: `${String(picks.length)} rows match this person.` });

export const servedRosterConflict = (rows?: readonly RosterRow[], saved?: typeof SAVED) => rosterConflictChoice(serve, rows, undefined, saved);
