import { randomUUID } from "node:crypto";
import { SEEDED_NOW } from "../support/helpers/dashboard/served-fixtures/seeded-bff.js";
import { answerScriptedGate, seededRequestOver, startScriptedRun } from "../support/helpers/dashboard/served-fixtures/seeded-scripted-executor.js";
import { ONBOARDING_EMAIL, ONBOARDING_SCRIPT, SEPARATIONS_SCRIPT } from "../support/helpers/dashboard/served-fixtures/scripted-workflows.js";
import { COMPOSITION_EID } from "../support/helpers/separations-composition-fixtures.js";
import { RunDetailSectionResponseSchema, RunDetailWireSchema } from "../../src/models/dashboard/run-detail.js";
import { I9LookupError } from "../../src/models/systems/i9/read-section2-signer.js";
import { operatorFailureSentence } from "../../src/models/failures/error-catalog.js";
import { CommandResultSchema } from "../../src/rules/commands/commands.js";
import { DashboardStreamEnvelopeSchema } from "../../src/models/dashboard/subscription.js";
import { createDashboardTransport } from "../../src/dashboard/client/transport.js";
import type { SeededServer } from "../support/helpers/dashboard/served-fixtures/seeded-bff.js";
import type { Page } from "@playwright/test";
import { arrowTo, retryFromLogs, shapeSignerStream, tabTo, watchLaunches, WITHHELD_PROFILE, WITHHELD_SIGNER } from "../support/helpers/dashboard/smoke/signer-keyboard.js";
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

const i9Writes = (runId: string) => [
  { runId, nodeId: "i9-profile-save", eid: ONBOARDING_EMAIL },
  { runId, nodeId: "i9-remote-create", eid: ONBOARDING_EMAIL },
];
const hireWrites = (runId: string) => [...i9Writes(runId), { runId, nodeId: "hire-create", eid: ONBOARDING_EMAIL }];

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
  expect(seeded.scripted.writes()).toEqual(i9Writes(runId));
  expect(await resumed.advance()).toEqual({ at: "step", nodeId: "hire-create" });
  expect(seeded.scripted.writes()).toEqual(hireWrites(runId));
  expect(await resumed.advance()).toMatchObject({ at: "settled", outcome: { state: "done" } });
  await expect(row).toContainText("Done");
  await expect(row).not.toContainText("Running");
  expect(seeded.scripted.writes()).toEqual(hireWrites(runId));
  await dashboard.reloadRun(runId);
  await expect(dashboard.runPanel.getByText("Done", { exact: true }).first()).toBeVisible();
  expect(seeded.scripted.writes()).toHaveLength(3);
  expect(seeded.scripted.writes()).toEqual(hireWrites(runId));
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

type SignerFailure = "I9_AUDIT_INCONCLUSIVE" | "I9_SEARCH_INCOMPLETE_RECORD";
const AUDIT_REASON = "The I-9 audit did not establish whether Section 2 was signed. No profile was created.";

async function failSigner(fixtures: TraceFixtures, code: SignerFailure, reason: string) {
  const { request, runId, row } = await onboardingStarted(fixtures);
  const run = await fixtures.seeded.scripted.drive(runId);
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
  if (failure.section !== "failure" || failure.payload.state !== "available" || failure.payload.value.display === undefined) {
    throw new Error("Expected an available signer failure display");
  }
  const { title, lastCompleted } = failure.payload.value.display;
  if (lastCompleted === undefined) throw new Error("Expected a completed step before the signer failure");
  return { request, runId, row, rowRevision, title, lastCompleted };
}

async function openSignerLogs({ dashboard, page }: Pick<TraceFixtures, "dashboard" | "page">, { row, runId }: Awaited<ReturnType<typeof failSigner>>) {
  await tabTo(page, row.locator("[data-queue-open]"));
  await page.keyboard.press("Enter");
  await dashboard.expectRunOpen(runId);
}

export function retryHireSigner(code: SignerFailure, reason: string) {
  return async ({ dashboard, seeded, page, failures }: TraceFixtures) => {
    const failed = await failSigner({ dashboard, seeded, page, failures }, code, reason);
    const { request, runId, rowRevision, title } = failed;
    await openSignerLogs({ dashboard, page }, failed);
    const card = dashboard.runPanel.getByRole("form", { name: title, exact: true });
    const message = card.getByText(`${reason} No changes were made by this step.`, { exact: true });
    const retry = card.getByRole("button", { name: "Retry step", exact: true });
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
    await tabTo(page, attempts);
    await page.keyboard.press("ArrowDown");
    const menu = page.getByRole("menu", { name: attemptsName });
    await expect(menu).toBeVisible();
    const latestAttempt = menu.getByRole("menuitemradio", { name: /^#2(?:\s|$)/u });
    await expect(latestAttempt).toBeChecked();
    await arrowTo(page, latestAttempt);
    const originalAttempt = menu.getByRole("menuitemradio", { name: /^#1(?:\s|$)/u });
    await expect(originalAttempt).toBeVisible();
    await page.keyboard.press("ArrowDown");
    await expect(originalAttempt).toBeFocused();
    await page.keyboard.press("Enter");
    await dashboard.expectRunOpen(runId);
    await expect(message).toBeVisible();
    await expect(retry).toBeHidden();
    expect(seeded.scripted.writes()).toHaveLength(0);
  };
}

export function signerFallback(variant: "unverified" | "older") {
  return async ({ dashboard, page, seeded, failures }: TraceFixtures) => {
    const failed = await failSigner({ dashboard, page, seeded, failures }, "I9_AUDIT_INCONCLUSIVE", AUDIT_REASON);
    await shapeSignerStream(page, failed.runId, failed.rowRevision, variant);
    await openSignerLogs({ dashboard, page }, failed);
    const fallback = operatorFailureSentence("ONBOARDING_I9_LOOKUP_UNRESOLVED");
    const message = page.getByText(`${fallback} No changes were made by this step.`, { exact: true });
    const card = dashboard.runPanel.getByRole("form").filter({ has: message });
    await expect(card).toBeVisible();
    await expect(card.getByRole("button", { name: "Retry step", exact: true })).toBeEnabled();
    if (variant === "unverified") {
      await expect(card.getByRole("heading", { name: failed.title, exact: true })).toBeVisible();
      await expect(card.getByText("While trying to")).toHaveCount(0);
      await expect(card.getByText(`Last completed · ${failed.lastCompleted}`, { exact: true })).toBeVisible();
    }
    await expect(card).not.toContainText(AUDIT_REASON);
    await expect(card).not.toContainText(WITHHELD_SIGNER);
    await expect(card).not.toContainText(WITHHELD_PROFILE);
    expect(seeded.scripted.writes()).toHaveLength(0);
  };
}

export async function dismissStaleSignerRetry({ dashboard, page, seeded, failures }: TraceFixtures) {
  const failed = await failSigner({ dashboard, page, seeded, failures }, "I9_AUDIT_INCONCLUSIVE", AUDIT_REASON);
  const { request, runId, rowRevision } = failed;
  await shapeSignerStream(page, runId, rowRevision, "stale");
  await openSignerLogs({ dashboard, page }, failed);
  const retry = page.getByRole("button", { name: "Retry step", exact: true, includeHidden: true });
  await tabTo(page, retry);
  const opener = await retry.evaluateHandle(node => node);
  const launches = watchLaunches(page);
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Rerun", exact: true });
  await expect(dialog).toBeFocused();
  const renamed = CommandResultSchema.parse(await request("/api/v1/commands", {
    commandId: randomUUID(), requestedAt: SEEDED_NOW, requestedBy: "local-operator", source: "queue",
    family: "run", type: "rename", target: { runId, expectedVersion: rowRevision }, payload: { displayName: "Renamed signer fixture" },
  }));
  expect(renamed.state).toBe("applied");
  await expect(failed.row).toContainText("Renamed signer fixture");
  await expect(retry).toBeVisible();
  await expect(retry).toBeDisabled();
  expect(await retry.evaluate((node, original) => node === original, opener)).toBe(true);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(dashboard.startRunButton).toBeFocused();
  await expect(retry).toBeDisabled();
  expect(launches).toEqual({ commands: [], plans: [] });
  expect(seeded.scripted.writes()).toHaveLength(0);
  await opener.dispose();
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
  expect(seeded.scripted.writes()).toEqual(hireWrites(runId));
  await expect.poll(async () => RunDetailWireSchema.parse(await request(`/api/v1/runs/${runId}`)).header.status, { message: "the parked write is not Done" }).toBe("blocked");
  const resumed = await fetch(`${seeded.baseUrl}/events/v1?topics=dashboard-day:${seeded.day},run:${runId}`, { headers: resume });
  try { expect(resumed.status, "resuming across the queue snapshot opens a fresh stream").toBe(200); }
  finally { await resumed.body?.cancel(); }
  await dashboard.openRun(runId);
  await dashboard.reloadRun(runId);
  await expect(page.locator(`[data-demo-row-id="${runId}"]`)).toContainText("Write parked");
  expect(seeded.scripted.writes()).toEqual(hireWrites(runId));
}
