import { DESKTOP_VIEWPORTS } from "../support/helpers/dashboard/smoke/dashboard-page.js";
import { expect, saveStateFrame, test } from "../support/helpers/dashboard/smoke/gallery-fixtures.js";

const STORY = "run-panel/found/five-rows";

for (const viewport of DESKTOP_VIEWPORTS) {
  test(`found transactions scroll inside their card and keep the choice and number at ${viewport.width}`, async ({ mount, page }) => {
    await page.setViewportSize(viewport);
    await mount(STORY);
    const region = page.getByRole("region", { name: "Transactions found in UCPath", exact: true });
    await expect(region.getByRole("rowheader")).toHaveCount(5);
    const measured = await region.evaluate(element => {
      const card = element.closest("[aria-label='UCPath found transactions']");
      const row = element.querySelector("tbody tr");
      if (card === null || row === null) throw new Error("the found transactions have no card or no row");
      element.scrollLeft = element.scrollWidth;
      const box = element.getBoundingClientRect();
      const [mark, number] = [...row.children].map(cell => cell.getBoundingClientRect());
      const last = row.lastElementChild?.getBoundingClientRect();
      const measuredBox = { spill: card.scrollWidth - card.clientWidth, mark: mark.left - box.left, number: number.left - mark.right, last: (last?.right ?? 0) - box.right };
      element.scrollLeft = 0;
      return measuredBox;
    });
    expect(measured.spill, "the card does not grow with the table").toBeLessThanOrEqual(8);
    expect(Math.abs(measured.mark), "the choice stays at the left edge").toBeLessThanOrEqual(1);
    expect(Math.abs(measured.number), "the number stays beside the choice").toBeLessThanOrEqual(1);
    expect(measured.last, "the last column can be reached").toBeLessThanOrEqual(1);
    await saveStateFrame(page, `${STORY}/geometry`, viewport.width);
    const edge = (scrolled: number) => region.evaluate(async (element, left) => {
      document.documentElement.dataset.motion = "off";
      element.scrollLeft = left;
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
      const held = element.querySelector("tbody th");
      if (held === null) throw new Error("the found transactions hold no column");
      return getComputedStyle(held, "::after").opacity;
    }, scrolled);
    expect(await edge(0), "no edge before the table scrolls").toBe("0");
    expect(await edge(60), "the edge shows with animations off").toBe("1");
  });
}

test("one question names the selected transaction on its confirmation button", async ({ mount, page }) => {
  await mount("run-panel/found/selected");
  await page.getByRole("radio", { name: "Select transaction T009000001" }).check();
  const card = page.getByRole("form");
  await expect(card).toHaveCount(1);
  await expect(card.getByRole("button", { name: "Saved as T009000001", exact: true })).toBeEnabled();
});

test("the answer button shows the whole transaction or the selected check", async ({ mount, page }) => {
  await mount(STORY);
  const input = page.getByRole("textbox", { name: "Transaction number" });
  const action = page.locator('form button[type="submit"]');
  for (const number of ["T1234567890", "T12345678901", "T123456789012"]) {
    await input.fill(number);
    await expect(action).toHaveText(`Saved as ${number}`);
    expect(await action.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  }
  await page.getByRole("button", { name: "Saved in UCPath Answer" }).click();
  await page.getByRole("menuitemradio", { name: "Check again" }).click();
  await expect(action).toHaveText("Check again");
});
