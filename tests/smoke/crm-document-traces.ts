import { constants, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import JSZip from "jszip";
import { ArtifactRelativePathSchema } from "../../src/models/artifacts/artifacts.js";
import { RunDetailWireSchema } from "../../src/models/dashboard/run-detail.js";
import { seededRequestOver } from "../support/helpers/dashboard/served-fixtures/seeded-scripted-executor.js";
import { crmDocEmail } from "../support/helpers/dashboard/served-fixtures/scripted-workflows.js";
import { expect } from "../support/helpers/dashboard/smoke/scripted-run-fixtures.js";
import { SEEDED_PREFERENCE_WRITE, showLogs } from "../support/helpers/dashboard/smoke/smoke-fixtures.js";
import type { TraceFixtures } from "./employment-traces.js";

const CRM_ARCHIVE_PATH = "July 6/July 6.zip";

function crmDocFiles(directory: string): string[] {
  try { return readdirSync(directory, { recursive: true, encoding: "utf8" }).filter(name => name.endsWith(".zip")); }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
    throw error;
  }
}

async function pickCrmRoster({ dashboard, page }: TraceFixtures) {
  const add = dashboard.dialog.getByRole("button", { name: "Add spreadsheet", exact: true });
  const search = page.getByRole("searchbox", { name: "Find a spreadsheet" });
  const next = dashboard.dialog.getByRole("button", { name: "Next", exact: true });
  await expect(add).toBeEnabled();
  await add.press("Enter");
  await expect(search).toBeFocused();
  await search.fill("Award roster");
  const incompatible = page.getByRole("menuitem", { name: /Award roster\.xlsx/u });
  await expect(incompatible).toBeDisabled();
  await expect(incompatible).toContainText("No worksheet has all required fields");
  await page.keyboard.press("ArrowDown");
  await expect(incompatible).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(incompatible).toBeVisible();
  await expect(next).toBeDisabled();
  await page.keyboard.press("ArrowUp");
  await expect(search).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(search).toBeHidden();
  await expect(add).toBeFocused();
  await expect(dashboard.dialog).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(search).toBeFocused();
  await search.fill("Roster.xlsx");
  const roster = page.getByRole("menuitem", { name: "Roster.xlsx", exact: true });
  await expect(roster).toBeVisible();
  await page.keyboard.press("ArrowDown");
  await expect(incompatible).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(roster).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(search).toBeHidden();
  const worksheets = dashboard.dialog.getByRole("button", { name: "Roster.xlsx worksheets, July 6", exact: true });
  await worksheets.press("Enter");
  const worksheetSearch = page.getByRole("searchbox", { name: "Find a worksheet" });
  await expect(worksheetSearch).toBeFocused();
  await worksheetSearch.fill("July 6");
  await expect(page.getByRole("menuitemcheckbox", { name: "July 6", checked: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(worksheetSearch).toBeHidden();
  await expect(worksheets).toBeFocused();
  await expect(next).toBeEnabled();
}

async function startCrmFromDashboard(fixtures: TraceFixtures, people: string) {
  const { dashboard, seeded, failures } = fixtures;
  failures.allow(SEEDED_PREFERENCE_WRITE, "Choosing a workflow saves a preference; the seeded backend wires no settings executor.");
  seeded.scripted.reviewReference();
  seeded.scripted.rosterReference([[crmDocEmail(people), "Legal", "Fixture"]]);
  await dashboard.open();
  await dashboard.openWorkflow("CRM Document Download");
  const row = dashboard.queue.locator("[data-demo-row-id]");
  await expect(row).toHaveCount(0);
  await dashboard.startRunButton.press("Enter");
  await expect(dashboard.dialog).toBeVisible();
  const input = dashboard.dialog.getByPlaceholder("Enter employee IDs or emails for one batch");
  await input.fill(people);
  await expect(dashboard.dialog.getByRole("button", { name: "Next", exact: true })).toBeDisabled();
  await pickCrmRoster(fixtures);
  await input.press("Enter");
  await expect(dashboard.dialog.getByText("This workflow does not support dry runs.", { exact: true })).toBeVisible();
  await expect(dashboard.dialog.getByRole("switch", { name: "Dry run" })).toHaveCount(0);
  const start = dashboard.dialog.getByRole("button", { name: "Start run", exact: true });
  await expect(start).toBeEnabled();
  await start.press("Enter");
  await expect(dashboard.dialog).toBeHidden();
  await expect(row).toHaveCount(1);
  const runId = await row.getAttribute("data-demo-row-id");
  if (runId === null) throw new Error("the started CRM run has no row identity");
  return { runId, row: dashboard.queue.locator(`[data-demo-row-id="${runId}"]`) };
}

async function verifyCrmArchive(seeded: TraceFixtures["seeded"], runId: string, displayedPath: string) {
  const publishedPath = ArtifactRelativePathSchema.parse(displayedPath);
  expect(publishedPath, "Logs shows the run-relative archive destination").toBe(`${runId}/${CRM_ARCHIVE_PATH}`);
  const directory = realpathSync(seeded.scripted.documentsDirectory());
  expect(crmDocFiles(directory)).toEqual([publishedPath]);
  const archivePath = join(directory, publishedPath);
  expect(realpathSync(archivePath)).toBe(archivePath);
  const bytes = readFileSync(archivePath, { flag: constants.O_RDONLY | constants.O_NOFOLLOW });
  const zip = await JSZip.loadAsync(bytes);
  const first = "Fixture, Legal EID/Signed Offer Letter.pdf";
  expect(Object.keys(zip.files)).toEqual([first]);
  expect(await zip.file(first)?.async("string")).toBe("%PDF-1.7 synthetic 10000001");
}

export async function downloadDocuments({ dashboard, seeded, page, failures }: TraceFixtures) {
  const request = seededRequestOver(seeded.baseUrl);
  const { runId, row } = await startCrmFromDashboard({ dashboard, seeded, page, failures }, "10000001");
  const status = async () => RunDetailWireSchema.parse(await request(`/api/v1/runs/${runId}`)).header.status;
  await expect(row.locator("[data-demo-row-title]")).toHaveText("1 person");
  const run = await seeded.scripted.drive(runId);
  expect(run.position).toEqual({ at: "step", nodeId: "document-records" });
  await expect.poll(status, { message: "the held run is running" }).toBe("running");
  await expect(row).toContainText("Running");
  expect(await run.advance()).toEqual({ at: "step", nodeId: "document-pdfs" });
  expect(crmDocFiles(seeded.scripted.documentsDirectory())).toHaveLength(0);
  expect(await run.advance()).toMatchObject({ at: "settled", outcome: { state: "done" } });
  await expect.poll(status, { message: "the finished run is done" }).toBe("done");
  await expect(row).toContainText("Done");
  await dashboard.openRun(runId);
  await expect(dashboard.runPanel.getByText("Done", { exact: true }).first()).toBeVisible();
  await showLogs(dashboard.runPanel);
  const logs = dashboard.runPanel.getByRole("region", { name: "Run logs", exact: true });
  await expect(logs).toBeVisible();
  await dashboard.runPanel.getByRole("button", { name: /^Package worksheet archives · /u }).press("Enter");
  const packaging = logs.getByRole("region", { name: "Package worksheet archives", exact: true });
  for (const [label, value] of [["Worksheet archives", "1"], ["People", "1"], ["PDF documents", "1"]] as const) {
    const field = packaging.locator("[data-log-field]").filter({ has: page.getByText(label, { exact: true }) });
    const definition = field.getByRole("definition");
    await expect(definition).toBeVisible();
    await expect(definition).toHaveText(value);
  }
  const archive = packaging.locator("[data-log-field]").filter({ has: page.getByText("Archive path in Documents", { exact: true }) }).getByRole("definition");
  await expect(archive).toBeVisible();
  await expect(archive).toHaveText(`${runId}/${CRM_ARCHIVE_PATH}`);
  await verifyCrmArchive(seeded, runId, await archive.innerText());
  expect(seeded.scripted.writes()).toHaveLength(0);
}

export async function cancelDownload({ dashboard, seeded, page, failures }: TraceFixtures) {
  const request = seededRequestOver(seeded.baseUrl);
  const { runId, row } = await startCrmFromDashboard({ dashboard, seeded, page, failures }, "10000001");
  const run = await seeded.scripted.drive(runId);
  expect(run.position).toEqual({ at: "step", nodeId: "document-records" });
  expect(await run.advance()).toEqual({ at: "step", nodeId: "document-pdfs" });
  await expect(row).toContainText("Running");
  expect(crmDocFiles(seeded.scripted.documentsDirectory())).toHaveLength(0);
  await row.hover();
  await row.getByRole("button", { name: "Cancel run", exact: true }).press("Enter");
  const confirm = page.getByRole("dialog", { name: "Cancel this run?", exact: true });
  await confirm.getByRole("button", { name: "Cancel the run", exact: true }).press("Enter");
  await expect(confirm).toBeHidden();
  await expect(row).toHaveAttribute("aria-label", "1 person — cancelling");
  expect(await run.advance()).toMatchObject({ at: "settled", outcome: { state: "abandoned", runId } });
  await expect(row).toContainText("Cancelled");
  expect(RunDetailWireSchema.parse(await request(`/api/v1/runs/${runId}`)).header.status).toBe("cancelled");
  await expect(dashboard.queue.locator("[data-demo-row-id]")).toHaveCount(1);
  expect(seeded.scripted.writes()).toHaveLength(0);
  expect(crmDocFiles(seeded.scripted.documentsDirectory())).toHaveLength(0);
}

export async function failDownload({ dashboard, seeded, page, failures }: TraceFixtures) {
  const { runId } = await startCrmFromDashboard({ dashboard, seeded, page, failures }, "10000002");
  await dashboard.openRun(runId);
  const run = await seeded.scripted.drive(runId);
  expect(await run.advance()).toEqual({ at: "step", nodeId: "document-pdfs" });
  expect(await run.fail()).toMatchObject({ at: "settled" });
  await expect(dashboard.runPanel.getByText("Failed", { exact: true }).first()).toBeVisible();
  expect(seeded.scripted.writes()).toHaveLength(0);
  expect(crmDocFiles(seeded.scripted.documentsDirectory())).toHaveLength(0);
}
