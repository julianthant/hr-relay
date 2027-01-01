import type { Locator, Page } from "@playwright/test";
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

for (const viewport of DESKTOP_VIEWPORTS) {
  test.describe(`Process EID roster at ${viewport.width}x${viewport.height}`, () => {
    test.use({ viewport, scenario: "everyday" });

    test("selects a mapped roster by keyboard and returns from review", async ({ dashboard, page }) => {
      await dashboard.open();
      await dashboard.openStartDialog();
      await dashboard.dialog.getByRole("navigation", { name: "Workflow" }).getByRole("button", { name: "Process EID", exact: true }).click();
      const next = dashboard.dialog.getByRole("button", { name: "Next", exact: true });
      const add = dashboard.dialog.getByRole("button", { name: "Add spreadsheet" });
      await expect(dashboard.dialog.locator("textarea")).toHaveCount(0);
      await expect(next).toBeDisabled();
      await add.click();
      const search = page.getByRole("searchbox", { name: "Find a spreadsheet" });
      await search.fill("Sample Work Study Roster");
      await expect(page.getByRole("menuitem", { name: /Sample Work Study Roster/u })).toBeDisabled();
      await search.press("Escape");
      await expect(search).toBeHidden();
      await expect(dashboard.dialog).toBeVisible();
      await add.click();
      await search.fill("Sample Onboarding Tracker");
      await search.press("ArrowDown");
      await page.keyboard.press("Enter");
      await expect(next).toBeEnabled();
      await dashboard.dialog.getByRole("button", { name: "Sample Onboarding Tracker.xlsx worksheets, Roster" }).click();
      const worksheet = page.getByRole("searchbox", { name: "Find a worksheet" });
      await worksheet.focus();
      await worksheet.press("Escape");
      await expect(worksheet).toBeHidden();
      await expect(dashboard.dialog).toBeVisible();
      await next.click();
      await expect(dashboard.dialog.getByText("Sample Onboarding Tracker.xlsx", { exact: true })).toBeVisible();
      await expect(dashboard.dialog).toBeInViewport({ ratio: 1 });
      await dashboard.dialog.getByRole("button", { name: /Input$/u }).click();
      await dashboard.dialog.getByRole("button", { name: "Remove Sample Onboarding Tracker.xlsx" }).click();
      await expect(next).toBeDisabled();
    });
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
