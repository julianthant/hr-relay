import { SEEDED_NOW } from "../support/helpers/dashboard/served-fixtures/seeded-bff.js";
import { seededRequestOver, startScriptedRun } from "../support/helpers/dashboard/served-fixtures/seeded-scripted-executor.js";
import { PERSON_LOOKUP_SCRIPT } from "../support/helpers/dashboard/served-fixtures/scripted-workflows.js";
import { setTimeout as delay } from "node:timers/promises";
import { appliedRunIds } from "../support/fixtures/operator-command-fixtures.js";
import { RunDetailWireSchema } from "../../src/models/dashboard/run-detail.js";
import { SEEDED_PREFERENCE_WRITE } from "../support/helpers/dashboard/smoke/smoke-fixtures.js";
import { expect, test } from "../support/helpers/dashboard/smoke/scripted-run-fixtures.js";
import { lookupPerson, downloadDocuments, failDownload, saveContacts, failContact, parkContactSave, repairContactAddress, checkI9, failI9 } from "./document-traces.js";
import { completeSeparation, submitHire, failHireRead, parkHireSubmit, failSeparation } from "./employment-traces.js";

test.use({ scenario: "live-lifecycle" });
const TEARDOWN_READ = "/api/v1/smoke-teardown-read";
const teardownTest = test.extend({
  page: async ({ page }, use) => {
    let finished = false;
    page.on("requestfinished", request => { if (new URL(request.url()).pathname === TEARDOWN_READ) finished = true; });
    await use(page);
    expect(finished, "the API read finished before the scripted fixture closed the page").toBe(true);
  },
});

teardownTest("scripted teardown lets a late API read finish", async ({ dashboard, page }) => {
  await dashboard.open();
  const requested = Promise.withResolvers<void>();
  const endOfTest = Promise.withResolvers<void>();
  await page.route(url => url.pathname === TEARDOWN_READ, async route => {
    requested.resolve();
    await endOfTest.promise;
    await delay(1_000);
    if (!page.isClosed()) await route.fulfill({ status: 200, body: "ready" });
  });
  try {
    await page.evaluate(path => { void fetch(path); }, TEARDOWN_READ);
    await requested.promise;
  } finally {
    endOfTest.resolve();
  }
});

test("Work-Study: start, gate, one press of Continue anyway, done, then Back, Forward and Reload hold the URL's state", async ({ dashboard, seeded, page, failures }) => {
  const request = seededRequestOver(seeded.baseUrl);
  const status = async (runId: string) => RunDetailWireSchema.parse(await request(`/api/v1/runs/${runId}`)).header.status;
  failures.allow(SEEDED_PREFERENCE_WRITE, "Choosing a workflow saves a preference; the seeded backend wires no settings executor.");
  await dashboard.open();
  await dashboard.openWorkflow("Work-Study");

  const runId = await startScriptedRun(request, SEEDED_NOW, "10812345", { reference: seeded.scripted.reviewReference() });
  const row = page.locator(`[data-demo-row-id="${runId}"]`);
  await expect(row).toBeVisible();
  await dashboard.openRun(runId);

  const run = await seeded.scripted.drive(runId);
  await expect(row).toContainText("Running");
  expect(await run.advance()).toMatchObject({ at: "settled", outcome: { state: "parked-gate" } });

  const answers: string[] = [];
  let release: () => void = () => undefined;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/v1/commands", async route => {
    answers.push(route.request().url());
    await held;
    await route.continue();
  });
  const approve = dashboard.runPanel.getByRole("button", { name: "Continue anyway", exact: true });
  await approve.click();
  await approve.click({ timeout: 1000 }).catch(() => undefined);
  release();
  await expect.poll(() => status(runId), { message: "the approved run returns to the queue" }).toBe("queued");
  expect(answers).toHaveLength(1);
  await page.unroute("**/api/v1/commands");

  const written = seeded.scripted.writes().length;
  const resumed = await seeded.scripted.drive(runId);
  expect(await resumed.advance()).toEqual({ at: "step", nodeId: "save-transaction" });
  expect(seeded.scripted.writes().length).toBe(written);
  expect(await resumed.advance()).toMatchObject({ at: "settled", outcome: { state: "done" } });
  await expect(row).toContainText("Done");
  await expect(row).not.toContainText("Running");
  expect(seeded.scripted.writes().slice(written)).toEqual([{ runId, nodeId: "save-transaction", eid: "10812345" }]);

  await dashboard.reloadRun(runId);
  await expect(dashboard.runPanel.getByText("Done", { exact: true }).first()).toBeVisible();
  await dashboard.settleReads();
  await page.goBack();
  await expect(page.getByText("Select a run", { exact: true })).toBeVisible();
  await page.goForward();
  await dashboard.expectRunOpen(runId);
  await dashboard.settleReads();
  expect(seeded.scripted.writes().slice(written)).toHaveLength(1);
});

test("Work-Study: a failed step shows Failed on the row and writes nothing", async ({ dashboard, seeded, page, failures }) => {
  const request = seededRequestOver(seeded.baseUrl);
  failures.allow(SEEDED_PREFERENCE_WRITE, "Choosing a workflow saves a preference; the seeded backend wires no settings executor.");
  await dashboard.open();
  await dashboard.openWorkflow("Work-Study");
  const written = seeded.scripted.writes().length;
  const runId = await startScriptedRun(request, SEEDED_NOW, "10812346");
  const row = page.locator(`[data-demo-row-id="${runId}"]`);
  await expect(row).toBeVisible();
  const run = await seeded.scripted.drive(runId);
  expect(await run.fail()).toMatchObject({ at: "settled" });
  await expect(row).toContainText("Failed");
  await expect(row).not.toContainText("Running");
  expect(seeded.scripted.writes().length).toBe(written);
});

test("Work-Study: the Start run dialog starts one run, a second press while pending sends nothing, and the run finishes", async ({ dashboard, seeded, page, failures }) => {
  failures.allow(SEEDED_PREFERENCE_WRITE, "Choosing a workflow saves a preference; the seeded backend wires no settings executor.");
  await dashboard.open();
  await dashboard.openWorkflow("Work-Study");
  await dashboard.openStartDialog();
  await dashboard.fillStartDialog("10812345");
  await dashboard.clearToasts();
  const start = await dashboard.holdCommands("start-run");
  const startButton = dashboard.dialog.getByRole("button", { name: "Start live run" });
  await startButton.click();
  await expect.poll(start.sent, { message: "the held Start reached the server" }).toBe(1);
  await dashboard.pressAgain(startButton);
  start.release();
  const warning = "Work-Study has no worker, open Sessions";
  await dashboard.expectOneToast("Run started", warning);
  await expect(page.locator('.workspace-notices > [data-notice][role="status"]').getByText(warning, { exact: true })).toBeVisible();
  await expect(dashboard.dialog).toBeHidden();
  expect(start.sent(), "a second press while pending sent a second command").toBe(1);
  const row = page.locator("[data-demo-row-id]");
  await expect(row).toHaveCount(1);
  const runId = await row.getAttribute("data-demo-row-id");
  if (runId === null) throw new Error("the started run has no row");
  const run = await seeded.scripted.drive(runId);
  expect(await run.finish()).toMatchObject({ state: "done" });
  await expect(row).toContainText("Done");
  await expect(page.getByText(warning, { exact: true })).toHaveCount(0);
  expect(seeded.scripted.writes()).toEqual([{ runId, nodeId: "save-transaction", eid: "10812345" }]);
  await page.goto(page.url().replace(/[?&]run=[^&]*/u, ""));
  await expect(page.getByText("Select a run", { exact: true })).toBeVisible();
  await row.click();
  await dashboard.expectRunOpen(runId);
  await expect(dashboard.runPanel.getByRole("region", { name: "Run logs" })).toBeVisible();
});

test("Person Lookup: Rerun starts one new run, a second press while pending sends nothing", async ({ dashboard, seeded, page, failures }) => {
  const request = seededRequestOver(seeded.baseUrl);
  failures.allow(SEEDED_PREFERENCE_WRITE, "Choosing a workflow saves a preference; the seeded backend wires no settings executor.");
  await dashboard.open();
  await dashboard.openWorkflow("Person Lookup");
  const runId = await startScriptedRun(request, SEEDED_NOW, "10000001", { script: PERSON_LOOKUP_SCRIPT });
  failures.allow(new RegExp(String.raw`^(?:http 500: GET |console: Failed to load resource: the server responded with a status of 500 \(Internal Server Error\) )http://127\.0\.0\.1:\d+/api/v1/runs/${runId}/logs$`, "u"),
    "The seeded Person Lookup run's logs cannot resolve a data origin for its UCPath search, so the panel's Logs read fails; Rerun does not need it.");
  const row = page.locator(`[data-demo-row-id="${runId}"]`);
  await expect(row).toBeVisible();
  expect(await (await seeded.scripted.drive(runId)).finish()).toMatchObject({ state: "done" });
  await expect(row).toContainText("Done");

  await dashboard.openRun(runId);

  await dashboard.clearToasts();
  const started = await dashboard.holdCommands("start-run");
  const menu = dashboard.runPanel.getByRole("button", { name: "More actions" });
  const rerun = page.getByRole("menuitem", { name: "Rerun" });
  await menu.click();
  await rerun.click();
  await expect.poll(started.sent, { message: "the held Rerun reached the server" }).toBe(1);
  await expect(page.getByRole("dialog", { name: "Rerun", exact: true })).toBeHidden();
  await menu.click();
  await rerun.click();
  await expect(page.getByText("Still queuing the last rerun").first()).toBeVisible();
  await dashboard.clearToasts();
  started.release();
  await dashboard.expectOneToast("Rerun queued");
  expect(started.sent(), "a second press while pending sent a second command").toBe(1);
  const queued = appliedRunIds(await started.result()).filter(id => id !== runId);
  expect(queued).toHaveLength(1);
  await expect(page.getByText("Select a run", { exact: true })).toBeVisible();
  const [created] = queued;
  if (created === undefined) throw new Error("the Rerun queued no run");
  const detail = RunDetailWireSchema.parse(await request(`/api/v1/runs/${created}`));
  expect(detail).toMatchObject({ runId: created, header: { runId: created, workflowId: PERSON_LOOKUP_SCRIPT.module.descriptor.id, status: "queued" } });
  expect(started.sent()).toBe(1);
});

test("Work-Study: Rerun after a failed step opens the dialog and writes once", async ({ dashboard, seeded, page, failures }) => {
  const request = seededRequestOver(seeded.baseUrl);
  failures.allow(SEEDED_PREFERENCE_WRITE, "Choosing a workflow saves a preference; the seeded backend wires no settings executor.");
  await dashboard.open();
  await dashboard.openWorkflow("Work-Study");
  const runId = await startScriptedRun(request, SEEDED_NOW, "10812345");
  const row = page.locator(`[data-demo-row-id="${runId}"]`);
  await expect(row).toBeVisible();
  const failed = await seeded.scripted.drive(runId);
  await failed.fail();
  await expect(row).toContainText("Failed");
  expect(seeded.scripted.writes()).toHaveLength(0);

  await dashboard.clearToasts();
  const rerun = await dashboard.holdCommands("start-run");
  await row.hover();
  await row.getByRole("button", { name: "Rerun", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Rerun", exact: true });
  await dialog.getByRole("button", { name: "Next", exact: true }).click();
  const start = dialog.getByRole("button", { name: "Start live run" });
  await start.click();
  await expect.poll(rerun.sent, { message: "the held Rerun reached the server" }).toBe(1);
  await dashboard.pressAgain(start);
  rerun.release();
  expect(rerun.sent(), "a second press while pending sent a second command").toBe(1);
  const queuedByRetry = appliedRunIds(await rerun.result()).filter(id => id !== runId);
  expect(queuedByRetry).toHaveLength(1);
  const [retried] = queuedByRetry;
  if (retried === undefined) throw new Error("the Rerun queued no run");
  const again = await seeded.scripted.drive(retried);
  await expect(page.locator(`[data-demo-row-id="${retried}"]`)).toContainText("Running");
  expect(await again.finish()).toMatchObject({ state: "done" });
  await expect(page.locator(`[data-demo-row-id="${retried}"]`)).toContainText("Done");
  expect(seeded.scripted.writes()).toEqual([{ runId: retried, nodeId: "save-transaction", eid: "10812345" }]);
});

test("Work-Study: a write whose answer is lost parks the run and is asked for once", async ({ dashboard, seeded, page, failures }) => {
  const request = seededRequestOver(seeded.baseUrl);
  failures.allow(SEEDED_PREFERENCE_WRITE, "Choosing a workflow saves a preference; the seeded backend wires no settings executor.");
  await dashboard.open();
  await dashboard.openWorkflow("Work-Study");
  const runId = await startScriptedRun(request, SEEDED_NOW, "10812345");
  const row = page.locator(`[data-demo-row-id="${runId}"]`);
  await expect(row).toBeVisible();
  await dashboard.openRun(runId);
  const run = await seeded.scripted.drive(runId);
  expect(await run.advance()).toEqual({ at: "step", nodeId: "save-transaction" });
  await expect(row).toContainText("Running");
  expect(await run.parkWrite()).toMatchObject({ at: "settled", outcome: { state: "parked-write" } });
  await expect.poll(async () => RunDetailWireSchema.parse(await request(`/api/v1/runs/${runId}`)).header.status, { message: "the parked write is not Done" }).toBe("blocked");
  await expect(row).toContainText("Write parked");
  await expect(row).not.toContainText("Running");
  await dashboard.reloadRun(runId);
  await expect(row).toContainText("Write parked");
  expect(seeded.scripted.writes()).toEqual([{ runId, nodeId: "save-transaction", eid: "10812345" }]);
});

test("Work-Study: Cancel on a run parked at its gate ends it as Cancelled and writes nothing", async ({ dashboard, seeded, page, failures }) => {
  const request = seededRequestOver(seeded.baseUrl);
  failures.allow(SEEDED_PREFERENCE_WRITE, "Choosing a workflow saves a preference; the seeded backend wires no settings executor.");
  await dashboard.open();
  await dashboard.openWorkflow("Work-Study");
  const runId = await startScriptedRun(request, SEEDED_NOW, "10812345", { reference: seeded.scripted.reviewReference() });
  const row = page.locator(`[data-demo-row-id="${runId}"]`);
  await expect(row).toBeVisible();
  const run = await seeded.scripted.drive(runId);
  expect(await run.advance()).toMatchObject({ at: "settled", outcome: { state: "parked-gate" } });
  await expect(row).toContainText("Review");
  await dashboard.clearToasts();
  const cancel = await dashboard.holdCommands("cancel");
  await row.hover();
  await page.getByRole("button", { name: "Cancel run" }).click();
  const confirm = page.getByRole("dialog", { name: "Cancel this run?" });
  const cancelButton = confirm.getByRole("button", { name: "Cancel the run", exact: true });
  await cancelButton.click();
  await expect.poll(cancel.sent, { message: "the held Cancel reached the server" }).toBe(1);
  await dashboard.pressAgain(cancelButton);
  cancel.release();
  await expect(row).toContainText("Cancelled");
  expect(cancel.sent(), "a second press while pending sent a second command").toBe(1);
  await dashboard.expectNoToast();
  expect(seeded.scripted.writes()).toHaveLength(0);
});

test("Work-Study: a slow step keeps the run Running and its duration is recorded", async ({ dashboard, seeded, page, failures }) => {
  const request = seededRequestOver(seeded.baseUrl);
  failures.allow(SEEDED_PREFERENCE_WRITE, "Choosing a workflow saves a preference; the seeded backend wires no settings executor.");
  await dashboard.open();
  await dashboard.openWorkflow("Work-Study");
  const runId = await startScriptedRun(request, SEEDED_NOW, "10812345");
  const row = page.locator(`[data-demo-row-id="${runId}"]`);
  await expect(row).toBeVisible();
  const run = await seeded.scripted.drive(runId);
  await expect(row).toContainText("Running");
  await run.advance(90_000);
  await expect(row).toContainText("Running");
  expect(await run.advance()).toMatchObject({ at: "settled" });
  const longest = async () => Math.max(0, ...RunDetailWireSchema.parse(await request(`/api/v1/runs/${runId}`)).timeline.events
    .flatMap(event => event.durationMs?.state === "present" ? [event.durationMs.ms] : []));
  await expect.poll(longest, { message: "the timeline watcher folds the slow step's duration" }).toBeGreaterThanOrEqual(90_000);
});

test("Person Lookup: start, each step held, done, and nothing written", lookupPerson);
test("CRM Document Download: started through the API, each step held, done in the run panel, one archive published and nothing written", downloadDocuments);
test("CRM Document Download: a failed download shows Failed in the run panel and publishes nothing", failDownload);
test("Emergency Contact: start, review released, each step held, one Save per person, done", saveContacts);
test("Emergency Contact: a failed step shows Failed for the person and saves nothing", failContact);
test("Emergency Contact: a Save whose answer is lost parks the person's run and is asked for once", parkContactSave);
test("Emergency Contact: record cards keep their place and height while an address repair pauses and resumes", repairContactAddress);
test("I-9 Check Start: start, both PDF reviews approved, each person checked, done with its children, and one results workbook saved", checkI9);
test("I-9 Check Start: a failed person check fails the run and saves no workbook", failI9);
test("Separations: start, each step held, done, and one write to UCPath and one to Kuali", completeSeparation);
test("Onboarding: start, each step held, the hire review answered, done, and the hire submitted once", submitHire);
for (const [step, writesBefore] of [["resolve-action", 0], ["document", 0], ["name-search", 0], ["job-summary", 0], ["timecard-search", 0], ["timecard", 0], ["file-termination", 0], ["finalize-kuali", 1]] as const) {
  test(`Separations: a failed ${step} step shows Failed on the row and leaves ${String(writesBefore)} write${writesBefore === 1 ? "" : "s"}`, failSeparation(step, writesBefore));
}
test("Onboarding: a failed first read shows Failed on the row and writes nothing", failHireRead);
test("Onboarding: a hire submit whose answer is lost parks the run and is asked for once", parkHireSubmit);
