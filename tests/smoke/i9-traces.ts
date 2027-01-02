import { access } from "node:fs/promises";
import { join } from "node:path";
import readXlsxFile from "read-excel-file/node";
import type { Locator } from "@playwright/test";
import { DashboardDayWireSchema } from "../../src/models/dashboard/projection.js";
import { RunDetailWireSchema } from "../../src/models/dashboard/run-detail.js";
import { appliedRunIds } from "../support/fixtures/operator-command-fixtures.js";
import { SEEDED_NOW, type SeededServer } from "../support/helpers/dashboard/served-fixtures/seeded-bff.js";
import { seededRequestOver, startScriptedRun } from "../support/helpers/dashboard/served-fixtures/seeded-scripted-executor.js";
import { I9_CHECK_START_SCRIPT } from "../support/helpers/dashboard/served-fixtures/scripted-workflows.js";
import { SEEDED_PREFERENCE_WRITE } from "../support/helpers/dashboard/smoke/smoke-fixtures.js";
import { expect } from "../support/helpers/dashboard/smoke/scripted-run-fixtures.js";
import type { TraceFixtures } from "./employment-traces.js";

async function startI9ToReview(seeded: SeededServer, request: ReturnType<typeof seededRequestOver>, subject = "10000001,10000002"): Promise<string> {
  const submission = await seeded.scripted.submission(I9_CHECK_START_SCRIPT, subject);
  const runId = await startScriptedRun(request, SEEDED_NOW, "", { reference: seeded.scripted.i9Reference(), script: I9_CHECK_START_SCRIPT, submission });
  for (const _review of subject.split(",")) {
    const parked = await seeded.scripted.drive(runId);
    expect(parked.position).toMatchObject({ at: "settled", outcome: { state: "parked-gate", gateId: "approve-records" } });
  }
  return runId;
}

async function openI9({ dashboard, seeded, page, failures }: TraceFixtures) {
  const request = seededRequestOver(seeded.baseUrl);
  failures.allow(SEEDED_PREFERENCE_WRITE, "Choosing a workflow saves a preference; the seeded backend wires no settings executor.");
  await dashboard.open();
  await dashboard.openWorkflow("I-9 Check");
  const runId = await startI9ToReview(seeded, request);
  const row = page.locator(`[data-demo-row-id="${runId}"]`);
  await expect(row).toBeVisible();
  await dashboard.openRun(runId);
  expect(seeded.scripted.writes()).toHaveLength(0);

  await seeded.scripted.approveOcrReviews(request, SEEDED_NOW, runId);
  const run = await seeded.scripted.drive(runId);
  expect(run.position).toEqual({ at: "step", nodeId: "identifier-match" });
  return { runId, row, run, request };
}

export async function checkI9({ dashboard, seeded, page, failures }: TraceFixtures) {
  const { runId, row, run } = await openI9({ dashboard, seeded, page, failures });
  await expect(row).toContainText("Running");
  expect(await run.advance()).toEqual({ at: "step", nodeId: "identifier-match" });
  expect(seeded.scripted.writes()).toHaveLength(0);
  expect(await run.advance()).toMatchObject({ at: "settled", outcome: { state: "done" } });
  await expect(row).toContainText("Done");
  await expect(row).not.toContainText("Running");
  await expectTracker(seeded, runId);

  await dashboard.reloadRun(runId);
  await expect(dashboard.runPanel.getByText("Done", { exact: true }).first()).toBeVisible();
  expect(seeded.scripted.writes()).toHaveLength(1);
}

async function expectTracker(seeded: SeededServer, runId: string) {
  expect(seeded.scripted.writes()).toEqual([{ runId, nodeId: "save-workbook", eid: "" }]);
  const tracker = (await readXlsxFile(join(seeded.scripted.documentsDirectory(), "i9-check-tracker.xlsx"))).find(sheet => sheet.sheet === "I-9 Check");
  expect(tracker?.data.slice(1).map(cells => [cells[0], cells[2], cells[5], cells[6]])).toEqual([
    ["Example, Avery", "10000001", "Yes", "Keep"], ["Example, Blair", "10000002", "Yes", "Keep"]]);
}

async function expectUnpublished(seeded: SeededServer) {
  expect(seeded.scripted.writes()).toHaveLength(0);
  await expect(access(join(seeded.scripted.documentsDirectory(), "i9-check-tracker.xlsx"))).rejects.toMatchObject({ code: "ENOENT" });
}

async function showPeople(row: Locator) {
  const toggle = row.locator("[data-queue-chevron]");
  if (await toggle.getAttribute("aria-expanded") === "false") await toggle.click();
  const members = row.locator("[data-queue-members]");
  await expect(members).toBeVisible();
  const more = members.getByRole("button", { name: /^Show \d+ more$/u });
  if (await more.isVisible()) await more.click();
}

async function expectBlocked(seeded: SeededServer, row: Locator, runId: string, failedId: string) {
  const request = seededRequestOver(seeded.baseUrl);
  const { queueSurfaces } = DashboardDayWireSchema.parse(await request(`/api/v1/dashboard?day=${seeded.day}`));
  expect(queueSurfaces.find(surface => surface.runId === runId)).toMatchObject({ status: "blocked", cardLine: "Partial" });
  const people = queueSurfaces.filter(surface => surface.parent?.runId === runId && surface.workflowId === "i9-check");
  expect(people).toHaveLength(2);
  const failedPerson = people.find(person => person.runId === failedId);
  expect(failedPerson).toMatchObject({ status: "failed" });
  expect(failedPerson?.actions).toContainEqual(expect.objectContaining({ key: "retry-member", kind: "command", command: "retry" }));
  const sibling = people.find(person => person.runId !== failedId);
  if (sibling?.status !== "done") throw new Error("the first person did not finish");

  await expect(row).toContainText("Partial");
  await expect(row).not.toContainText("Running");
  await showPeople(row);
  const failed = row.locator(`[data-demo-row-id="${failedId}"]`);
  await expect(failed).toContainText("Failed");
  await failed.hover();
  const retry = failed.getByRole("button", { name: "Retry failed member", exact: true });
  await expect(retry).toBeEnabled();
  await expect(row.locator(`[data-demo-row-id="${sibling.runId}"]`)).toBeVisible();
  await expectUnpublished(seeded);
  return { retry, siblingId: sibling.runId };
}

export async function failI9({ dashboard, seeded, page, failures }: TraceFixtures) {
  const { runId, row, run, request } = await openI9({ dashboard, seeded, page, failures });
  expect(await run.advance()).toEqual({ at: "step", nodeId: "identifier-match" });
  await expectUnpublished(seeded);
  const failed = await run.fail();
  if (failed.at !== "settled" || failed.outcome.state !== "failed") throw new Error("the second person did not fail");
  const failedId = failed.outcome.runId;
  expect(failedId).not.toBe(runId);
  const before = await expectBlocked(seeded, row, runId, failedId);
  await dashboard.reloadRun(runId);
  const { retry, siblingId } = await expectBlocked(seeded, row, runId, failedId);
  expect(siblingId).toBe(before.siblingId);

  const command = await dashboard.holdCommands("retry");
  await retry.click();
  command.release();
  const affected = appliedRunIds(await command.result());
  expect(affected).toContain(failedId);
  const replacements = affected.filter(id => id !== runId && id !== failedId);
  expect(replacements).toHaveLength(1);
  const [replacement] = replacements;
  if (replacement === undefined) throw new Error("Retry queued no replacement");
  const detail = async () => RunDetailWireSchema.parse(await request(`/api/v1/runs/${replacement}`)).header;
  expect(await detail()).toMatchObject({ parentRunId: runId, retryOf: failedId, status: "queued" });
  const resumed = await seeded.scripted.drive(runId);
  expect(resumed.position).toEqual({ at: "step", nodeId: "identifier-match" });
  await expectUnpublished(seeded);
  expect(await resumed.advance()).toMatchObject({ at: "settled", outcome: { state: "done", runId } });
  await expect(row).toContainText("Done");
  await expect(row).not.toContainText(/Failed|Partial|Running/iu);
  await showPeople(row);
  await expect(row.locator(`[data-demo-row-id="${replacement}"]`)).toBeVisible();
  await expect(row.locator(`[data-demo-row-id="${siblingId}"]`)).toBeVisible();
  await expect(row).not.toContainText(/Failed|Partial|Running/iu);
  await expect(retry).toHaveCount(0);
  expect((await detail()).status).toBe("done");
  expect(command.sent()).toBe(1);
  await expectTracker(seeded, runId);
}
