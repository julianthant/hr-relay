import { expect, it } from "vitest";
import { demoPeople } from "../../../scripts/seeds/everyday-runs.js";
import { demoRunInput } from "../../../scripts/seeds/everyday.js";
import { observedEvents, refuseMissingOutput, sampleTaskOutputs } from "../../../scripts/seeds/task-outputs.js";
import { planCopySeed } from "../../../scripts/profiles/seed-copy.js";
import { dataOriginViewsOf } from "../../../src/backend/app/composition/dashboard/run-detail-descriptors.js";
import { WORKFLOW_MODULES, workflowQueueCapabilities } from "../../../src/backend/app/registries/workflow-registry.js";
import { projectObservedOperatorFields } from "../../../src/backend/runs/queries/run-log-rows.js";
import { COPY_HISTORY_SEED_BUILD } from "../../../src/backend/storage/sqlite/isolated-history-store.js";
import { CANONICAL_FIELDS } from "../../../src/models/fields/registry.js";
import { UcpathSearchTransactions } from "../../../src/models/systems/ucpath/search-transactions.js";
import { descriptorRuntimeNodes } from "../../../src/workflow-kit/workflow.js";

const seed = { existing: [], modules: WORKFLOW_MODULES, capabilities: workflowQueueCapabilities,
  profileId: "11111111-1111-4111-8111-111111111111", buildId: COPY_HISTORY_SEED_BUILD, inputFor: demoRunInput };
const people = new Map<string, Readonly<{ name: string; eid: string; email: string }>>(
  demoPeople.map(([name, , email], index) => [name, { name, eid: String(10_000_001 + index), email }]));

function personOf(name: string | undefined) {
  const person = people.get(name ?? "");
  if (person === undefined) throw new Error(`sample person missing: ${String(name)}`);
  return person;
}

const planOn = (now: string) => {
  const copy = planCopySeed({ ...seed, now: new Date(now) });
  return { ...copy, runs: copy.runs.map(row => ({ ...row,
    observed: sampleTaskOutputs(row, personOf(row.run.displayName)).flatMap(read => observedEvents(row, read)) })) };
};
const plan = planOn("2026-11-24T20:00:00.000Z");
type SeedRow = (typeof plan.runs)[number];

const rowsOf = (workflow: string, source = plan) => source.runs.filter(row => row.workflow.id === workflow);
const observedOf = (row: SeedRow) => row.observed.flatMap(event => event.t === "data.observed" ? [event] : []);

function valuesOf(row: SeedRow, nodeId: string): Record<string, unknown> {
  return Object.fromEntries(observedOf(row).filter(event => event.nodeId === nodeId).flatMap(event => event.points)
    .flatMap(point => point.values).map(value => [value.key, "value" in value ? value.value : value.state]));
}

function observedRows(workflow: string, nodeId: string) {
  const rows = rowsOf(workflow).map(row => ({ row, values: valuesOf(row, nodeId) })).filter(({ values }) => Object.keys(values).length > 0);
  expect(rows.length).toBeGreaterThan(0);
  return rows;
}

function shownIn(workflow: string, nodeId: string) {
  const shown = rowsOf(workflow).flatMap(row => {
    const origin = dataOriginViewsOf({ descriptor: row.workflow }).find(view => view.nodeId === nodeId);
    return observedOf(row).filter(event => event.nodeId === nodeId).map(event =>
      Object.fromEntries(projectObservedOperatorFields(event, origin?.operatorFields).map(({ label, value }) => [label, value])));
  });
  expect(shown.length).toBeGreaterThan(0);
  return shown;
}

it.each([
  ["ucpath-transaction-lookup", "search-transactions", { "Search result": "Matches found", "Transaction number": "T1234567", "Approval status": "Pending", Action: "TER" }],
  ["person-lookup", "active-status", { "Employment status": "Active", CRM: "Found", UCPath: "Found" }],
  ["separations", "department-option", { "Kuali department option": "000412 - Housing/Dining/Hospitality" }],
  ["onboarding", "hire-subject", { "Hire match": "Existing person", "Matched by": "Name, date of birth and SSN; no review needed" }],
  ["work-study", "transaction-plan", { "Effective date": "08/03/2026", "Position change reason": "JRL", "Position pool": "F" }],
  ["oath-signature", "signature-profile", { "Employee ID": "10000001" }],
  ["onbase-lookup", "lookup", { Outcome: "present", "Matching documents": "1" }],
  ["ucpath-check", "job-row", { "Lookup result": "Found", "Job status": "Active", "Termination date": "None" }],
])("shows %s's %s fields in Logs", (workflow, nodeId, expected) => {
  for (const shown of shownIn(workflow, nodeId)) expect(shown).toMatchObject(expected);
});

it("shows the transaction a Smart HR search matched and no reason it could not be read", () => {
  for (const { values } of observedRows("ucpath-transaction-lookup", "search-transactions")) {
    expect(values).toMatchObject({ state: "matched", emplId: "10000001", rows: [
      { transactionId: "T1234567", approvalStatus: "Pending", action: "TER", startDate: expect.stringMatching(/^\d{2}\/\d{2}\/2026$/u) }] });
    expect(values).not.toHaveProperty("reason");
    expect(values).not.toHaveProperty("checkInUcpath");
  }
  const example = { ...UcpathSearchTransactions.example, reason: "unreadable", checkInUcpath: true };
  expect(UcpathSearchTransactions.output.safeParse(example).success).toBe(false);
});

const declared = WORKFLOW_MODULES.flatMap(({ descriptor }) => {
  const nodes = new Set(descriptor.timeline.flatMap(group => (group.operatorFields ?? []).flatMap(field =>
    field.sources.flatMap(source => source.kind === "output" ? [source.nodeId] : []))));
  return rowsOf(descriptor.id).length === 0 || nodes.size === 0 ? [] : [{ workflow: descriptor.id, nodes }];
});

it.each(declared)("records what every finished $workflow action with operator fields read", ({ workflow, nodes }) => {
  for (const row of rowsOf(workflow)) {
    const observed = new Set(observedOf(row).map(event => event.spanPath));
    for (const node of descriptorRuntimeNodes(row.workflow)) {
      if (node.kind !== "task" || !nodes.has(node.id) || node.id.startsWith("reference-fields-")) continue;
      const span = row.events.find(event => event.t === "span.started" && event.kind === "task" && event.spanPath.endsWith(`/${node.id}#1.1`));
      const finished = row.events.some(event => event.t === "span.ended" && event.spanPath === span?.spanPath && event.outcome === "done");
      if (finished && span !== undefined) expect([node.id, observed.has(span.spanPath)]).toEqual([node.id, true]);
    }
  }
});

it("reads one person from every Person Lookup source", () => {
  for (const { row, values } of observedRows("person-lookup", "active-status")) {
    const name = row.run.displayName, search = valuesOf(row, "searching");
    expect(values).toMatchObject({ state: "active", "details.name": name, "details.eid": search["selection.selected.emplId"] });
    expect(search).toMatchObject({ results: [{ name, emplId: values["details.eid"] }], "selection.selected.name": name });
    expect(valuesOf(row, "cross-verify")).toMatchObject({ state: "checked", records: [{ name, emplId: values["details.eid"] }] });
  }
});

it.each([
  ["work-study", "transaction-plan", { emplId: "10000001", effectiveDate: "08/03/2026", positionPool: "F" }],
  ["ucpath-check", "job-row", { state: "found", jobStatus: "active", terminationDate: "None" }],
  ["onbase-lookup", "lookup", { state: "present", comparisonMode: "document-presence" }],
  ["onboarding", "hire-subject", { state: "existing-person" }],
  ["onboarding", "i9-lookup", { state: "not-required", subjectState: "existing-person" }],
  ["separations", "termination-type", { terminationType: "Graduated/No longer a Student", classification: "involuntary" }],
])("records what a %s sample's %s action decides from its own input", (workflow, nodeId, expected) => {
  for (const { values } of observedRows(workflow, nodeId)) expect(values).toMatchObject(expected);
});

it("dates a Separations sample from the day it ran", () => {
  const datesOn = (now: string) => rowsOf("separations", planOn(now)).map(row => valuesOf(row, "dates")).filter(values => Object.keys(values).length > 0);
  const november = datesOn("2026-11-24T20:00:00.000Z"), december = datesOn("2026-12-24T20:00:00.000Z");
  expect(november.length).toBeGreaterThan(0);
  expect(new Set(november.map(values => values["separationDate"])).size).toBeGreaterThan(1);
  expect(december.map(values => values["separationDate"])).not.toEqual(november.map(values => values["separationDate"]));
  expect(JSON.stringify([november, december])).not.toContain("09/01/2026");
});

it("keeps the protected Separations subject out of every observed value", () => {
  for (const row of rowsOf("separations")) expect(JSON.stringify(observedOf(row))).not.toContain("Synthetic Timekeeper");
});

it("keeps the hire's SSN out of every observed Onboarding value and still settles the person by it", () => {
  const [ssn = ""] = CANONICAL_FIELDS.ssn.examples;
  expect(ssn).toMatch(/^\d{9}$/u);
  for (const row of rowsOf("onboarding")) expect(JSON.stringify(observedOf(row)).replaceAll("-", "")).not.toContain(ssn);
  for (const { values } of observedRows("onboarding", "hire-subject")) expect(values).toMatchObject({ matchedBy: "name-dob-ssn" });
});

it("refuses a finished action whose operator field has no sample output", () => {
  const [lookup] = rowsOf("ucpath-transaction-lookup"), [separation] = rowsOf("separations");
  if (lookup === undefined || separation === undefined) throw new Error("sample runs missing");
  expect(() => { refuseMissingOutput(lookup.workflow, "search-transactions"); })
    .toThrow(/^sample-task-output-missing: ucpath-transaction-lookup search-transactions shows /u);
  expect(() => { refuseMissingOutput(separation.workflow, "name-search"); }).not.toThrow();
});
