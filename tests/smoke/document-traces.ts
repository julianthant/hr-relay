import { SEEDED_NOW } from "../support/helpers/dashboard/served-fixtures/seeded-bff.js";
import { seededRequestOver, startScriptedRun } from "../support/helpers/dashboard/served-fixtures/seeded-scripted-executor.js";
import { CRM_DOC_DOWNLOAD_SCRIPT, crmDocEmail, EMERGENCY_CONTACT_SCRIPT, I9_CHECK_START_SCRIPT, PERSON_LOOKUP_SCRIPT } from "../support/helpers/dashboard/served-fixtures/scripted-workflows.js";
import { EC_PEOPLE } from "../support/helpers/dashboard/served-fixtures/scripted-pdf-workflows.js";
import type { Locator } from "@playwright/test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { RunDetailWireSchema } from "../../src/models/dashboard/run-detail.js";
import type { SeededServer } from "../support/helpers/dashboard/served-fixtures/seeded-bff.js";
import readXlsxFile from "read-excel-file/node";
import { SEEDED_PREFERENCE_WRITE } from "../support/helpers/dashboard/smoke/smoke-fixtures.js";
import { expect } from "../support/helpers/dashboard/smoke/scripted-run-fixtures.js";
import type { TraceFixtures } from "./employment-traces.js";

export async function lookupPerson({ dashboard, seeded, page, failures }: TraceFixtures) {
  const request = seededRequestOver(seeded.baseUrl);
  failures.allow(SEEDED_PREFERENCE_WRITE, "Choosing a workflow saves a preference; the seeded backend wires no settings executor.");
  await dashboard.open();
  await dashboard.openWorkflow("Person Lookup");
  const runId = await startScriptedRun(request, SEEDED_NOW, "10000001", { script: PERSON_LOOKUP_SCRIPT });
  const row = page.locator(`[data-demo-row-id="${runId}"]`);
  await expect(row).toBeVisible();
  const run = await seeded.scripted.drive(runId);
  await expect(row).toContainText("Running");
  expect(run.position).toMatchObject({ at: "step" });
  let position = run.position;
  while (position.at === "step") position = await run.advance();
  expect(position).toMatchObject({ at: "settled", outcome: { state: "done" } });
  await expect(row).toContainText("Done");
  expect(seeded.scripted.writes()).toHaveLength(0);
}

const crmDocFiles = (directory: string): string[] => { try { return readdirSync(directory, { recursive: true, encoding: "utf8" }).filter(name => name.endsWith(".zip")); } catch { return []; } };

async function openHiddenRun(page: TraceFixtures["page"], baseUrl: string, day: string, runId: string): Promise<void> {
  const url = new URL("/", baseUrl);
  url.searchParams.set("day", day);
  url.searchParams.set("run", runId);
  await page.goto(url.toString());
}

export async function downloadDocuments({ dashboard, seeded, page, failures }: TraceFixtures) {
  const request = seededRequestOver(seeded.baseUrl);
  const status = async (runId: string) => RunDetailWireSchema.parse(await request(`/api/v1/runs/${runId}`)).header.status;
  failures.allow(SEEDED_PREFERENCE_WRITE, "Choosing a workflow saves a preference; the seeded backend wires no settings executor.");
  const roster = seeded.scripted.rosterReference([[crmDocEmail("10000001"), "Legal", "Fixture"]]);
  const runId = await startScriptedRun(request, SEEDED_NOW, "10000001", { reference: roster, script: CRM_DOC_DOWNLOAD_SCRIPT });
  await openHiddenRun(page, seeded.baseUrl, seeded.day, runId);
  await dashboard.expectRunOpen(runId);
  const run = await seeded.scripted.drive(runId);
  expect(run.position).toEqual({ at: "step", nodeId: "document-records" });
  await expect.poll(() => status(runId), { message: "the held run is running" }).toBe("running");
  expect(await run.advance()).toEqual({ at: "step", nodeId: "document-pdfs" });
  expect(crmDocFiles(seeded.scripted.documentsDirectory())).toHaveLength(0);
  expect(await run.advance()).toMatchObject({ at: "settled", outcome: { state: "done" } });
  await expect.poll(() => status(runId), { message: "the finished run is done" }).toBe("done");
  await expect(dashboard.runPanel.getByText("Done", { exact: true }).first()).toBeVisible();
  expect(seeded.scripted.writes()).toHaveLength(0);
  expect(crmDocFiles(seeded.scripted.documentsDirectory())).toEqual(["July 6/July 6.zip"]);
}

export async function failDownload({ dashboard, seeded, page, failures }: TraceFixtures) {
  const request = seededRequestOver(seeded.baseUrl);
  failures.allow(SEEDED_PREFERENCE_WRITE, "Choosing a workflow saves a preference; the seeded backend wires no settings executor.");
  const roster = seeded.scripted.rosterReference([[crmDocEmail("10000002"), "Legal", "Fixture"]]);
  const runId = await startScriptedRun(request, SEEDED_NOW, "10000002", { reference: roster, script: CRM_DOC_DOWNLOAD_SCRIPT });
  await openHiddenRun(page, seeded.baseUrl, seeded.day, runId);
  await dashboard.expectRunOpen(runId);
  const run = await seeded.scripted.drive(runId);
  expect(await run.advance()).toEqual({ at: "step", nodeId: "document-pdfs" });
  expect(await run.fail()).toMatchObject({ at: "settled" });
  await expect(dashboard.runPanel.getByText("Failed", { exact: true }).first()).toBeVisible();
  expect(seeded.scripted.writes()).toHaveLength(0);
  expect(crmDocFiles(seeded.scripted.documentsDirectory())).toHaveLength(0);
}

async function startEmergencyContact(seeded: SeededServer, failures: TraceFixtures["failures"], people: string) {
  const request = seededRequestOver(seeded.baseUrl);
  failures.allow(SEEDED_PREFERENCE_WRITE, "Choosing a workflow saves a preference; the seeded backend wires no settings executor.");
  const submission = await seeded.scripted.submission(EMERGENCY_CONTACT_SCRIPT, people);
  const runId = await startScriptedRun(request, SEEDED_NOW, people, { reference: seeded.scripted.ocrRosterReference(), script: EMERGENCY_CONTACT_SCRIPT, submission });
  return runId;
}

const CONTACT_ADDRESS = { "Address 1": "123 Example Street", "Address 2": "Unit 4", City: "Example City", State: "CA", "Postal code": "90001", Country: "United States" } as const;

async function reviewContact(review: Locator, position: number, eid: string) {
  const record = review.getByRole("region", { name: `Record ${String(position)}`, exact: true });
  const enter = async (input: Locator, value: string) => {
    await input.fill(value);
    await expect(input).toHaveValue(value);
  };
  await expect(record.locator("[data-ocr-review-heading]"), `Record ${String(position)} belongs to ${eid}`).toHaveText(EC_PEOPLE[eid]);
  await enter(record.getByRole("textbox", { name: "Employee ID (EID)", exact: true }), eid);
  const address = record.getByRole("group", { name: "Reviewed contact address", exact: true });
  const mode = address.getByRole("combobox", { name: "Contact address mode", exact: true });
  await mode.click();
  await review.page().getByRole("option", { name: "Separate contact address", exact: true }).click();
  await expect(mode).toHaveAttribute("data-value", "explicit");
  for (const [label, value] of Object.entries(CONTACT_ADDRESS)) await enter(address.getByRole("textbox", { name: label, exact: true }), value);
}

async function openRecords({ dashboard, page }: Pick<TraceFixtures, "dashboard" | "page">, count: number) {
  await dashboard.runPanel.getByRole("button", { name: "More actions", exact: true }).click();
  await page.getByRole("menuitem", { name: `Records (${String(count)})`, exact: true }).click();
  return page.getByRole("dialog", { name: /^Review records/u });
}

async function approveContacts({ dashboard, page }: Pick<TraceFixtures, "dashboard" | "page">, people: readonly string[]) {
  const review = await openRecords({ dashboard, page }, people.length);
  const approve = review.getByRole("button", { name: "Approve records", exact: true });
  await expect(approve, "an unreviewed contact cannot be approved").toBeDisabled();
  for (const [index, eid] of people.entries()) await reviewContact(review, index + 1, eid);
  await expect(review.getByText(`${String(people.length)} selected for approval`, { exact: true })).toBeVisible();
  await expect(approve, "every reviewed contact is saved and can be approved").toBeEnabled();
  await approve.click();
  await expect(review.getByText("Approved", { exact: true })).toHaveCount(people.length);
  await page.keyboard.press("Escape");
  await expect(review).toHaveCount(0);
}

async function parkAtReview(seeded: SeededServer, runId: string) {
  const parked = await seeded.scripted.drive(runId);
  let position = parked.position;
  while (position.at === "step") position = await parked.advance();
  expect(position).toMatchObject({ at: "settled", outcome: { state: "parked-gate", gateId: "approve-records" } });
}

async function releaseEmergencyContact({ dashboard, seeded, page }: Pick<TraceFixtures, "dashboard" | "seeded" | "page">, runId: string, people: readonly string[]) {
  await parkAtReview(seeded, runId);
  await approveContacts({ dashboard, page }, people);
  return seeded.scripted.drive(runId);
}

async function watchCardLayout(review: Locator) {
  const layouts = await review.getByLabel("Record review cards", { exact: true }).evaluateHandle(list => {
    const seen = { text: new Set<string>(), checkbox: new Set<string>() };
    const record = () => {
      const origin = list.getBoundingClientRect().top - list.scrollTop;
      const cards = [...list.querySelectorAll("[data-review-record-id]")].map(card => {
        const box = card.getBoundingClientRect(), name = card.querySelector("[data-ocr-review-heading]")?.getBoundingClientRect();
        return [box.top - origin, box.height, name?.left, name === undefined ? undefined : name.top - origin, name?.height];
      });
      const held = list.querySelector('[aria-label="Record selection"] [role="checkbox"]') === null;
      seen[held ? "text" : "checkbox"].add(JSON.stringify(cards));
    };
    record();
    new MutationObserver(record).observe(list, { subtree: true, childList: true, attributes: true, characterData: true });
    return seen;
  });
  return () => layouts.evaluate(({ text, checkbox }) => ({ text: [...text], checkbox: [...checkbox] }));
}

export async function repairContactAddress({ dashboard, seeded, page, failures }: TraceFixtures) {
  await dashboard.open();
  await dashboard.openWorkflow("Emergency Contact");
  const runId = await startEmergencyContact(seeded, failures, "10800000,10800001");
  await expect(page.locator(`[data-demo-row-id="${runId}"]`)).toBeVisible();
  await dashboard.openRun(runId);
  await parkAtReview(seeded, runId);
  const review = await openRecords({ dashboard, page }, 2);
  const record = review.getByRole("region", { name: "Record 1", exact: true });
  const address = record.getByRole("group", { name: "Reviewed contact address", exact: true });
  const street = address.getByRole("textbox", { name: "Address 1", exact: true });
  const states = review.getByText(/^(?:Selected|Not selected)$/u);
  await address.getByRole("combobox", { name: "Contact address mode", exact: true }).click();
  await page.getByRole("option", { name: "Separate contact address", exact: true }).click();
  await record.getByRole("group", { name: "Emergency Information", exact: true }).getByRole("textbox", { name: "Street Address", exact: true }).fill("9 Sample Road");
  await street.fill("123 Example Street");
  await expect(states, "each record shows its selection while the repair waits").toHaveCount(2);
  const layouts = await watchCardLayout(review);
  await street.press("End");
  await street.press("s");
  await expect.poll(async () => (await layouts()).checkbox.length, { message: "typing brings the checkboxes back" }).toBeGreaterThan(0);
  await expect(states, "a pause shows the selection as text again").toHaveCount(2);
  const { text, checkbox } = await layouts();
  expect(text, "every card keeps one layout while its selection shows as text").toHaveLength(1);
  expect(checkbox, "no card or name moves or changes height when the checkbox returns").toEqual(text);
}

export async function saveContacts({ dashboard, seeded, page, failures }: TraceFixtures) {
  await dashboard.open();
  await dashboard.openWorkflow("Emergency Contact");
  const runId = await startEmergencyContact(seeded, failures, "10800000,10800001");
  const row = page.locator(`[data-demo-row-id="${runId}"]`);
  await expect(row).toBeVisible();
  await dashboard.openRun(runId);
  const run = await releaseEmergencyContact({ dashboard, seeded, page }, runId, ["10800000", "10800001"]);
  expect(seeded.scripted.writes()).toHaveLength(0);
  const trail: string[] = [];
  let position = run.position;
  while (position.at === "step") {
    trail.push(position.nodeId);
    if (trail.length === 2) expect(seeded.scripted.writes(), "nothing is saved before the first person's Save step runs").toHaveLength(0);
    position = await run.advance();
  }
  expect(trail).toEqual(Array.from({ length: 2 }, () => ["read-contacts", "contact-preview", "contact-preview", "contact-preview"]).flat());
  expect(position).toMatchObject({ at: "settled", outcome: { state: "done", runId } });
  await expect(row).toContainText("Done");
  await expect(row).toContainText("2 of 2 done");
  const writes = seeded.scripted.writes();
  expect(writes.map(write => write.eid).sort()).toEqual(["10800000", "10800001"]);
  expect(new Set(writes.map(write => write.runId)).size).toBe(2);
  expect(writes.every(write => write.nodeId === "contact-preview" && write.runId !== runId)).toBe(true);
  await dashboard.reloadRun(runId);
  await expect(dashboard.runPanel.getByText("Done", { exact: true }).first()).toBeVisible();
  expect(seeded.scripted.writes()).toEqual(writes);
}

export async function failContact({ dashboard, seeded, page, failures }: TraceFixtures) {
  await dashboard.open();
  await dashboard.openWorkflow("Emergency Contact");
  const runId = await startEmergencyContact(seeded, failures, "10800000");
  const row = page.locator(`[data-demo-row-id="${runId}"]`);
  await expect(row).toBeVisible();
  await dashboard.openRun(runId);
  const run = await releaseEmergencyContact({ dashboard, seeded, page }, runId, ["10800000"]);
  expect(run.position).toEqual({ at: "step", nodeId: "read-contacts" });
  expect(await run.fail()).toMatchObject({ at: "settled" });
  await expect(row.locator('[data-queue-mark="failed"]')).toBeVisible();
  await expect(row).toContainText("1 of 1 ended");
  await expect(row).toContainText("Failed");
  expect(seeded.scripted.writes()).toHaveLength(0);
}

export async function parkContactSave({ dashboard, seeded, page, failures }: TraceFixtures) {
  await dashboard.open();
  await dashboard.openWorkflow("Emergency Contact");
  const runId = await startEmergencyContact(seeded, failures, "10800000");
  const row = page.locator(`[data-demo-row-id="${runId}"]`);
  await expect(row).toBeVisible();
  await dashboard.openRun(runId);
  const run = await releaseEmergencyContact({ dashboard, seeded, page }, runId, ["10800000"]);
  expect(await run.advance()).toEqual({ at: "step", nodeId: "contact-preview" });
  let parked = await run.parkWrite();
  while (parked.at === "step") parked = await run.advance();
  if (parked.at !== "settled" || parked.outcome.state !== "parked-write") throw new Error(`the Save did not park the run: ${JSON.stringify(parked)}`);
  expect(seeded.scripted.writes()).toEqual([{ runId: parked.outcome.runId, nodeId: "contact-preview", eid: "10800000" }]);
  await dashboard.reloadRun(runId);
  await expect(page.locator(`[data-demo-row-id="${runId}"]`)).toContainText("Write parked");
  await expect(page.locator(`[data-demo-row-id="${runId}"]`)).toContainText("0 of 1 done");
  expect(seeded.scripted.writes()).toHaveLength(1);
}

async function startI9ToReview(seeded: SeededServer, request: ReturnType<typeof seededRequestOver>, subject = "10000001,10000002"): Promise<string> {
  const submission = await seeded.scripted.submission(I9_CHECK_START_SCRIPT, subject);
  const runId = await startScriptedRun(request, SEEDED_NOW, "", { reference: seeded.scripted.i9Reference(), script: I9_CHECK_START_SCRIPT, submission });
  for (const _review of subject.split(",")) {
    const parked = await seeded.scripted.drive(runId);
    expect(parked.position).toMatchObject({ at: "settled", outcome: { state: "parked-gate", gateId: "approve-records" } });
  }
  return runId;
}

export async function checkI9({ dashboard, seeded, page, failures }: TraceFixtures) {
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
  await expect(row).toContainText("Running");
  expect(await run.advance()).toEqual({ at: "step", nodeId: "identifier-match" });
  expect(seeded.scripted.writes()).toHaveLength(0);
  expect(await run.advance()).toMatchObject({ at: "settled", outcome: { state: "done" } });
  await expect(row).toContainText("Done");
  await expect(row).not.toContainText("Running");
  expect(seeded.scripted.writes()).toEqual([{ runId, nodeId: "save-workbook", eid: "" }]);
  const tracker = (await readXlsxFile(join(seeded.scripted.documentsDirectory(), "i9-check-tracker.xlsx"))).find(sheet => sheet.sheet === "I-9 Check");
  expect(tracker?.data.slice(1).map(cells => [cells[0], cells[2], cells[5], cells[6]])).toEqual([
    ["Example, Avery", "10000001", "Yes", "Keep"], ["Example, Blair", "10000002", "Yes", "Keep"]]);

  await dashboard.reloadRun(runId);
  await expect(dashboard.runPanel.getByText("Done", { exact: true }).first()).toBeVisible();
  expect(seeded.scripted.writes()).toHaveLength(1);
}

export async function failI9({ dashboard, seeded, page, failures }: TraceFixtures) {
  const request = seededRequestOver(seeded.baseUrl);
  failures.allow(SEEDED_PREFERENCE_WRITE, "Choosing a workflow saves a preference; the seeded backend wires no settings executor.");
  await dashboard.open();
  await dashboard.openWorkflow("I-9 Check");
  const runId = await startI9ToReview(seeded, request);
  const row = page.locator(`[data-demo-row-id="${runId}"]`);
  await expect(row).toBeVisible();
  await seeded.scripted.approveOcrReviews(request, SEEDED_NOW, runId);
  const run = await seeded.scripted.drive(runId);
  expect(run.position).toEqual({ at: "step", nodeId: "identifier-match" });
  expect(await run.fail()).toMatchObject({ at: "settled", outcome: { state: "failed", runId } });
  await expect(row).toContainText("Failed");
  await expect(row).not.toContainText("Running");
  expect(seeded.scripted.writes()).toHaveLength(0);
}
