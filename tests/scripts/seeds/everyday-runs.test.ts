import { expect, it } from "vitest";
import { demoPeople, demoPersonName, demoPlan, previewSeedPlan } from "../../../scripts/seeds/everyday-runs.js";
import { demoRunInput } from "../../../scripts/seeds/everyday-inputs.js";
import { planCopySeed } from "../../../scripts/profiles/seed-copy.js";
import { WORKFLOW_MODULES, workflowQueueCapabilities } from "../../../src/backend/app/registries/workflow-registry.js";
import { COPY_HISTORY_SEED_BUILD } from "../../../src/backend/storage/sqlite/isolated-history-store.js";
import { SpanEventWireSchema } from "../../../src/models/events/span-wire.js";

const seed = { now: new Date("2026-11-24T20:00:00.000Z"), existing: [], modules: WORKFLOW_MODULES, capabilities: workflowQueueCapabilities,
  profileId: "11111111-1111-4111-8111-111111111111", buildId: COPY_HISTORY_SEED_BUILD };

it("names every demo run after a made-up person and records the values its finished steps read", () => {
  const copy = planCopySeed(seed);
  const before = JSON.stringify(copy);
  const demo = demoPlan(planCopySeed({ ...seed, inputFor: demoRunInput }));
  const names = new Set<string>(demoPeople.map(([name]) => name));

  demoPlan(copy);
  expect(JSON.stringify(copy)).toBe(before);
  expect(copy.runs.every(row => row.run.displayName?.startsWith("Synthetic ") === true)).toBe(true);
  for (const { run, events } of copy.runs) {
    expect(names).toContain(run.displayName);
    expect(events.find(event => event.t === "run.queued")).toMatchObject({ title: "Run queued" });
  }
  expect(copy.runs.flatMap(row => row.events).some(event => event.t === "data.observed")).toBe(false);
  expect(demo.runs.map(row => row.run.envelope.runId)).toEqual(copy.runs.map(row => row.run.envelope.runId));
  for (const row of demo.runs) {
    expect(names).toContain(row.run.displayName);
    expect(row.run.displayName).toMatch(/^Synthetic [A-Z][a-z]+$/u);
    expect(row.events.find(event => event.t === "run.queued")).toMatchObject({ title: "Run queued" });
    expect(row.events.map(event => SpanEventWireSchema.parse(event))).toEqual(row.events);
  }
  const lookup = demo.runs.find(row => "live" in row && row.workflow.id === "person-lookup" && row.state === "succeeded");
  const read = lookup?.events.flatMap(event => event.t === "data.observed" ? event.points : []) ?? [];
  expect(read).toContainEqual(expect.objectContaining({ direction: "read", field: "results",
    values: [expect.objectContaining({ state: "allowed", key: "results", value: [expect.objectContaining({ emplId: "10000001", name: "Synthetic Sam" })] })] }));
  const values: unknown = expect.arrayContaining([expect.objectContaining({ state: "allowed", key: "selection.selected.emplId", value: "10000001" })]);
  expect(read).toContainEqual(expect.objectContaining({ direction: "read", field: "selection", values }));
  expect(demo.runs.find(row => row.state === "queued")?.events.some(event => event.t === "data.observed")).toBe(false);
  const interrupted = demo.runs.filter(row => row.run.lifecycle.state === "terminal" && row.run.lifecycle.outcome === "interrupted");
  const parked = demo.runs.filter(row => row.run.lifecycle.state === "parked-write");
  expect(interrupted.length).toBeGreaterThan(0);
  expect(parked.map(row => row.run.envelope.workflow)).toContain("separations");
  expect(new Set(interrupted.map(row => row.run.displayName))).toEqual(new Set(["Synthetic Quinn"]));
  const interruptedLookup = interrupted.find(row => row.workflow.id === "person-lookup");
  expect(interruptedLookup?.run.input).toMatchObject({ raw: { name: "Synthetic Quinn" }, parsed: { value: { name: "Synthetic Quinn" } } });
  expect(parked.every(row => row.run.displayName === "Synthetic Max")).toBe(true);
  expect(demoPersonName("waiting")).toBe("Synthetic Casey");
});

it("records write-free preview runs as real headless runs and leaves notifications for the inbox", () => {
  const preview = previewSeedPlan(demoPlan(planCopySeed({ ...seed, inputFor: demoRunInput })));
  const lookup = preview.runs.filter(row => row.workflow.id === "person-lookup");
  expect(lookup.length).toBeGreaterThan(0);
  expect(lookup.every(row => row.run.envelope.dryRun === false && row.run.envelope.browserMode === "headless")).toBe(true);
  expect(lookup.find(row => row.state === "needs-duo")?.run.displayName).toBe("Synthetic Morgan");
  expect(preview.readOnlyWorkflows).toContain("person-lookup");
  expect(preview.readOnlyWorkflows).not.toContain("separations");
  expect(preview.notifications).toEqual([]);
  const separations = preview.runs.filter(row => row.workflow.id === "separations");
  expect(separations.some(row => row.write !== undefined && row.run.envelope.dryRun === false)).toBe(true);
  expect(separations.filter(row => row.write === undefined).every(row => row.run.envelope.dryRun === true)).toBe(true);
  expect(preview.runs.every(row => row.run.envelope.browserMode === "headless" && row.run.displayName?.startsWith("Synthetic ") === true)).toBe(true);
});

const sheet = "Spring 2026", source = "Sample reference roster";
const readRow = (field: string, value: string) => ({ matches: [{ sheet, row: 14, field }],
  captured: [{ source, sheet, rows: [{ row: 14, values: [{ field, value }, { field: "fullName", value: "Synthetic Taylor" }] }] }] });
const noRow = { captured: null, matches: [] };
const agrees = { mismatches: [], review: null };
const differs = {
  mismatches: [{ source, sheet, row: 14, field: "fullName", expected: "Synthetic Taylor", actual: "Synthetic Casey" }], review: true };

it.each([
  ["person-lookup", "today", [
    ["reference-fields-start", { ...noRow, ...agrees }],
    ["reference-fields-matching", { ...noRow, ...agrees }],
    ["reference-fields-search-identity", { ...readRow("eid", "10000002"), ...differs }],
  ]],
  ["person-lookup", "earlier", [
    ["reference-fields-start", { ...readRow("eid", "10000002"), ...agrees }],
    ["reference-fields-matching", { ...noRow, ...agrees }],
    ["reference-fields-search-identity", { ...noRow, ...differs }],
  ]],
  ["separations", "any day", [
    ["reference-fields-start", { ...noRow, ...agrees }],
    ["reference-fields-document", { ...readRow("eid", "10000002"), ...differs }],
  ]],
  ["onboarding", "today", [
    ["reference-fields-start", { ...readRow("email", "casey.synthetic@example.test"), ...agrees }],
    ["reference-fields-crm-source", { ...noRow, ...differs }],
  ]],
  ["onboarding", "earlier", [
    ["reference-fields-start", { ...readRow("email", "casey.synthetic.rehire@example.test"), ...agrees }],
    ["reference-fields-crm-source", { ...noRow, ...differs }],
  ]],
  ["work-study", "any day", [
    ["reference-fields-start", { ...readRow("eid", "10000002"), ...agrees }],
    ["reference-fields-paypath-position", { ...noRow, ...differs }],
  ]],
  ["oath-signature", "any day", [
    ["reference-fields-start", { ...readRow("eid", "10000002"), ...agrees }],
    ["reference-fields-signature-profile", { ...noRow, ...differs }],
  ]],
])("keeps the spreadsheet row where a waiting %s sample first knew whose row to read (%s)", (workflow, planned, comparisons) => {
  const preview = previewSeedPlan(demoPlan(planCopySeed({ ...seed, inputFor: demoRunInput })));
  const waiting = preview.runs.filter(row => row.workflow.id === workflow && row.state === "waiting"
    && (planned === "any day" || (planned === "today") === "live" in row));
  expect(waiting.length).toBeGreaterThan(0);
  for (const { checkpoints } of waiting) {
    expect(checkpoints.map(({ nodeId, output }) => [nodeId, output.value])).toEqual(comparisons);
  }
});

it("plans an Oath Upload PDF preview without a ticket write or an approved signer", () => {
  const modules = WORKFLOW_MODULES.filter(({ descriptor }) => descriptor.id === "oath-upload");
  expect(modules).toHaveLength(1);
  const preview = previewSeedPlan(demoPlan(planCopySeed({ ...seed, modules, inputFor: demoRunInput })));
  expect(preview.runs.length).toBeGreaterThan(0);
  expect(preview.readOnlyWorkflows).not.toContain("oath-upload");
  expect(preview.runs.some(row => row.state === "succeeded")).toBe(true);
  for (const { run, write, events, state } of preview.runs) {
    if (state === "succeeded") expect(run.lifecycle).toMatchObject({ state: "terminal", outcome: "done" });
    else expect(run.lifecycle).not.toMatchObject({ state: "terminal", outcome: "done" });
    expect(events.some(event => event.t === "span.started" && event.name === "File the HR inquiry")).toBe(false);
    expect(run.envelope.dryRun).toBe(true);
    expect(write).toBeUndefined();
    expect(run.input.parsed.value).toMatchObject({ fileName: "Oaths.pdf", roster: null, reading: { kind: "subscription" } });
    expect(run.input.parsed.value).not.toHaveProperty("approval");
  }
});
