import { expect, it } from "vitest";
import { demoPeople, demoPersonName, demoPlan, previewSeedPlan } from "../../../scripts/seeds/everyday-runs.js";
import { demoRunInput } from "../../../scripts/seeds/everyday.js";
import { planCopySeed } from "../../../scripts/profiles/seed-copy.js";
import { WORKFLOW_MODULES, workflowQueueCapabilities } from "../../../src/backend/app/registries/workflow-registry.js";
import { COPY_HISTORY_SEED_BUILD } from "../../../src/backend/storage/sqlite/isolated-history-store.js";
import { SpanEventWireSchema } from "../../../src/models/events/types.js";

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
  expect(copy.runs.flatMap(row => row.events).some(event => event.t === "data.observed")).toBe(false);
  expect(demo.runs.map(row => row.run.envelope.runId)).toEqual(copy.runs.map(row => row.run.envelope.runId));
  for (const row of demo.runs) {
    expect(names).toContain(row.run.displayName);
    expect(row.run.displayName).toMatch(/^Synthetic [A-Z][a-z]+$/u);
    expect(row.events.find(event => event.t === "run.queued")).toMatchObject({ title: row.run.displayName });
    expect(row.events.map(event => SpanEventWireSchema.parse(event))).toEqual(row.events);
  }
  const lookup = demo.runs.find(row => "live" in row && row.workflow.id === "person-lookup" && row.state === "succeeded");
  const read = lookup?.events.flatMap(event => event.t === "data.observed" ? event.points : []) ?? [];
  expect(read).toContainEqual(expect.objectContaining({ direction: "read", field: "results.emplId",
    values: [expect.objectContaining({ state: "allowed", value: "00000001" })] }));
  expect(demo.runs.find(row => row.state === "queued")?.events.some(event => event.t === "data.observed")).toBe(false);
  expect(demoPersonName("waiting")).toBe("Synthetic Casey");
});

it("records write-free preview runs and preserves unknown browser mode in historical rerun fixtures", () => {
  const preview = previewSeedPlan(demoPlan(planCopySeed({ ...seed, inputFor: demoRunInput })));
  const lookup = preview.runs.filter(row => row.workflow.id === "person-lookup");
  expect(lookup.length).toBeGreaterThan(0);
  expect(lookup.every(row => row.run.envelope.dryRun === false)).toBe(true);
  expect(lookup.some(row => row.state === "cancelled" && !("live" in row))).toBe(true);
  expect(lookup.find(row => row.state === "needs-duo")?.run.displayName).toBe("Synthetic Morgan");
  expect(preview.readOnlyWorkflows).toContain("person-lookup");
  expect(preview.readOnlyWorkflows).not.toContain("separations");
  expect(preview.notifications).toEqual([]);
  const separations = preview.runs.filter(row => row.workflow.id === "separations");
  expect(separations.some(row => row.write !== undefined && row.run.envelope.dryRun === false)).toBe(true);
  expect(separations.filter(row => row.write === undefined).every(row => row.run.envelope.dryRun === true)).toBe(true);
  for (const row of preview.runs) {
    const historicalCancelledLookup = row.workflow.id === "person-lookup" && row.state === "cancelled" && !("live" in row);
    expect(row.run.envelope.browserMode).toBe(historicalCancelledLookup ? undefined : "headless");
    expect(row.run.displayName).toMatch(/^Synthetic /u);
  }
});
