import { SEEDED_NOW } from "../support/helpers/dashboard/served-fixtures/seeded-bff.js";
import { answerScriptedGate, seededRequestOver, startScriptedRun } from "../support/helpers/dashboard/served-fixtures/seeded-scripted-executor.js";
import { ONBOARDING_EMAIL, ONBOARDING_SCRIPT, SEPARATIONS_SCRIPT } from "../support/helpers/dashboard/served-fixtures/scripted-workflows.js";
import { COMPOSITION_EID } from "../support/helpers/separations-composition-fixtures.js";
import { RunDetailSectionResponseSchema, RunDetailWireSchema } from "../../src/models/dashboard/run-detail.js";
import { StartPlanRequestSchema, StartPlanWireSchema } from "../../src/models/dashboard/start-plan.js";
import { I9LookupError } from "../../src/models/systems/i9/read-section2-signer.js";
import { CommandResultSchema } from "../../src/rules/commands/commands.js";
import { singleAppliedRunId } from "../support/fixtures/operator-command-fixtures.js";
import { DashboardStreamEnvelopeSchema } from "../../src/models/dashboard/subscription.js";
import { createDashboardTransport } from "../../src/dashboard/client/transport.js";
import type { SeededServer } from "../support/helpers/dashboard/served-fixtures/seeded-bff.js";
import type { Locator, Page } from "@playwright/test";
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

const onboardingStarted = async ({ dashboard, seeded, page, failures }: TraceFixtures) => {
  const request = seededRequestOver(seeded.baseUrl);
  failures.allow(SEEDED_PREFERENCE_WRITE, "Choosing a workflow saves a preference; the seeded backend wires no settings executor.");
  await dashboard.open();
  await dashboard.openWorkflow("Onboarding");
  const roster = seeded.scripted.onboardingRosterReference([[ONBOARDING_EMAIL, "Fixture Hire"]]);
  const runId = await startScriptedRun(request, SEEDED_NOW, ONBOARDING_EMAIL, { reference: roster, script: ONBOARDING_SCRIPT });
  const row = page.locator(`[data-demo-row-id="${runId}"]`);
  await expect(row).toBeVisible();
  return { request, runId, row };
};
const approveHire = (request: ReturnType<typeof seededRequestOver>, runId: string) =>
  answerScriptedGate(request, SEEDED_NOW, runId, { gateId: ONBOARDING_WRITE_REVIEW_GATE, schema: OnboardingWriteApprovalSchema, value: { decision: "new-hire", ruledOut: [] } });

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
  expect(held).toEqual(["crm-source", "ucpath-source", "lookup-source", "crm-source", "ucpath-source"]);
  expect(position).toMatchObject({ at: "settled", outcome: { state: "parked-gate", gateId: ONBOARDING_WRITE_REVIEW_GATE } });
  expect(seeded.scripted.writes()).toHaveLength(0);

  await approveHire(request, runId);
  await expect.poll(status, { message: "the approved run returns to the queue" }).toBe("queued");
  const resumed = await seeded.scripted.drive(runId);
  expect(resumed.position).toEqual({ at: "step", nodeId: "crm-source" });
  expect(await resumed.advance()).toEqual({ at: "step", nodeId: "ucpath-source" });
  expect(await resumed.advance()).toEqual({ at: "step", nodeId: "hire-create" });
  expect(seeded.scripted.writes()).toEqual([{ runId, nodeId: "i9-profile-save", eid: ONBOARDING_EMAIL }]);
  expect(await resumed.advance()).toEqual({ at: "step", nodeId: "hire-create" });
  expect(seeded.scripted.writes()).toEqual([{ runId, nodeId: "i9-profile-save", eid: ONBOARDING_EMAIL }, { runId, nodeId: "hire-create", eid: ONBOARDING_EMAIL }]);
  expect(await resumed.advance()).toMatchObject({ at: "settled", outcome: { state: "done" } });
  await expect(row).toContainText("Done");
  await expect(row).not.toContainText("Running");
  expect(seeded.scripted.writes()).toEqual([{ runId, nodeId: "i9-profile-save", eid: ONBOARDING_EMAIL }, { runId, nodeId: "hire-create", eid: ONBOARDING_EMAIL }]);
  await dashboard.reloadRun(runId);
  await expect(dashboard.runPanel.getByText("Done", { exact: true }).first()).toBeVisible();
  expect(seeded.scripted.writes()).toHaveLength(2);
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

export function retryHireSigner(code: "I9_AUDIT_INCONCLUSIVE" | "I9_SEARCH_INCOMPLETE_RECORD", reason: string) {
  return async ({ dashboard, seeded, page, failures }: TraceFixtures) => {
    const { request, runId, row } = await onboardingStarted({ dashboard, seeded, page, failures });
    const run = await seeded.scripted.drive(runId);
    expect(run.position).toEqual({ at: "step", nodeId: "crm-source" });
    expect(await run.advance()).toEqual({ at: "step", nodeId: "ucpath-source" });
    expect(await run.advance()).toEqual({ at: "step", nodeId: "lookup-source" });
    expect(await run.fail(new I9LookupError(code))).toEqual({ at: "step", nodeId: "crm-source" });
    expect(await run.advance()).toEqual({ at: "step", nodeId: "ucpath-source" });
    expect(await run.advance()).toMatchObject({ at: "settled", outcome: { state: "failed", runId } });
    await expect(row).toContainText("Failed");
    const { rowRevision } = RunDetailWireSchema.parse(await request(`/api/v1/runs/${runId}`));
    const failure = RunDetailSectionResponseSchema.parse(await request(`/api/v1/runs/${runId}/failure`));
    expect(failure).toMatchObject({ section: "failure", payload: { state: "available", value: {
      runId, workflowId: "onboarding", nodeId: "i9-lookup", code: "ONBOARDING_I9_LOOKUP_UNRESOLVED",
      writeState: "not-attempted", display: { observation: reason }, retry: { command: "retry", expectedVersion: rowRevision },
    } } });
    await dashboard.openRun(runId);
    const message = dashboard.runPanel.getByText(`${reason} No changes were made by this step.`, { exact: true });
    const retry = dashboard.runPanel.getByRole("button", { name: "Retry step", exact: true });
    await expect(message).toBeVisible();
    await expect(retry).toBeEnabled();
    await dashboard.expectNoSidewaysScroll();
    const replacement = await retryFromLogs({ dashboard, page, retry, source: { runId, expectedVersion: rowRevision } });
    const detail = RunDetailWireSchema.parse(await request(`/api/v1/runs/${replacement}`));
    expect(detail.header).toMatchObject({ retryOf: runId, status: "queued", workflowId: "onboarding" });
    expect(await (await seeded.scripted.drive(replacement)).finish())
      .toMatchObject({ state: "parked-gate", gateId: ONBOARDING_WRITE_REVIEW_GATE });
    const replacementRow = dashboard.queue.locator(`[data-demo-row-id="${replacement}"]`);
    const attemptsName = /^Attempts for /u;
    const attempts = replacementRow.getByRole("button", { name: attemptsName });
    await expect(attempts).toBeVisible();
    await attempts.focus();
    await expect(attempts).toBeFocused();
    await page.keyboard.press("Enter");
    const originalAttempt = page.getByRole("menu", { name: attemptsName })
      .getByRole("menuitemradio", { name: /^#1(?:\s|$)/u });
    await expect(originalAttempt).toBeVisible();
    await originalAttempt.focus();
    await expect(originalAttempt).toBeFocused();
    await page.keyboard.press("Enter");
    await dashboard.expectRunOpen(runId);
    await expect(message).toBeVisible();
    await expect(retry).toBeHidden();
    expect(seeded.scripted.writes()).toHaveLength(0);
  };
}

async function advanceRetry(page: Page, dialog: Locator) {
  const next = dialog.getByRole("button", { name: "Next", exact: true });
  await expect(next).toBeEnabled();
  await next.focus();
  await expect(next).toBeFocused();
  await page.keyboard.press("Enter");
}

async function dismissPlanningRetry(page: Page, dialog: Locator, retry: Locator) {
  const endpoint = new URL("/api/v1/start-plans", page.url()).href;
  const release = Promise.withResolvers<void>();
  await page.route(endpoint, async route => {
    const response = await route.fetch({ maxRedirects: 0 });
    await release.promise;
    await route.fulfill({ response });
  }, { times: 1 });
  try {
    await retry.focus();
    await expect(retry).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(dialog).toBeVisible();
    await expect(dialog).toBeFocused();
    await advanceRetry(page, dialog);
    const start = dialog.getByRole("button", { name: "Start live run", exact: true });
    await expect(start).toBeEnabled();
    await start.focus();
    await expect(start).toBeFocused();
    const [pending] = await Promise.all([
      page.waitForRequest(request => request.url() === endpoint && request.method() === "POST"),
      page.keyboard.press("Enter"),
    ]);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(retry).toBeFocused();
    const lateReply = page.waitForResponse(response => response.request() === pending);
    release.resolve();
    const response = await lateReply;
    expect(response.ok()).toBe(true);
    StartPlanWireSchema.parse(await response.json());
    await expect(dialog).toBeHidden();
    await expect(retry).toBeFocused();
  } finally {
    release.resolve();
  }
}

async function retryFromLogs({ dashboard, page, retry, source }: {
  dashboard: DashboardPage; page: Page; retry: Locator; source: { runId: string; expectedVersion: number };
}) {
  const commands: unknown[] = [];
  const plans: unknown[] = [];
  page.on("request", request => {
    const path = new URL(request.url()).pathname;
    if (path === "/api/v1/commands") commands.push(request.postDataJSON());
    if (path === "/api/v1/start-plans") plans.push(request.postDataJSON());
  });
  const dialog = page.getByRole("dialog", { name: "Rerun", exact: true });
  await dismissPlanningRetry(page, dialog, retry);
  expect(commands).toEqual([]);
  expect(plans).toHaveLength(1);
  await page.keyboard.press("Space");
  await expect(dialog).toBeFocused();
  await advanceRetry(page, dialog);
  const start = dialog.getByRole("button", { name: "Start live run", exact: true });
  await expect(start).toBeEnabled();
  expect(plans).toHaveLength(1);
  await dashboard.expectNoSidewaysScroll();
  expect(commands).toEqual([]);
  await start.focus();
  await expect(start).toBeFocused();
  const reply = page.waitForResponse(response => new URL(response.url()).pathname === "/api/v1/commands"
    && response.request().method() === "POST");
  await page.keyboard.press("Enter");
  const replacement = singleAppliedRunId(CommandResultSchema.parse(await (await reply).json()));
  await expect(dialog).toBeHidden();
  expect(commands).toEqual([expect.objectContaining({ family: "start", type: "start-run" })]);
  expect(plans).toHaveLength(2);
  for (const plan of plans) expect(StartPlanRequestSchema.parse(plan).rerunSource).toMatchObject(source);
  return replacement;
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
  expect(await run.advance()).toEqual({ at: "step", nodeId: "hire-create" });
  expect(await run.advance()).toEqual({ at: "step", nodeId: "hire-create" });
  expect(await run.parkWrite()).toMatchObject({ at: "settled", outcome: { state: "parked-write" } });
  await expect.poll(async () => RunDetailWireSchema.parse(await request(`/api/v1/runs/${runId}`)).header.status, { message: "the parked write is not Done" }).toBe("blocked");
  const resumed = await fetch(`${seeded.baseUrl}/events/v1?topics=dashboard-day:${seeded.day},run:${runId}`, { headers: resume });
  try { expect(resumed.status, "resuming across the queue snapshot opens a fresh stream").toBe(200); }
  finally { await resumed.body?.cancel(); }
  await dashboard.openRun(runId);
  await dashboard.reloadRun(runId);
  await expect(page.locator(`[data-demo-row-id="${runId}"]`)).toContainText("Write parked");
  expect(seeded.scripted.writes()).toEqual([{ runId, nodeId: "i9-profile-save", eid: ONBOARDING_EMAIL }, { runId, nodeId: "hire-create", eid: ONBOARDING_EMAIL }]);
}
