import { expect, it } from "vitest";
import { demoRunInput } from "../../../scripts/seeds/everyday-inputs.js";
import { demoPeople, demoPersonName, demoPlan, previewSeedPlan } from "../../../scripts/seeds/everyday-runs.js";
import { planCopySeed } from "../../../scripts/profiles/seed-copy.js";
import { WORKFLOW_MODULES, workflowQueueCapabilities } from "../../../src/backend/app/registries/workflow-registry.js";
import { COPY_HISTORY_SEED_BUILD } from "../../../src/backend/storage/sqlite/isolated-history-store.js";
import { EidSchema } from "../../../src/rules/identity/ids.js";
import { deriveItemId } from "../../../src/rules/identity/logical-item.js";
import { workflowPlanning } from "../../../src/workflow-kit/workflow.js";

const profileId = "11111111-1111-4111-8111-111111111111";
const instants = ["2026-11-24T08:05:00.000Z", "2026-11-24T20:00:00.000Z", "2026-03-08T20:00:00.000Z", "2026-11-24T00:05:00.000Z", "2026-11-24T07:55:00.000Z"];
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
    expect(row.events.map(event => {
      if (event.t !== "span.started" && event.t !== "span.ended") return event.attempt;
      if (event.kind === "run" || event.kind === "task") return event.attempt;
      throw new Error("sample run contains a worker span");
    })).toEqual(row.events.map(() => row.run.envelope.attempt));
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


it.each(instants)("varies the people in the twenty most recent failed samples at %s", at => {
  const failed = historyAt(at).filter(row => row.state === "failed")
    .toSorted((left, right) => right.run.envelope.enqueuedAt.localeCompare(left.run.envelope.enqueuedAt));
  const recent = failed.slice(0, 20);
  const historical = recent.filter(row => !("live" in row));
  expect(recent).toHaveLength(20);
  expect(historical.length).toBeGreaterThan(0);
  expect(new Set(recent.map(row => row.run.displayName)).size).toBeGreaterThanOrEqual(4);
  expect(new Set(failed.filter(row => !("live" in row)).map(row => row.run.displayName)).size).toBeGreaterThanOrEqual(6);
  expect(failed.filter(row => "live" in row).map(row => row.run.displayName))
    .toEqual(failed.filter(row => "live" in row).map(() => "Synthetic Ivy"));
});

it("keeps a historical failed slot's input and title stable across time, module order and existing coverage", () => {
  const now = new Date("2026-11-24T20:00:00.000Z");
  const baseline = historyAt(now.toISOString());
  const failed = baseline.filter(row => !("live" in row) && row.state === "failed");
  const bySlot = new Map(failed.map(row => [`${row.workflow.id}/${row.day}/${row.state}`, row]));
  const variants = [
    { now: new Date("2026-11-24T08:05:00.000Z") },
    { now: new Date("2026-11-25T00:05:00.000Z") },
    { modules: [...WORKFLOW_MODULES].reverse() },
    { existing: baseline.filter(row => row.state === "succeeded").map(row => row.run) },
  ];
  for (const variant of variants) {
    const changed = demoPlan(planCopySeed({ ...plan, now, inputFor: demoRunInput, ...variant })).runs;
    const shared = changed.filter(row => !("live" in row) && row.state === "failed" && bySlot.has(`${row.workflow.id}/${row.day}/${row.state}`));
    expect(shared.length).toBeGreaterThan(0);
    for (const row of shared) {
      const original = bySlot.get(`${row.workflow.id}/${row.day}/${row.state}`);
      expect(row.run.displayName).toBe(original?.run.displayName);
      expect(row.run.input).toEqual(original?.run.input);
      expect(demoRunInput(row)).toEqual(original?.run.input.raw);
    }
  }
});

it("preserves fixed people, sessions, notifications and workbook origins outside failed history", () => {
  const raw = planCopySeed({ ...plan, now: new Date("2026-11-24T20:00:00.000Z"), inputFor: demoRunInput });
  const demo = demoPlan(raw);
  const controls = demo.runs.filter(row => "live" in row || row.state !== "failed");
  expect(controls.length).toBeGreaterThan(0);
  for (const row of controls) {
    const original = raw.runs.find(candidate => candidate.run.envelope.runId === row.run.envelope.runId);
    expect(row.run).toEqual(original?.run);
    expect(row.run.displayName).toBe(demoPersonName(row.run.lifecycle.state === "terminal" && row.run.lifecycle.outcome === "interrupted"
      ? "interrupted" : row.state));
  }
  expect(demo.sessions).toEqual(raw.sessions);
  expect(demo.batches).toEqual(raw.batches);
  expect(demo.notifications).toEqual(raw.notifications);
  const workbookOrigin = demo.runs.find(row => row.workflow.id === "person-lookup" && row.state === "succeeded");
  expect(workbookOrigin?.run.displayName).toBe("Synthetic Sam");
  expect(workbookOrigin?.run.input.raw).toEqual({ name: "Synthetic Sam" });
});
