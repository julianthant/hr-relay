import { expect, it } from "vitest";
import { demoRunInput } from "../../../scripts/seeds/everyday-inputs.js";
import { demoPeople, demoPlan, previewSeedPlan } from "../../../scripts/seeds/everyday-runs.js";
import { planCopySeed } from "../../../scripts/profiles/seed-copy.js";
import { WORKFLOW_MODULES, workflowQueueCapabilities } from "../../../src/backend/app/registries/workflow-registry.js";
import { COPY_HISTORY_SEED_BUILD } from "../../../src/backend/storage/sqlite/isolated-history-store.js";
import { EidSchema } from "../../../src/rules/identity/ids.js";
import { deriveItemId } from "../../../src/rules/identity/logical-item.js";
import { workflowPlanning } from "../../../src/workflow-kit/workflow.js";

const profileId = "11111111-1111-4111-8111-111111111111";
const instants = ["2026-11-24T08:05:00.000Z", "2026-11-24T20:00:00.000Z", "2026-03-08T20:00:00.000Z"];
const plan = { existing: [], modules: WORKFLOW_MODULES, capabilities: workflowQueueCapabilities, profileId, buildId: COPY_HISTORY_SEED_BUILD };
const historyAt = (at: string) => previewSeedPlan(demoPlan(planCopySeed({ ...plan, now: new Date(at), inputFor: demoRunInput }))).runs;
type Row = ReturnType<typeof historyAt>[number];
const field = (row: Row, name: string): unknown => {
  const value = row.run.input.parsed.value;
  return value !== null && typeof value === "object" ? Reflect.get(value, name) : undefined;
};
const itemOf = ({ workflow, run }: Row) => deriveItemId(workflow.id, workflowPlanning(workflow).matchKey(run.input.parsed.value));

it("gives every sample person an Employee ID the workflows accept", () => {
  const ids = demoPeople.map(([, eid]) => eid);
  expect(ids.map(eid => EidSchema.safeParse(eid).success)).toEqual(ids.map(() => true));
  expect(new Set(ids).size).toBe(ids.length);
});

it.each(instants)("holds each open item in one everyday run at %s", at => {
  const open = historyAt(at).filter(({ run }) => run.lifecycle.state !== "terminal");
  expect(open.length).toBeGreaterThan(0);
  expect(open.map(({ run }) => run.envelope.itemId)).toEqual(open.map(itemOf));
  expect(new Set(open.map(itemOf)).size).toBe(open.length);
});

it.each(instants)("numbers repeated requests for one everyday item as attempts in the order they ran at %s", at => {
  const attempts = new Map<string, number[]>();
  const byTime = historyAt(at).toSorted((left, right) => left.run.envelope.enqueuedAt.localeCompare(right.run.envelope.enqueuedAt));
  for (const row of byTime) {
    const item = itemOf(row);
    expect(row.run.envelope.itemId).toBe(item);
    attempts.set(item, [...attempts.get(item) ?? [], row.run.envelope.attempt]);
    expect(row.events.map(event => event.attempt)).toEqual(row.events.map(() => row.run.envelope.attempt));
  }
  const numbered = [...attempts.values()];
  expect(numbered).toEqual(numbered.map(made => made.map((_, index) => index + 1)));
  expect(numbered.some(made => made.length > 1)).toBe(true);
});

it("names one person in each run's title, Employee ID and email", () => {
  const byName = new Map<string, readonly string[]>(demoPeople.map(([name, eid, email]) => [name, [eid, email]]));
  for (const row of historyAt("2026-11-24T20:00:00.000Z")) {
    const [eid, email] = byName.get(row.run.displayName ?? "") ?? [];
    const label = `${row.workflow.id} ${row.state} ${row.day}`;
    const requested = { emplId: field(row, "emplId"), name: field(row, "name"), email: field(row, "email") };
    if (requested.emplId !== undefined) expect(requested.emplId, label).toBe(eid);
    if (requested.name !== undefined) expect(requested.name, label).toBe(row.run.displayName);
    if (requested.email !== undefined) expect([email, email?.replace("@", ".rehire@")], label).toContain(requested.email);
  }
});

it("files each Separations run and PDF under its own document", () => {
  const runs = historyAt("2026-11-24T20:00:00.000Z");
  const numbers = runs.filter(row => row.workflow.id === "separations").map(row => field(row, "documentNumber"));
  const files = runs.filter(row => ["oath-upload", "emergency-contact"].includes(row.workflow.id)).map(row => JSON.stringify(field(row, "document")));
  expect(numbers.length).toBeGreaterThan(1);
  expect(new Set(numbers).size).toBe(numbers.length);
  expect(files.length).toBeGreaterThan(1);
  expect(new Set(files).size).toBe(files.length);
});

it("dates each Work Study and I-9 request on the day it ran", () => {
  const runs = historyAt("2026-11-24T20:00:00.000Z");
  const dated = runs.filter(row => ["work-study", "i9-check-start"].includes(row.workflow.id));
  expect(dated.length).toBeGreaterThan(1);
  expect(dated.map(row => field(row, row.workflow.id === "work-study" ? "effectiveDate" : "asOf"))).toEqual(dated.map(row => row.day));
});

it("leaves an installed copy's sample inputs and items unchanged by everyday requests", () => {
  const now = new Date("2026-11-24T20:00:00.000Z");
  const copy = planCopySeed({ ...plan, now }), everyday = planCopySeed({ ...plan, now, inputFor: demoRunInput });
  expect(copy.runs.map(({ run }) => run.envelope.runId)).toEqual(everyday.runs.map(({ run }) => run.envelope.runId));
  const separations = copy.runs.filter(row => row.workflow.id === "separations");
  expect(separations.map(({ run }) => run.input.raw))
    .toEqual(separations.map(() => ({ documentNumber: "4510", timekeeperName: "Synthetic Timekeeper", timekeeperInitials: "ST" })));
  expect(new Set(copy.runs.map(({ run }) => run.envelope.itemId)).size).toBe(copy.runs.length);
  expect(copy.runs.every(({ run }) => run.envelope.attempt === 1)).toBe(true);
});
