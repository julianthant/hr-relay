import { createHash } from "node:crypto";
import type { Locator, Page, Route } from "@playwright/test";
import { StartPlanRequestSchema } from "../../src/models/dashboard/start-plan.js";
import { projectWorkbookCompatibility } from "../../src/models/dashboard/workbook-library.js";
import { FIXTURE_CHATGPT_OCR_AVAILABLE } from "../support/fixtures/dashboard/fixture-chatgpt-account.js";
import { RUN_DIALOG_READY, runDialogPlan, runDialogUpload } from "../support/fixtures/dashboard/run-dialog-story-fixtures.js";
import { descriptor, ROSTER_READS, SOURCE_PDF } from "../support/fixtures/dashboard/standalone-ocr-roster.js";
import { STANDALONE_START_PDF } from "../support/fixtures/ocr/standalone-start.js";
import { DESKTOP_VIEWPORTS, WORKFLOW_LABELS } from "../support/helpers/dashboard/smoke/dashboard-page.js";
import { expect, test } from "../support/helpers/dashboard/smoke/smoke-fixtures.js";

test.use({ scenario: "empty" });

async function waitFrames(page: Page, count: number): Promise<void> {
  await page.evaluate(async frames => {
    for (let frame = 0; frame < frames; frame += 1) await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
  }, count);
}

function captureDestination(input: Locator) {
  return input.evaluateHandle(box => {
    const transfer = { target: null as EventTarget | null };
    box.addEventListener("focusout", event => {
      if (event instanceof FocusEvent) transfer.target = event.relatedTarget;
    }, { once: true });
    return transfer;
  });
}

function pasteCases(): void {
  for (const [label, editor, pasted, settled] of [
    ["Person Lookup", "Employee IDs or names", "Example, Person; 10000001; example, person", "Example, Person;10000001"],
    ["Separations", "Kuali ID", "4502; abc\n4502", "4502; abc\n4502"],
    ["Work-Study", "Employee IDs", "10000001, 10000; 10000002\n10000001", "10000001, 10000; 10000002\n10000001"],
  ] as const) {
    test(`${label} moves the first Tab after a paste to the first Remove control`, async ({ dashboard, page }) => {
      await dashboard.open();
      await dashboard.openStartDialog();
      await dashboard.dialog.getByRole("navigation", { name: "Workflow" }).getByRole("button", { name: label, exact: true }).click();
      const input = dashboard.dialog.getByRole("textbox", { name: editor, exact: true });
      const removes = dashboard.dialog.getByRole("region", { name: "Parsed input" }).getByRole("button", { name: /^Remove /u });
      await input.focus();
      await page.keyboard.insertText(pasted);
      await page.keyboard.press("Tab");
      await expect(removes.first()).toBeFocused();
      await expect(input).toHaveValue(settled);
      const rows = await removes.count();
      await page.keyboard.press("Space");
      await expect(input).toBeFocused();
      await expect(removes).toHaveCount(rows - 1);
    });
  }
}

function personLookupKeyboardCases(): void {
  for (const [pasted, delay] of [
    ["Example, Person; 10000001", 0],
    ["Example, Person; 10000001", 2],
    ["Example, Person; 10000001; example, person", 0],
    ["Example, Person; 10000001; example, person", 2],
  ] as const) {
    test(`Person Lookup removes the first pasted person from the keyboard (${pasted}, ${delay} frames)`, async ({ dashboard, page }) => {
      await dashboard.open();
      await dashboard.openStartDialog();
      await dashboard.dialog.getByRole("navigation", { name: "Workflow" }).getByRole("button", { name: "Person Lookup", exact: true }).click();
      const input = dashboard.dialog.getByRole("textbox", { name: "Employee IDs or names", exact: true });
      await input.focus();
      const destination = await captureDestination(input);
      await page.keyboard.insertText(pasted);
      if (delay > 0) await waitFrames(page, delay);
      await page.keyboard.press("Tab");
      await waitFrames(page, 4);
      const remove = dashboard.dialog.getByRole("button", { name: "Remove Example, Person", exact: true });
      expect(await destination.evaluate(({ target }) => target === document.activeElement && target instanceof Element && target.isConnected)).toBe(true);
      await expect(remove).toBeFocused();
      await destination.dispose();
      await expect(input).toHaveValue("Example, Person;10000001");
      await page.keyboard.press("Space");
      await expect(input).toBeFocused();
      await expect(input).toHaveValue("10000001");
      await expect(dashboard.dialog.getByRole("button", { name: "Next", exact: true })).toBeEnabled();
    });
  }
}

function personLookupPointerCase(): void {
  test("Person Lookup respects reverse Tab and pointer removal during normalization", async ({ dashboard, page }) => {
    await dashboard.open();
    await dashboard.openStartDialog();
    await dashboard.dialog.getByRole("navigation", { name: "Workflow" }).getByRole("button", { name: "Person Lookup", exact: true }).click();
    const input = dashboard.dialog.getByRole("textbox", { name: "Employee IDs or names" });
    await input.fill("Example, Person; 10000001");
    await page.keyboard.press("Shift+Tab");
    await expect(input).toHaveValue("Example, Person;10000001");
    await expect(dashboard.dialog.getByRole("switch", { name: "CRM check", exact: true })).toBeFocused();
    await input.fill("Example, Person; example, person; 10000001");
    await dashboard.dialog.getByRole("button", { name: "Remove 10000001", exact: true }).click();
    await waitFrames(page, 4);
    await expect(input).toBeFocused();
    await expect(input).toHaveValue("Example, Person");
    await expect(dashboard.dialog.getByRole("button", { name: "Remove Example, Person", exact: true })).toBeVisible();
  });
}

async function serveOcrRosterReads(page: Page, origin: string): Promise<void> {
  const roster = (await ROSTER_READS.workbookCatalog?.())?.[0];
  const mapped = (await ROSTER_READS.workbookCompatibility?.())?.libraries[0];
  if (roster === undefined || mapped === undefined) throw new Error("Missing synthetic OCR roster reads");
  const libraryId = "unusable-roster";
  const unusable = { ...roster, libraryId, name: "Incomplete.xlsx", state: { ...roster.state, libraryId } };
  const source = { libraryId: roster.libraryId, version: roster.version, origin: roster.state.origin, removed: false,
    sheets: mapped.sheets.map(sheet => ({ id: sheet.sheetId, name: sheet.sheetName, mappings: sheet.mappings })) };
  const unmapped = { ...source, libraryId, sheets: unusable.worksheets.map(sheet => ({ ...sheet, mappings: [] })) };
  await page.route(`${origin}/api/v1/workbooks/catalog`, route => fulfillOcrRead(route, [roster, unusable]));
  await page.route(`${origin}/api/v1/workbooks/compatibility`, route => fulfillOcrRead(route, projectWorkbookCompatibility([descriptor], [source, unmapped])));
}
async function fulfillOcrRead(route: Route, json: unknown): Promise<void> {
  expect(route.request().method()).toBe("GET");
  const response = await route.fetch({ maxRedirects: 0 });
  expect(response.status()).toBe(200);
  await route.fulfill({ response, json });
}

async function interceptOcrReview(page: Page, origin: string) {
  const requests: { path: string; body: string | null }[] = [];
  const pdf = { name: SOURCE_PDF.fileName, mimeType: "application/pdf", buffer: Buffer.from(STANDALONE_START_PDF) };
  const source = await runDialogUpload({ fileName: pdf.name, bytes: pdf.buffer });
  const artifact = { ...source.artifact, sha256: createHash("sha256").update(pdf.buffer).digest("hex") };
  await page.route(`${origin}/api/v1/preflight?selection=**`, route => route.fulfill({ json: RUN_DIALOG_READY }));
  await page.route(`${origin}/api/v1/settings/chatgpt-account/check`, route => route.fulfill({ json: FIXTURE_CHATGPT_OCR_AVAILABLE }));
  await page.route(`${origin}/api/v1/{start-plans,commands,commands/bulk,ocr/files}`, async route => {
    const request = route.request(), path = new URL(request.url()).pathname.split("/").at(-1) ?? "";
    requests.push({ path, body: path === "start-plans" ? request.postData() : null });
    expect(request.method()).toBe("POST");
    if (path === "files") {
      expect(request.headers()["x-relay-file-name"]).toBe(encodeURIComponent(pdf.name));
      expect(request.postDataBuffer()).toEqual(pdf.buffer);
      return route.fulfill({ status: 201, json: { ...source, artifact } });
    }
    if (path !== "start-plans") return route.abort();
    return route.fulfill({ json: { ...runDialogPlan(), workflowId: descriptor.id, planned: [],
      refused: [{ entry: 1, code: "capability-unavailable", message: "Synthetic review only" }] } });
  });
  return { requests, pdf, artifact };
}

async function refuseUnusableRoster(page: Page, add: Locator): Promise<void> {
  await add.press("Enter");
  const search = page.getByRole("searchbox", { name: "Find a spreadsheet" });
  await search.fill("Incomplete");
  const unusable = page.getByRole("menuitem", { name: /Incomplete\.xlsx/u });
  await expect(unusable).toBeDisabled();
  await expect(unusable).toContainText("No worksheet has all required fields");
  await unusable.press("Enter");
  await search.press("Escape");
  await expect(add).toBeFocused();
}
async function pickOcrRoster(page: Page, add: Locator): Promise<void> {
  await add.press("Enter");
  const search = page.getByRole("searchbox", { name: "Find a spreadsheet" });
  await search.fill("Roster.xlsx");
  await search.press("ArrowDown");
  await expect(page.getByRole("menuitem", { name: "Roster.xlsx", exact: true })).toBeFocused();
  await page.keyboard.press("Enter");
}

async function reviewOcr(dialog: Locator, review: Awaited<ReturnType<typeof interceptOcrReview>>, mode: "saved" | "none"): Promise<void> {
  const { requests, pdf, artifact } = review;
  const before = mode === "saved" ? ["files"] : ["files", "start-plans"];
  await dialog.getByRole("button", { name: "Next", exact: true }).click();
  await dialog.getByRole("radio", { name: "Oath", exact: true }).press("Space");
  await expect(dialog.getByText(mode === "saved" ? "Saved roster" : "No roster", { exact: true })).toBeVisible();
  await expect(dialog.getByText("Roster.xlsx", { exact: true })).toHaveCount(mode === "saved" ? 1 : 0);
  const start = dialog.getByRole("button", { name: "Start run", exact: true });
  await expect(start).toBeEnabled();
  expect(requests.map(({ path }) => path)).toEqual(before);
  await start.click();
  await expect(dialog.getByRole("region", { name: "Plan", exact: true })).toBeAttached();
  expect(requests.map(({ path }) => path)).toEqual([...before, "start-plans"]);
  const plan = StartPlanRequestSchema.parse(JSON.parse(requests.at(-1)?.body ?? "null"));
  expect(plan).toMatchObject({ workflowId: descriptor.id, submissions: [{ rosterMode: mode, formType: "oath", fileName: pdf.name, document: artifact }] });
  if (mode === "saved") expect(plan.workbookReferences).toEqual([{ entry: 1, libraryId: "roster", sheetId: "people", expectedVersion: 2 }]);
  else expect(plan).not.toHaveProperty("workbookReferences");
}

for (const viewport of [{ width: 1024, height: 720 }, { width: 1440, height: 900 }]) {
  test(`Standalone OCR keeps roster choice explicit without dispatching at ${viewport.width}x${viewport.height}`, async ({ dashboard, page, seeded }) => {
    await page.setViewportSize(viewport);
    await serveOcrRosterReads(page, seeded.baseUrl);
    const review = await interceptOcrReview(page, seeded.baseUrl);
    await dashboard.open();
    await dashboard.openStartDialog();
    const { dialog } = dashboard;
    await dialog.getByRole("navigation", { name: "Workflow" }).getByRole("button", { name: "Standalone OCR", exact: true }).press("Enter");
    await expect(dialog).toBeInViewport({ ratio: 1 });
    const roster = dialog.getByRole("group", { name: "Roster", exact: true });
    const saved = roster.getByRole("radio", { name: "Saved roster", exact: true });
    const none = roster.getByRole("radio", { name: "No roster", exact: true });
    const next = dialog.getByRole("button", { name: "Next", exact: true });
    const add = dialog.getByRole("button", { name: "Add spreadsheet", exact: true });
    await expect(saved).toBeChecked();
    await expect(none).not.toBeChecked();
    await expect(add).toBeEnabled();
    await refuseUnusableRoster(page, add);
    await expect(saved).toBeChecked();
    await expect(none).not.toBeChecked();
    await expect(next).toBeDisabled();
    await pickOcrRoster(page, add);
    const worksheet = dialog.getByRole("button", { name: "Roster.xlsx worksheets, People", exact: true });
    await expect(worksheet).toBeVisible();
    await saved.press("ArrowRight");
    await expect(none).toBeFocused();
    await expect(none).toBeChecked();
    await expect(dialog.getByRole("region", { name: "References", exact: true })).toHaveCount(0);
    await expect(dialog.getByText("No PDFs selected", { exact: true })).toBeAttached();
    await expect(next).toBeDisabled();
    await none.press("ArrowLeft");
    await expect(saved).toBeFocused();
    await expect(saved).toBeChecked();
    await expect(add).toBeEnabled();
    await expect(worksheet).toHaveCount(0);
    await expect(next).toBeDisabled();
    expect(review.requests).toEqual([]);
    await pickOcrRoster(page, add);
    await dialog.locator('input[type="file"]').setInputFiles(review.pdf);
    await reviewOcr(dialog, review, "saved");
    await dialog.getByRole("list", { name: "Run configuration path" }).getByRole("button", { name: /Input$/u }).click();
    await saved.press("ArrowRight");
    await reviewOcr(dialog, review, "none");
  });
}

for (const viewport of DESKTOP_VIEWPORTS) {
  test.describe(`run dialog at ${viewport.width}x${viewport.height}`, () => {
    test.use({ viewport });

    pasteCases();
    personLookupKeyboardCases();
    personLookupPointerCase();

    for (const label of WORKFLOW_LABELS) {
      test(`${label} shows its Input stage inside the window`, async ({ dashboard }) => {
        await dashboard.open();
        await dashboard.openStartDialog();
        await dashboard.dialog.getByRole("navigation", { name: "Workflow" }).getByRole("button", { name: label, exact: true }).click();
        await expect(dashboard.dialog.getByRole("banner")).toContainText(label);
        await expect(dashboard.dialog.getByRole("region", { name: "Input", exact: true }).first()).toBeVisible();
        await expect(dashboard.dialog).toBeInViewport({ ratio: 1 });
      });
    }
  });
}

test("a sidebar + opens the dialog with its workflow selected in the list", async ({ dashboard }) => {
  await dashboard.open();
  const label = WORKFLOW_LABELS.at(-1) ?? "";
  const expand = dashboard.page.getByRole("button", { name: "Expand sidebar" });
  if (await expand.isVisible()) await expand.click();
  await dashboard.page.getByRole("button", { name: `Start run: ${label}`, exact: true }).click();
  await expect(dashboard.dialog.getByRole("navigation", { name: "Workflow" }).locator('[aria-current="page"]')).toHaveAccessibleName(label);
});

test("later stages stay off until the input is given", async ({ dashboard }) => {
  await dashboard.open();
  await dashboard.openStartDialog();
  const path = dashboard.dialog.getByRole("list", { name: "Run configuration path" });
  await expect(path.getByRole("button", { name: /Input$/ })).toBeEnabled();
  await expect(path.getByRole("button", { name: /Start$/ })).toBeDisabled();
});

test("Escape closes the dialog and returns focus to Start run", async ({ dashboard, page }) => {
  await dashboard.open();
  await dashboard.openStartDialog();
  await page.keyboard.press("Escape");
  await expect(dashboard.dialog).toBeHidden();
  await expect(dashboard.startRunButton).toBeFocused();
});

test("the Close control closes the dialog", async ({ dashboard }) => {
  await dashboard.open();
  await dashboard.openStartDialog();
  await dashboard.dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect(dashboard.dialog).toBeHidden();
});

test("Tab stays inside the open dialog", async ({ dashboard, page }) => {
  await dashboard.open();
  await dashboard.openStartDialog();
  const focusedDialog = dashboard.dialog.and(page.locator(":focus-within"));
  for (let press = 0; press < 40; press += 1) {
    await page.keyboard.press("Tab");
    await expect(focusedDialog, `focus after ${press + 1} Tab presses`).toBeVisible();
  }
});

test("the dialog is named for assistive technology", async ({ dashboard }) => {
  await dashboard.open();
  await dashboard.openStartDialog();
  await expect(dashboard.dialog).toHaveAccessibleName(/Start run/);
});
