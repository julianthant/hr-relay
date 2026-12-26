import type { Locator, Page } from "playwright";
import type { UcpathTransactionFinding } from "../../../../models/ui/ucpath-transaction-findings.js";
import { UcpathTerminationEmploymentRecordObservationSchema } from "../../../../models/ui/ucpath-smart-hr-termination.js";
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

async function continueReceipt(assertCurrent: () => void, page: Page) {
  const record = page.getByRole("combobox", { name: "Employment Record Number", exact: true });
  const count = await record.count();
  if (count > 1) throw new Error("UCPath termination has ambiguous employment record controls");
  if (count === 1) {
    const next = UCPATH_HIRE_UI.continue(page);
    if (await next.count() !== 1 || !await next.isVisible()) throw new Error("UCPath employment record cannot be opened");
    assertCurrent();
    await next.click();
  }
}

export async function readTerminationJob(assertCurrent: () => void, page: Page, row: UcpathTransactionFinding) {
  assertCurrent();
  const person = page.locator('[id="NAME$0"]');
  const links = await person.count();
  if (links === 0) return undefined;
  if (links !== 1 || !await person.isVisible() || (await person.innerText()).trim() !== row.displayedName) {
    throw new Error("UCPath termination detail has no unique employee link for the displayed subject");
  }
  await assertReceipt(assertCurrent, page, row.transactionId);
  assertCurrent();
  await person.click();
  assertCurrent();
  await continueReceipt(assertCurrent, page);
  await assertReceipt(assertCurrent, page, row.transactionId);
  assertCurrent();
  const body = await page.locator("body").innerText();
  const emplId = uniqueValue(body, /Employee ID:\s*(\d+)/gu);
  const emplRecord = uniqueValue(body, /Employee Record:\s*(\d+)\s*\(/gu);
  const date = uniqueValue(body, /Effective Date:\s*(\d{2}\/\d{2}\/\d{4})/gu);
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
