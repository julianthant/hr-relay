import type { Locator, Page } from "playwright";
import type { UcpathTransactionFinding } from "../../../../models/ui/ucpath-transaction-findings.js";
import { UcpathTerminationEmploymentRecordObservationSchema } from "../../../../models/ui/ucpath-smart-hr-termination.js";
import { UCPATH_TERMINATION_DETAIL as detail } from "./ui-registry.js";
import { UCPATH_HIRE_UI } from "./hire-ui-registry.js";

function uniqueValue(body: string, pattern: RegExp) {
  const matches = [...body.matchAll(pattern)];
  if (matches.length !== 1 || !matches[0]?.[1]) throw new Error("UCPath termination job detail is missing or ambiguous");
  return matches[0][1];
}

async function field(assertCurrent: () => void, control: Locator) {
  assertCurrent();
  if (await control.count() !== 1 || !await control.isVisible()) throw new Error("UCPath termination requires one visible job field");
  assertCurrent();
  return control.inputValue();
}

async function assertReceipt(assertCurrent: () => void, page: Page, expected: string) {
  assertCurrent();
  const receipt = UCPATH_HIRE_UI.transactionId(page);
  if (await receipt.count() !== 1 || !await receipt.isVisible() || (await receipt.innerText()).trim() !== expected) {
    throw new Error("UCPath termination job form did not prove the exact transaction number");
  }
}

async function assertChooser(page: Page) {
  const chooser = detail.chooser(page);
  const next = UCPATH_HIRE_UI.continue(page);
  if (await UCPATH_HIRE_UI.comments(page).count() || await UCPATH_HIRE_UI.initiatorComments(page).count()
    || await chooser.count() !== 1 || await next.count() !== 1 || !await chooser.isVisible() || !await next.isVisible()) {
    throw new Error("Review the UCPath employment record chooser.");
  }
}

async function waitForJobPage(assertCurrent: () => void, page: Page, afterContinue: boolean) {
  const chooser = detail.chooser(page);
  const next = UCPATH_HIRE_UI.continue(page);
  const comments = UCPATH_HIRE_UI.comments(page);
  const blocked = page.locator(detail.blocked);
  const ready = afterContinue ? comments : comments.or(chooser);
  assertCurrent();
  await ready.or(blocked).filter({ visible: true }).first().waitFor({ state: "visible", timeout: 45_000 });
  await page.locator(detail.busy).waitFor({ state: "hidden", timeout: 45_000 });
  assertCurrent();
  if (await blocked.count() || await page.locator(detail.employees).count()) throw new Error("Review the UCPath job form.");
  if (await chooser.count() || await next.count()) {
    if (afterContinue) throw new Error("Review the UCPath job form.");
    await assertChooser(page);
    assertCurrent();
    await next.click();
    await waitForJobPage(assertCurrent, page, true);
  }
}

function jobHeader(body: string) {
  for (const label of ["Employee ID", "Employee Record", "Effective Date"]) {
    if (body.split(label).length !== 2) throw new Error("Review the UCPath job header.");
  }
  return {
    emplId: uniqueValue(body, /Employee ID:\s*(\d+)(?=\s|$)/gu),
    emplRecord: uniqueValue(body, /Employee Record:\s*(\d+)\s*\(/gu),
    date: uniqueValue(body, /Effective Date:\s*(\d{2}\/\d{2}\/\d{4})(?=\s|$)/gu),
  };
}

export async function assertSingleSubject(assertCurrent: () => void, page: Page, onRequestedDate: boolean) {
  const selectors = onRequestedDate ? [detail.employees, detail.names, detail.actions, detail.dates] : [detail.dates];
  for (const selector of selectors) {
    assertCurrent();
    if (await page.locator(selector).count() !== 1) throw new Error("Review the UCPath transaction subjects.");
  }
}

export async function readTerminationJob(assertCurrent: () => void, page: Page, row: UcpathTransactionFinding) {
  assertCurrent();
  const person = page.locator(detail.employee);
  const links = await person.count();
  if (links !== 1 || !await person.isVisible() || (await person.innerText()).trim() !== row.displayedName) {
    throw new Error("UCPath termination detail has no unique employee link for the displayed subject");
  }
  await assertReceipt(assertCurrent, page, row.transactionId);
  assertCurrent();
  await person.click();
  assertCurrent();
  await waitForJobPage(assertCurrent, page, false);
  await assertReceipt(assertCurrent, page, row.transactionId);
  assertCurrent();
  const body = await page.locator("body").innerText();
  const { emplId, emplRecord, date } = jobHeader(body);
  if (emplId !== row.emplId || date !== row.startDate) throw new Error("UCPath termination job differs from the transaction employee or date");
  const position = UCPATH_HIRE_UI.field(page, "positionNumber");
  const positionCount = await position.count();
  if (positionCount > 0 && /\b\d{7,8}\s+Position Number\b/u.test(body)) throw new Error("UCPath termination shows conflicting position controls");
  const positionNumber = positionCount === 0
    ? uniqueValue(body, /\b(\d{7,8})\s+Position Number\b/gu)
    : await field(assertCurrent, position);
  const comments = await field(assertCurrent, UCPATH_HIRE_UI.comments(page));
  const initiatorComments = await field(assertCurrent, UCPATH_HIRE_UI.initiatorComments(page));
  await assertReceipt(assertCurrent, page, row.transactionId);
  return UcpathTerminationEmploymentRecordObservationSchema.parse({
    transactionId: row.transactionId, emplRecord, positionNumber, comments, initiatorComments,
  });
}
