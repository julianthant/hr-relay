import type { Locator, Page } from "playwright";
import type { KualiVisit } from "./document-page.js";

export function checklistRefusal(text: string): string | undefined {
  const instructions = text.split(/\r?\n/u).filter(line => line.includes("PLEASE REVIEW AND COMPLETE CHECKLIST"));
  if (instructions.length !== 1 || !/^PLEASE REVIEW AND COMPLETE CHECKLIST\s*-\s*Task 1$/u.test(instructions[0].trim())) {
    return "Review the active Kuali checklist.";
  }
  return undefined;
}

export function actionDialog(page: Page) {
  return page.getByRole("dialog", { name: "Action", exact: true });
}

export async function actionControl(page: Page, locator: Locator) {
  const scoped = actionDialog(page).locator(locator);
  if (await scoped.count() !== 1) throw new Error("Review the controls in the Kuali Action dialog.");
  return scoped;
}

export async function readChecklistRefusal({ page, assertCurrent }: KualiVisit, documentNumber: string): Promise<string | undefined> {
  assertCurrent();
  const dialog = actionDialog(page);
  if (await dialog.count() !== 1 || !await dialog.isVisible()) return "Review the Kuali Action dialog.";
  const headings = page.getByRole("heading", { level: 1, name: /^\s*\d{3,8}\s*$/u });
  if (await headings.count() !== 1 || await dialog.locator(headings).count() !== 1 || (await headings.innerText()).trim() !== documentNumber) {
    return "Review the document in the Kuali Action dialog.";
  }
  const text = await dialog.innerText();
  assertCurrent();
  return checklistRefusal(text);
}
