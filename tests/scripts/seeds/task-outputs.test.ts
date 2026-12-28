import { expect, it } from "vitest";
import { z } from "zod";
import { demoPeople, demoPlan } from "../../../scripts/seeds/everyday-runs.js";
import { demoRunInput } from "../../../scripts/seeds/everyday-inputs.js";
import { refuseMissingOutput, sampleTaskOutputs } from "../../../scripts/seeds/task-outputs.js";
import { planCopySeed } from "../../../scripts/profiles/seed-copy.js";
import { dataOriginViewsOf } from "../../../src/backend/app/composition/dashboard/run-detail-descriptors.js";
import { WORKFLOW_MODULES, workflowQueueCapabilities } from "../../../src/backend/app/registries/workflow-registry.js";
import { projectObservedOperatorFields } from "../../../src/backend/runs/queries/run-log-rows.js";
import { COPY_HISTORY_SEED_BUILD } from "../../../src/backend/storage/sqlite/isolated-history-store.js";
import { CANONICAL_FIELDS } from "../../../src/models/fields/registry.js";
import { UcpathSearchTransactions } from "../../../src/models/systems/ucpath/search-transactions.js";
import { OnboardingCanonicalValueSchema } from "../../../src/models/workflows/onboarding/input.js";
import { ProtectedInputBindingSchema, retainedRunProtectedBindings } from "../../../src/models/write-safety/protected-input.js";
import { descriptorRuntimeNodes } from "../../../src/workflow-kit/workflow.js";

const seed = { existing: [], modules: WORKFLOW_MODULES, capabilities: workflowQueueCapabilities,
  profileId: "11111111-1111-4111-8111-111111111111", buildId: COPY_HISTORY_SEED_BUILD, inputFor: demoRunInput };
const people = new Map<string, Readonly<{ name: string; eid: string; email: string }>>(
  demoPeople.map(([name, eid, email]) => [name, { name, eid, email }]));

function personOf(name: string | undefined) {
  const person = people.get(name ?? "");
  if (person === undefined) throw new Error(`sample person missing: ${String(name)}`);
  return person;
}

const planOn = (now: string) => demoPlan(planCopySeed({ ...seed, now: new Date(now) }));
const plan = planOn("2026-11-24T20:00:00.000Z");
type SeedRow = (typeof plan.runs)[number];

const rowsOf = (workflow: string, source = plan) => source.runs.filter(row => row.workflow.id === workflow);
const observedOf = (row: SeedRow) => row.events.flatMap(event => event.t === "data.observed" ? [event] : []);

const personIn = (row: SeedRow) => personOf(row.run.displayName);
const outputsOf = (row: SeedRow) => sampleTaskOutputs(row, personIn(row));
const usDate = (day: unknown) => z.iso.date().parse(day).replace(/^(\d{4})-(\d{2})-(\d{2})$/u, "$2/$3/$1");

function requested(row: SeedRow, name: string): unknown {
  const value = row.run.input.parsed.value;
  return value !== null && typeof value === "object" ? Reflect.get(value, name) : undefined;
}

function outputRows(workflow: string, nodeId: string) {
  const rows = rowsOf(workflow).flatMap(row => outputsOf(row).filter(read => read.nodeId === nodeId).map(({ output }) => ({ row, output })));
  expect(rows.length).toBeGreaterThan(0);
  return rows;
}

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
    return observedOf(row).filter(event => event.nodeId === nodeId).map(event => ({ row,
      fields: Object.fromEntries(projectObservedOperatorFields(event, origin?.operatorFields).map(({ label, value }) => [label, value])) }));
  });
  expect(shown.length).toBeGreaterThan(0);
  return shown;
}

type RowFields = readonly [workflow: string, nodeId: string, expected: (row: SeedRow) => Record<string, unknown>];
const pageMode = (row: SeedRow) => requested(row, "pageSha256") === undefined
  ? { state: "present", comparisonMode: "document-presence" } : { state: "exact-page-present", comparisonMode: "exact-page" };

const shownFields: readonly RowFields[] = [
  ["ucpath-transaction-lookup", "search-transactions", row => ({ "Search result": "Matches found",
    "Transaction number": requested(row, "transactionNumber") ?? "T1234567", "Approval status": "Pending", Action: "TER" })],
  ["person-lookup", "searching", row => ({ "Employee ID": personIn(row).eid, Name: personIn(row).name })],
  ["person-lookup", "active-status", () => ({ "Employment status": "Active", CRM: "Found", UCPath: "Found" })],
  ["separations", "department-option", () => ({ "Kuali department option": "000412 - Housing/Dining/Hospitality" })],
  ["onboarding", "hire-subject", () => ({ "Hire match": "Existing person", "Matched by": "Name, date of birth and SSN; no review needed" })],
  ["work-study", "transaction-plan", row => ({ "Effective date": usDate(requested(row, "effectiveDate")), "Position change reason": "JRL", "Position pool": "F" })],
  ["oath-signature", "signature-profile", row => ({ "Employee ID": requested(row, "emplId") })],
  ["onbase-lookup", "lookup", row => ({ Outcome: pageMode(row).state, "Comparison mode": pageMode(row).comparisonMode, "Matching documents": "1" })],
  ["ucpath-check", "job-row", () => ({ "Lookup result": "Found", "Job status": "Active", "Termination date": "None" })],
  ["ucpath-check", "read-transaction", () => ({ "Lookup result": "Saved", "Transaction status": "Pending",
    "Saved date (Requested)": expect.stringMatching(/^\d{2}\/\d{2}\/\d{2} 9:12:34\.123456AM$/u) })],
];

it.each(shownFields)("shows %s's %s fields in Logs", (workflow, nodeId, expected) => {
  for (const { row, fields } of shownIn(workflow, nodeId)) expect(fields).toMatchObject(expected(row));
});

it("shows the transaction a Smart HR search matched and no reason it could not be read", () => {
  for (const { row, values } of observedRows("ucpath-transaction-lookup", "search-transactions")) {
    const transactionNumber = requested(row, "transactionNumber");
    expect(values).toMatchObject({ state: "matched", emplId: requested(row, "emplId"), rows: [
      { transactionId: transactionNumber ?? "T1234567", approvalStatus: "Pending", action: "TER" }] });
    const [matched] = z.array(z.object({ startDate: z.string() })).length(1).parse(values["rows"]);
    expect(matched?.startDate).toMatch(/^\d{2}\/\d{2}\/2026$/u);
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

const decided: readonly RowFields[] = [
  ["work-study", "transaction-plan", row => ({ emplId: requested(row, "emplId"), effectiveDate: usDate(requested(row, "effectiveDate")), positionPool: "F" })],
  ["ucpath-check", "job-row", () => ({ state: "found", jobStatus: "active", terminationDate: "None" })],
  ["ucpath-check", "read-transaction", () => ({ state: "saved", status: "Pending" })],
  ["onbase-lookup", "lookup", pageMode],
  ["onboarding", "hire-subject", () => ({ state: "existing-person" })],
  ["onboarding", "i9-lookup", () => ({ state: "not-required", subjectState: "existing-person" })],
  ["separations", "termination-type", () => ({ terminationType: "Graduated/No longer a Student", classification: "involuntary" })],
];

it.each(decided)("records what a %s sample's %s action decides from its own input", (workflow, nodeId, expected) => {
  for (const { row, values } of observedRows(workflow, nodeId)) expect(values).toMatchObject(expected(row));
});

it("covers both kinds of OnBase and UCPath Check request", () => {
  expect(new Set(observedRows("onbase-lookup", "lookup").map(({ values }) => values["comparisonMode"]))).toEqual(new Set(["document-presence", "exact-page"]));
  for (const { row } of observedRows("ucpath-check", "job-row")) expect(requested(row, "checkKind")).toBe("job-row");
  for (const { row } of observedRows("ucpath-check", "read-transaction")) expect(requested(row, "checkKind")).toBe("transaction");
});

function valuesNamed(value: unknown, keys: ReadonlySet<string>): unknown[] {
  if (Array.isArray(value)) return value.flatMap(member => valuesNamed(member, keys));
  if (value === null || typeof value !== "object" || ProtectedInputBindingSchema.safeParse(value).success) return [];
  return Object.entries(value).flatMap(([key, member]: [string, unknown]) => {
    if (!keys.has(key)) return valuesNamed(member, keys);
    if (member === null || typeof member !== "object") return [member];
    return "value" in member ? [member.value] : [];
  });
}

const withIds = ["oath-signature", "onboarding", "person-lookup", "separations", "ucpath-check", "ucpath-transaction-lookup", "work-study"];
const withNames = withIds.filter(workflow => workflow !== "ucpath-transaction-lookup");

it.each([
  { field: "eid", keys: ["emplId", "eid", "employeeId", "observedEmployeeId", "expectedEid"], workflows: withIds },
  { field: "name", keys: ["name", "displayedName", "displayName", "observedDisplayName", "expectedName", "employeeName", "ucpathName", "documentName"], workflows: withNames },
  { field: "email", keys: ["requestedEmail", "personalEmail", "email"], workflows: ["onboarding"] },
] as const)("reads the requested person's $field in every finished action", ({ field, keys, workflows }) => {
  const reading = new Set<string>();
  for (const row of plan.runs) {
    const expected = field === "email" ? requested(row, "email") : personIn(row)[field];
    for (const { nodeId, output } of outputsOf(row)) {
      const read = valuesNamed(output, new Set<string>(keys)).map(value => String(value).replace(/^(\S+), (\S+)$/u, "$2 $1"));
      expect(read, `${row.workflow.id} ${nodeId}`).toEqual(read.map(() => expected));
      if (read.length > 0) reading.add(row.workflow.id);
    }
  }
  expect([...reading].toSorted()).toEqual(workflows);
});

it("keeps a Separations sample's timekeeper as its protected binding, which no name check reads as a person", () => {
  for (const { row, output } of outputRows("separations", "comparison")) {
    const binding = retainedRunProtectedBindings(row.run).find(({ inputPath }) => inputPath === "timekeeperName");
    const { name } = personIn(row), names = new Set(["name"]);
    expect(output).toMatchObject({ packet: { documentName: name, plan: { document: { timekeeperName: binding } } } });
    expect(valuesNamed({ timekeeperName: binding }, names)).toEqual([]);
    expect(valuesNamed({ timekeeperName: { ...binding, name } }, names)).toEqual([name]);
    expect(valuesNamed({ timekeeperName: { name: "timekeeperName" } }, names)).toEqual(["timekeeperName"]);
  }
});

it("binds an Onboarding sample's hire plan to the roster row its request selected", () => {
  for (const { row, output } of outputRows("onboarding", "hire-plan")) {
    const { roster } = OnboardingCanonicalValueSchema.parse(row.run.input.parsed.value);
    if (roster.state !== "resolved") throw new Error("sample onboarding roster row missing");
    expect(output["roster"]).toEqual(roster.row.binding);
  }
});

it.each(["resolve-action", "document"])("opens a Separations sample's own document in its %s action", nodeId => {
  const rows = outputRows("separations", nodeId);
  for (const { row, output } of rows) expect(output["documentNumber"]).toBe(requested(row, "documentNumber"));
  expect(new Set(rows.map(({ output }) => output["documentNumber"])).size).toBe(rows.length);
});

it("plans an Oath Signature sample for its requested date, or for the date the witness signed", () => {
  const plans = outputRows("oath-signature", "signature-plan");
  for (const { row, output } of plans) {
    const witness = outputsOf(row).find(read => read.nodeId === "crm-witness")?.output;
    expect(output).toMatchObject({ state: "ready", target: { signatureDate: requested(row, "signatureDate") ?? witness?.["signatureDate"] } });
  }
  expect(new Set(plans.map(({ row }) => requested(row, "signatureDate") === undefined))).toEqual(new Set([true, false]));
});

it("writes a Work Study sample's comment for its own effective date", () => {
  for (const { row, output } of outputRows("work-study", "transaction-plan")) {
    expect(output["comments"]).toBe(`Updated pool id to F per work study award ${usDate(requested(row, "effectiveDate"))}`);
  }
});

it("dates a transaction's request three days before the sample ran in both transaction reads", () => {
  const requestedOn = (row: SeedRow) => {
    const [month, day, year = ""] = usDate(new Date(Date.parse(row.day) - 3 * 86_400_000).toISOString().slice(0, 10)).split("/");
    return `${month}/${day}/${year.slice(2)} 9:12:34.123456AM`;
  };
  for (const { row, output } of outputRows("ucpath-check", "read-transaction")) expect(output["savedDate"]).toBe(requestedOn(row));
  for (const { row, output } of outputRows("ucpath-transaction-lookup", "search-transactions")) {
    expect(output["rows"]).toMatchObject([{ submittedAt: requestedOn(row) }]);
    expect(output["appliedFilters"]).toEqual(requested(row, "transactionNumber") === undefined ? [] : ["transactionNumber"]);
  }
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


it("carries varied historical failed people into finished task facts and Logs without inventing a failed task output", () => {
  const failed = plan.runs.filter(row => !("live" in row) && row.state === "failed");
  const observedPeople = new Set<string>();
  for (const row of failed) {
    const person = personIn(row);
    const identity = new Set(["emplId", "eid", "employeeId", "observedEmployeeId", "expectedEid"]);
    const failure = row.events.find(event => event.t === "span.ended" && event.kind === "task" && event.outcome === "failed");
    expect(failure).toBeDefined();
    for (const read of outputsOf(row)) {
      const ids = valuesNamed(read.output, identity);
      expect(ids).toEqual(ids.map(() => person.eid));
      if (ids.length > 0) observedPeople.add(person.name);
      expect(read.ended.ts <= (failure?.ts ?? "")).toBe(true);
      expect(read.ended.spanPath).not.toBe(failure?.spanPath);
      expect(observedOf(row).find(event => event.spanPath === read.ended.spanPath)).toMatchObject({
        runId: row.run.envelope.runId, attempt: row.run.envelope.attempt, traceId: row.run.envelope.traceId,
        nodeId: read.nodeId, taskId: read.taskId,
      });
    }
    expect(observedOf(row).some(event => event.spanPath === failure?.spanPath)).toBe(false);
  }
  expect(observedPeople.size).toBeGreaterThanOrEqual(4);
});
