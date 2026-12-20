import { waitForUcpathContentFrameDocument } from "./registry-locators.js";
import type { FrameLocator, Locator, Page } from "playwright";
import type { CompensationTarget } from "../../../../models/ui/ucpath-compensation.js";
import { matchesExactPersonName } from "../../../../rules/matching/name-match.js";
import { recordBrowserAction } from "../../browser-shared/action-notes.js";
import { COMPENSATION_UI as ui } from "./compensation-ui-registry.js";

export function compensationControls(assertCurrent: () => void, page: Page) {
  const shown = async (locator: Locator) => {
    assertCurrent();
    await locator.waitFor({ state: "visible", timeout: 30_000 });
    assertCurrent();
    if (await locator.count() !== 1) throw new Error("Compensation control is ambiguous");
  };
  const value = async (locator: Locator) => {
    await shown(locator);
    const result = await locator.inputValue();
    assertCurrent();
    return result.trim();
  };
  const text = async (locator: Locator) => {
    await shown(locator);
    const result = await locator.innerText();
    assertCurrent();
    return result.trim();
  };
  const settle = async (frame: FrameLocator) => {
    await ui.busy(frame).waitFor({ state: "hidden", timeout: 30_000 });
    assertCurrent();
    if (await ui.alertOk(page).isVisible()) throw new Error("Compensation PayPath displayed an alert");
  };
  const click = async (locator: Locator, id: string) => {
    await shown(locator);
    await locator.click({ timeout: 30_000 });
    assertCurrent();
    recordBrowserAction("clicked", id);
  };
  const fill = async (frame: FrameLocator, locator: Locator, entry: string, id: string) => {
    await shown(locator);
    await locator.fill(entry, { timeout: 30_000 });
    assertCurrent();
    recordBrowserAction("typed", id, entry);
    await locator.press("Tab", { timeout: 30_000 });
    await settle(frame);
  };
  const tab = async (frame: FrameLocator, locator: Locator, id: string) => {
    await click(locator, id);
    await settle(frame);
  };
  return { assertCurrent, page, shown, value, text, settle, click, fill, tab };
}
export type CompensationControls = ReturnType<typeof compensationControls>;

export async function assertCompensationIdentity(controls: CompensationControls, target: CompensationTarget) {
  const frame = ui.frame(controls.page), body = await controls.text(ui.body(frame));
  const identity = /\bEmpl ID\s+Empl Record\s+(\d+)\s+(\d+)\b/u.exec(body);
  const position = /\bPosition Number:\s*(\d+)\b/u.exec(body);
  const name = await controls.text(ui.nameDisplay(frame));
  if (identity?.[1] !== target.emplId || identity[2] !== target.emplRecord || position?.[1] !== target.positionNumber
    || !matchesExactPersonName(name, target.expectedName)) throw new Error("Compensation PayPath job identity differs");
  return name;
}

export async function openCompensationRecord(controls: CompensationControls, target: CompensationTarget) {
  const { assertCurrent, page, click, shown, fill, settle } = controls;
  assertCurrent();
  await page.goto(ui.hrTasksUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
  assertCurrent();
  await click(ui.payPathCategory(page), "ucpath.paypath.category");
  await shown(ui.payPathActions(page));
  await waitForUcpathContentFrameDocument(assertCurrent, page, 30_000);
  await click(ui.payPathActions(page), "ucpath.paypath.actions");
  const frame = ui.frame(page);
  await shown(ui.emplIdInput(frame));
  await fill(frame, ui.emplIdInput(frame), target.emplId, "ucpath.paypath.empl-id");
  await fill(frame, ui.emplRecordInput(frame), target.emplRecord, "ucpath.paypath.empl-record");
  await click(ui.searchButton(frame), "ucpath.paypath.search");
  await settle(frame);
  await shown(ui.jobDataTab(frame));
  await assertCompensationIdentity(controls, target);
  return frame;
}

export async function compensationTransactionId(controls: CompensationControls) {
  const frame = ui.frame(controls.page);
  await controls.tab(frame, ui.additionalPayDataTab(frame), "ucpath.paypath.additional-pay-data-tab");
  const body = await controls.text(ui.body(frame));
  const ids = [...body.matchAll(/\bTransaction ID\s*:?\s*(NEW|P\d{6,})\b/giu)];
  if (ids.length !== 1) throw new Error("Compensation PayPath transaction status is unreadable");
  return ids[0][1].toUpperCase();
}
