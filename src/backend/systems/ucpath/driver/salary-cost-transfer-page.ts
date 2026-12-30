import type { Locator, Page } from "playwright";
import { recordBrowserAction } from "../../browser-shared/action-notes.js";
import { SCT_RECIPES as ui } from "./salary-cost-transfer-recipes.js";
export const SCT_ACTION_MS = 15_000;
export const SCT_PROCESSING_MS = 120_000;
export function sctPage(assertCurrent: () => void, page: Page) {
  const frame = ui.frame(page);
  const visible = async (locator: Locator) => {
    assertCurrent();
    await locator.waitFor({ state: "visible", timeout: SCT_ACTION_MS });
    if (await locator.count() !== 1) throw new Error("SCT_PAGE_UNREADABLE: control is not unique");
    assertCurrent();
  };
  const click = async (locator: Locator, name: string) => {
    await visible(locator);
    await locator.click({ timeout: SCT_ACTION_MS });
    assertCurrent();
    recordBrowserAction("clicked", name);
  };
  const value = async (locator: Locator) => {
    await visible(locator);
    const result = await locator.inputValue({ timeout: SCT_ACTION_MS });
    assertCurrent();
    return result.trim();
  };
  const text = async (locator: Locator) => {
    await visible(locator);
    const result = await locator.innerText({ timeout: SCT_ACTION_MS });
    assertCurrent();
    return result.replace(/\s+/gu, " ").trim();
  };
  const fill = async (locator: Locator, value: string) => {
    await visible(locator);
    await locator.fill(value, { timeout: SCT_ACTION_MS });
    await locator.press("Tab", { timeout: SCT_ACTION_MS });
    assertCurrent();
  };
  const settled = async () => {
    assertCurrent();
    await ui.busy(frame).first().waitFor({ state: "hidden", timeout: SCT_PROCESSING_MS });
    assertCurrent();
    for (const candidate of page.frames()) {
      if (await ui.dialog(candidate).count()) throw new Error("SCT_PAGE_UNREADABLE: UCPath displayed a dialog");
    }
    if (await ui.errors(frame).count()) throw new Error("SCT_PAGE_UNREADABLE: UCPath reported a page error");
  };
  return { assertCurrent, page, frame, visible, click, value, text, fill, settled };
}
export type SctPage = ReturnType<typeof sctPage>;
export async function openSctPage(port: SctPage) {
  const { page, frame, visible, click } = port;
  await visible(ui.home(page).or(ui.ledgerTasks(page)).or(ui.homepagePicker(page)).first());
  if (!await ui.ledgerTasks(page).isVisible()) {
    if (!await ui.homepagePicker(page).isVisible()) await click(ui.home(page), "ucpath.sct.home");
    await click(ui.homepagePicker(page), "ucpath.sct.homepage-picker");
    await click(ui.ledgerHomepage(page), "ucpath.sct.ledger-homepage");
  }
  await click(ui.ledgerTasks(page), "ucpath.sct.ledger-tasks");
  await visible(ui.process(page).or(ui.folder(page)).first());
  if (!await ui.process(page).isVisible()) await click(ui.folder(page), "ucpath.sct.folder");
  await click(ui.process(page), "ucpath.sct.process");
  await click(ui.add(frame), "ucpath.sct.add");
  await visible(ui.from(frame));
}
