import { DailyRecordsWireSchema, type DailyRecordsQuery } from "../../../../src/models/dashboard/daily-records.js";
import { WorkflowIdSchema } from "../../../../src/rules/identity/ids.js";
import { RECORD_DIGEST, RECORD_RUN } from "./daily-records-fixture.js";

const LOOKUP = WorkflowIdSchema.parse("person-lookup");
const SEPARATIONS = WorkflowIdSchema.parse("separations");
const WORK_STUDY = WorkflowIdSchema.parse("work-study");
const WORKFLOWS = [
  { workflowId: LOOKUP, label: "Person Lookup" },
  { workflowId: SEPARATIONS, label: "Separations" },
  { workflowId: WORK_STUDY, label: "Work-Study" },
];

const PEOPLE = [
  { name: "Sample Avery Lin", workflow: SEPARATIONS, time: "17:14", outcome: "verified-submission", job: { kind: "employment-record-number", number: "0" } },
  { name: "Sample Avery Lin", workflow: SEPARATIONS, time: "16:52", outcome: "failed", job: { kind: "employment-record-number", number: "0" } },
  { name: "Sample José Ortega", workflow: WORK_STUDY, time: "16:40", outcome: "completed", job: { kind: "position-number", number: "40001234" } },
  { name: "Sample Morgan Reyes", workflow: LOOKUP, time: "16:31", outcome: "completed", job: null },
  { name: "Sample Jordan Pike", workflow: LOOKUP, time: "16:31", outcome: "completed", job: null },
  { name: "Sample Casey Avery", workflow: LOOKUP, time: "16:30", outcome: "pending", job: null },
  { name: "Sample Robin Tate", workflow: WORK_STUDY, time: "15:58", outcome: "unknown", job: { kind: "position-number", number: "40005678" } },
  { name: null, workflow: LOOKUP, time: "15:20", outcome: "failed", job: null },
];

const plain = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

function personRow({ name, workflow, time, outcome, job }: (typeof PEOPLE)[number], index: number, day: string) {
  const suffix = String(index).padStart(12, "0");
  const queuedAt = `${day}T${time}:00.000Z`;
  return {
    id: `person-${index}`, workflowId: workflow, day, runId: RECORD_RUN, parentRunId: null,
    itemId: `00000000-0000-4000-8000-${suffix}`, attempt: 1,
    person: name === null ? null : { key: PEOPLE.findIndex(person => person.name === name).toString(16).padStart(64, "0"), label: name },
    job, document: null, outcome, action: null, queuedAt, finishedAt: outcome === "pending" ? null : queuedAt,
    link: { runId: RECORD_RUN, section: "logs" },
  };
}

export function peopleRecordsFixture({ month, offset = 0, selectionDigest: _digest, search, ...selection }: DailyRecordsQuery) {
  const words = plain(search ?? "").split(/\s+/u).filter(Boolean);
  const rows = PEOPLE.map((person, index) => personRow(person, index, selection.to))
    .filter(row => words.every(word => plain(row.person?.label ?? "").includes(word)))
    .filter(row => selection.workflow === undefined || row.workflowId === selection.workflow)
    .filter(row => selection.workflowIds === undefined || selection.workflowIds.includes(row.workflowId))
    .filter(row => selection.outcome === undefined || row.outcome === selection.outcome)
    .filter(row => selection.outcomes === undefined || selection.outcomes.some(outcome => outcome === row.outcome));
  if (selection.sort?.startsWith("person-")) {
    const direction = selection.sort === "person-asc" ? 1 : -1;
    rows.sort((a, b) => direction * (a.person?.label ?? "Unidentified").localeCompare(b.person?.label ?? "Unidentified"));
  }
  const identified = rows.filter(row => row.person !== null);
  return DailyRecordsWireSchema.parse({
    schemaVersion: 1, today: "2026-12-21", month, coverage: { firstDay: "2026-12-01", lastDay: "2026-12-21" },
    workflows: WORKFLOWS.map(workflow => ({ ...workflow, days: [{ day: selection.to, records: 1 }] })),
    selection, selectionDigest: RECORD_DIGEST, offset, nextOffset: null, rows,
    totals: { records: rows.length, distinctPeople: new Set(identified.map(row => row.person?.key)).size, identified: identified.length,
      unidentified: rows.length - identified.length, restricted: 0, olderFormat: 0, notVerified: 0 },
  });
}
