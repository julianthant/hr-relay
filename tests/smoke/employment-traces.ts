import { SEEDED_NOW } from "../support/helpers/dashboard/served-fixtures/seeded-bff.js";
import { answerScriptedGate, seededRequestOver, startScriptedRun } from "../support/helpers/dashboard/served-fixtures/seeded-scripted-executor.js";
import { ONBOARDING_EID, ONBOARDING_EMAIL, ONBOARDING_HIRE_WRITE, ONBOARDING_SCRIPT, SEPARATIONS_SCRIPT } from "../support/helpers/dashboard/served-fixtures/scripted-workflows.js";
import { COMPOSITION_EID } from "../support/helpers/separations-composition-fixtures.js";
import { RunDetailWireSchema } from "../../src/models/dashboard/run-detail.js";
import { DashboardStreamEnvelopeSchema } from "../../src/models/dashboard/subscription.js";
import { createDashboardTransport } from "../../src/dashboard/client/transport.js";
import type { SeededServer } from "../support/helpers/dashboard/served-fixtures/seeded-bff.js";
import type { Page } from "@playwright/test";
import type { DashboardPage } from "../support/helpers/dashboard/smoke/dashboard-page.js";
import { SEEDED_PREFERENCE_WRITE, type PageFailures } from "../support/helpers/dashboard/smoke/smoke-fixtures.js";
import { ONBOARDING_WRITE_REVIEW_GATE, OnboardingWriteApprovalSchema } from "../../src/models/workflows/onboarding/read-write-plan.js";
import { expect } from "../support/helpers/dashboard/smoke/scripted-run-fixtures.js";

export type TraceFixtures = { dashboard: DashboardPage; seeded: SeededServer; page: Page; failures: PageFailures };

const SEPARATION_STEPS = ["resolve-action", "document", "name-search", "job-summary", "timecard-search", "timecard", "pending-set", "clear-pending", "file-termination", "filing-presence", "finalize-kuali"];

export async function completeSeparation({ dashboard, seeded, page, failures }: TraceFixtures) {
  const request = seededRequestOver(seeded.baseUrl);
  failures.allow(SEEDED_PREFERENCE_WRITE, "Choosing a workflow saves a preference; the seeded backend wires no settings executor.");
  await dashboard.open();
  await dashboard.openWorkflow("Separations");
  const runId = await startScriptedRun(request, SEEDED_NOW, "4501", { script: SEPARATIONS_SCRIPT });
  const row = page.locator(`[data-demo-row-id="${runId}"]`);
  await expect(row).toBeVisible();
  await dashboard.openRun(runId);
  const run = await seeded.scripted.drive(runId);
  await expect(row).toContainText("Running");
  const held: string[] = [];
  let position = run.position;
  while (position.at === "step") {
    held.push(position.nodeId);
    position = await run.advance();
  }
  expect(position).toMatchObject({ at: "settled", outcome: { state: "done" } });
  expect(held, "each system-touching step is held once, in order").toEqual(SEPARATION_STEPS);
  await expect(row).toContainText("Done");
  await expect(row).not.toContainText("Running");
  expect(seeded.scripted.writes()).toEqual([
    { runId, nodeId: "file-termination", eid: COMPOSITION_EID },
    { runId, nodeId: "finalize-kuali", eid: COMPOSITION_EID },
  ]);
  await dashboard.reloadRun(runId);
  await expect(dashboard.runPanel.getByText("Done", { exact: true }).first()).toBeVisible();
  expect(seeded.scripted.writes()).toHaveLength(2);
}

const onboardingContext = async ({ dashboard, seeded, failures }: TraceFixtures) => {
  const request = seededRequestOver(seeded.baseUrl);
  failures.allow(SEEDED_PREFERENCE_WRITE, "Choosing a workflow saves a preference; the seeded backend wires no settings executor.");
  await dashboard.open();
  await dashboard.openWorkflow("Onboarding");
  return { request, roster: seeded.scripted.onboardingRosterReference([[ONBOARDING_EMAIL, "Fixture Hire"]]) };
};
const onboardingStarted = async (fixtures: TraceFixtures) => {
  const { request, roster } = await onboardingContext(fixtures);
  const runId = await startScriptedRun(request, SEEDED_NOW, ONBOARDING_EMAIL, { reference: roster, script: ONBOARDING_SCRIPT });
  const row = fixtures.page.locator(`[data-demo-row-id="${runId}"]`);
  await expect(row).toBeVisible();
  return { request, runId, row };
};
const approveHire = (request: ReturnType<typeof seededRequestOver>, runId: string) =>
  answerScriptedGate(request, SEEDED_NOW, runId, { gateId: ONBOARDING_WRITE_REVIEW_GATE, schema: OnboardingWriteApprovalSchema,
    value: { decision: "existing-person", emplId: ONBOARDING_EID, confirmedBy: "person-org" } });

export async function submitHire({ dashboard, seeded, page, failures }: TraceFixtures) {
  const { request, runId, row } = await onboardingStarted({ dashboard, seeded, page, failures });
  const status = async () => RunDetailWireSchema.parse(await request(`/api/v1/runs/${runId}`)).header.status;
  await dashboard.openRun(runId);
  const run = await seeded.scripted.drive(runId);
  await expect(row).toContainText("Running");
  expect(run.position).toEqual({ at: "step", nodeId: "crm-source" });
  let position = run.position;
  const held: string[] = [];
  while (position.at === "step") { held.push(position.nodeId); position = await run.advance(); }
  expect(held).toEqual(["crm-source", "ucpath-source"]);
  expect(position).toMatchObject({ at: "settled", outcome: { state: "parked-gate", gateId: ONBOARDING_WRITE_REVIEW_GATE } });
  expect(seeded.scripted.writes()).toHaveLength(0);

  await approveHire(request, runId);
  await expect.poll(status, { message: "the approved run returns to the queue" }).toBe("queued");
  const resumed = await seeded.scripted.drive(runId);
  expect(resumed.position).toEqual({ at: "step", nodeId: "crm-source" });
  expect(await resumed.advance()).toEqual({ at: "step", nodeId: "ucpath-source" });
  expect(await resumed.advance()).toEqual({ at: "step", nodeId: ONBOARDING_HIRE_WRITE });
  expect(seeded.scripted.writes()).toHaveLength(0);
  expect(await resumed.advance()).toEqual({ at: "step", nodeId: ONBOARDING_HIRE_WRITE });
  expect(seeded.scripted.writes()).toEqual([{ runId, nodeId: ONBOARDING_HIRE_WRITE, eid: ONBOARDING_EMAIL }]);
  expect(await resumed.advance()).toMatchObject({ at: "settled", outcome: { state: "done" } });
  await expect(row).toContainText("Done");
  await expect(row).not.toContainText("Running");
  expect(seeded.scripted.writes()).toEqual([{ runId, nodeId: ONBOARDING_HIRE_WRITE, eid: ONBOARDING_EMAIL }]);
  await dashboard.reloadRun(runId);
  await expect(dashboard.runPanel.getByText("Done", { exact: true }).first()).toBeVisible();
  expect(seeded.scripted.writes()).toHaveLength(1);
}

export function failSeparation(step: string, writesBefore: number) {
  return async ({ dashboard, seeded, page, failures }: TraceFixtures) => {
    const request = seededRequestOver(seeded.baseUrl);
    failures.allow(SEEDED_PREFERENCE_WRITE, "Choosing a workflow saves a preference; the seeded backend wires no settings executor.");
    await dashboard.open();
    await dashboard.openWorkflow("Separations");
    const runId = await startScriptedRun(request, SEEDED_NOW, "4502", { script: SEPARATIONS_SCRIPT });
    const row = page.locator(`[data-demo-row-id="${runId}"]`);
    await expect(row).toBeVisible();
    const run = await seeded.scripted.drive(runId);
    let position = run.position;
    while (position.at === "step" && position.nodeId !== step) position = await run.advance();
    expect(position).toEqual({ at: "step", nodeId: step });
    expect(await run.fail()).toMatchObject({ at: "settled" });
    await expect(row).toContainText("Failed");
    await expect(row).not.toContainText("Running");
    expect(seeded.scripted.writes()).toHaveLength(writesBefore);
  };
}

export async function failHireRead({ dashboard, seeded, page, failures }: TraceFixtures) {
  const { runId, row } = await onboardingStarted({ dashboard, seeded, page, failures });
  const run = await seeded.scripted.drive(runId);
  expect(run.position).toEqual({ at: "step", nodeId: "crm-source" });
  expect(await run.fail()).toMatchObject({ at: "settled" });
  await expect(row).toContainText("Failed");
  await expect(row).not.toContainText("Running");
  expect(seeded.scripted.writes()).toHaveLength(0);
}

async function holdDayCursor(seeded: SeededServer): Promise<Record<string, string>> {
  const { promise, resolve, reject } = Promise.withResolvers<Record<string, string>>();
  let generation: number | undefined;
  const stream = createDashboardTransport({ baseUrl: seeded.baseUrl }).openStream(`/events/v1?topics=dashboard-day:${seeded.day}`, {
    onMessage: ({ data }) => {
      const envelope = DashboardStreamEnvelopeSchema.parse(JSON.parse(data));
      if (envelope.type === "hello") generation = envelope.projectionGeneration;
      if (envelope.type === "snapshot") {
        if (generation === undefined) throw new Error("day snapshot preceded its stream hello");
        resolve({ "last-event-id": envelope.cursor, "dashboard-projection-generation": String(generation) });
      }
    },
  });
  void stream.done.then(() => reject(new Error("day stream ended before its snapshot")), reject);
  try { return await promise; }
  finally { stream.close(); }
}

export async function parkHireSubmit({ dashboard, seeded, page, failures }: TraceFixtures) {
  const resume = await holdDayCursor(seeded);
  const { request, runId } = await onboardingStarted({ dashboard, seeded, page, failures });
  const first = await seeded.scripted.drive(runId);
  let position = first.position;
  while (position.at === "step") position = await first.advance();
  await approveHire(request, runId);
  await expect.poll(async () => RunDetailWireSchema.parse(await request(`/api/v1/runs/${runId}`)).header.status).toBe("queued");
  const run = await seeded.scripted.drive(runId);
  expect(await run.advance()).toEqual({ at: "step", nodeId: "ucpath-source" });
  expect(await run.advance()).toEqual({ at: "step", nodeId: ONBOARDING_HIRE_WRITE });
  expect(await run.advance()).toEqual({ at: "step", nodeId: ONBOARDING_HIRE_WRITE });
  expect(await run.parkWrite()).toMatchObject({ at: "settled", outcome: { state: "parked-write" } });
  await expect.poll(async () => RunDetailWireSchema.parse(await request(`/api/v1/runs/${runId}`)).header.status, { message: "the parked write is not Done" }).toBe("blocked");
  const resumed = await fetch(`${seeded.baseUrl}/events/v1?topics=dashboard-day:${seeded.day},run:${runId}`, { headers: resume });
  try { expect(resumed.status, "resuming across the queue snapshot opens a fresh stream").toBe(200); }
  finally { await resumed.body?.cancel(); }
  await dashboard.openRun(runId);
  await dashboard.reloadRun(runId);
  await expect(page.locator(`[data-demo-row-id="${runId}"]`)).toContainText("Write parked");
  expect(seeded.scripted.writes()).toEqual([{ runId, nodeId: ONBOARDING_HIRE_WRITE, eid: ONBOARDING_EMAIL }]);
}

export async function refuseUnsupportedHire({ dashboard, seeded, page, failures }: TraceFixtures) {
  const { request, roster } = await onboardingContext({ dashboard, seeded, page, failures });
  await expect(page.locator("[data-demo-row-id]")).toHaveCount(0);
  let started = false;
  try {
    await startScriptedRun(request, SEEDED_NOW, ONBOARDING_EMAIL, {
      reference: roster, script: ONBOARDING_SCRIPT, submission: { ...ONBOARDING_SCRIPT.submission(ONBOARDING_EMAIL), mode: "new-hire" },
    });
    started = true;
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    expect(error.message).toMatch(/Relay cannot verify remote I-9 creation for this workflow/u);
  }
  expect(started).toBe(false);
  await expect(page.locator("[data-demo-row-id]")).toHaveCount(0);
  expect(seeded.scripted.writes()).toHaveLength(0);
}
