import { textOf } from "./transaction-findings-operation.js";
import type { Page } from "playwright";
import { recordBrowserAction } from "../../browser-shared/action-notes.js";
import {
  UCPATH_SMART_HR_CONTINUE_BUTTON,
  UCPATH_SMART_HR_CREATE_TRANSACTION_BUTTON,
  UCPATH_SMART_HR_DETAILS_EID_INPUT,
  UCPATH_SMART_HR_DETAILS_READY,
  UCPATH_SMART_HR_INFORMATION_READY,
  UCPATH_SMART_HR_INITIATOR_COMMENTS_FIELD,
  UCPATH_SMART_HR_LAST_DATE_WORKED_INPUT,
  UCPATH_SMART_HR_OVERRIDE_LDW_CHECKBOX,
  UCPATH_SMART_HR_REASON_CODE_SELECT,
  UCPATH_SMART_HR_TEMPLATE_INPUT,
  UCPATH_SMART_HR_TERMINATION_STAGED,
  UCPATH_SMART_HR_TRANSACTION_COMMENTS_FIELD,
  UCPATH_SMART_HR_TRANSACTION_DATE_INPUT,
  UcpathEmplIdNotRecognizedError,
  UcpathEmploymentRecordMismatchError,
  UcpathTerminationStagingSchema,
} from "../../../../models/ui/ucpath-smart-hr-termination.js";
import type { UcpathTerminationStaging, UcpathTerminationTarget } from "../../../../models/ui/ucpath-smart-hr-termination.js";
import { resolveUcpathElement, ucpathElementById, waitForUcpathState } from "./registry-locators.js";

const DRIVER_ANCHOR = Object.freeze({
  wizardPersonName: "#PERSON_NAME_NAME_DISPLAY",

  wizardEmplRecord: "#HR_TBH_WRK_EMPL_RCD_CHAR",
  wizardJobEffectiveDate: "#HR_TBH_WRK_JOB_EFFDT",
  wizardTransactionIdDisplay: "#UC_SS_TRANSACT_UC_TRANSACT_ID",
});
export const STEP_BOUND_MS = 60_000;

function resolveReasonOption(
  options: readonly { readonly value: string; readonly label: string }[],
  reasonCode: string,
): { readonly value: string; readonly label: string } {
  const matches = options.filter(
    (option) => option.value === reasonCode || option.label === reasonCode,
  );
  const [only] = matches;
  if (matches.length !== 1 || only === undefined) {
    throw new Error(
      `UCPath's Action Reason control offers ${String(matches.length)} options matching `
      + `${JSON.stringify(reasonCode)} by value or label; exactly one is required. Observed: `
      + `${options.map((option) => `${option.value}|${option.label}`).join(" · ")}`,
    );
  }
  return only;
}

async function readReasonOptions(
  assertCurrent: () => void,
  page: Page,
): Promise<readonly { readonly value: string; readonly label: string }[]> {
  assertCurrent();
  const raw = await resolveUcpathElement(page, UCPATH_SMART_HR_REASON_CODE_SELECT)
    .evaluate((node) => [...(node as HTMLSelectElement).options].map(
      (option) => ({ value: option.value, label: option.text.trim() }),
    ));
  assertCurrent();
  return raw.filter((option) => option.value.length > 0);
}

async function createTransaction(assertCurrent: () => void, page: Page, input: UcpathTerminationTarget) {
  assertCurrent();
  await resolveUcpathElement(page, UCPATH_SMART_HR_TEMPLATE_INPUT).fill(input.template);
  assertCurrent();
  recordBrowserAction("typed", UCPATH_SMART_HR_TEMPLATE_INPUT, input.template);
  assertCurrent();
  await resolveUcpathElement(page, UCPATH_SMART_HR_TRANSACTION_DATE_INPUT).fill(input.effectiveDate);
  assertCurrent();
  recordBrowserAction("typed", UCPATH_SMART_HR_TRANSACTION_DATE_INPUT, input.effectiveDate);
  assertCurrent();
  await resolveUcpathElement(page, UCPATH_SMART_HR_CREATE_TRANSACTION_BUTTON).click();
  assertCurrent();
  recordBrowserAction("clicked", UCPATH_SMART_HR_CREATE_TRANSACTION_BUTTON);
  assertCurrent();
  await waitForUcpathState(assertCurrent, page, UCPATH_SMART_HR_DETAILS_READY);
}

async function resolveSubject(assertCurrent: () => void, page: Page, input: UcpathTerminationTarget) {
  assertCurrent();
  await resolveUcpathElement(page, UCPATH_SMART_HR_DETAILS_EID_INPUT).fill(input.emplId);
  assertCurrent();
  recordBrowserAction("typed", UCPATH_SMART_HR_DETAILS_EID_INPUT, input.emplId);
  assertCurrent();
  await page.keyboard.press("Tab");
  assertCurrent();
  recordBrowserAction("pressed", "ucpath.smart-hr.details-eid-tab");
  const nameDisplay = page.locator(DRIVER_ANCHOR.wizardPersonName);
  try {
    assertCurrent();
    await nameDisplay.waitFor({ state: "visible", timeout: STEP_BOUND_MS });
  } catch (error) {
    assertCurrent();

    throw new UcpathEmplIdNotRecognizedError({
      emplId: input.emplId,
      detail: `the name anchor rendered no visible node within ${String(STEP_BOUND_MS)}ms`,
      cause: error,
    });
  }
  assertCurrent();
  const observedName = (await nameDisplay.innerText()).trim();
  assertCurrent();
  return { observedName, ...await readJob(assertCurrent, page, input) };
}

async function readJob(assertCurrent: () => void, page: Page, input: UcpathTerminationTarget) {
  const emplId = await textOf(assertCurrent, resolveUcpathElement(page, UCPATH_SMART_HR_DETAILS_EID_INPUT));
  if (emplId !== input.emplId) throw new Error("The Smart HR Employee ID does not match the approved employee.");
  const observedEmplRecord = await textOf(assertCurrent, page.locator(DRIVER_ANCHOR.wizardEmplRecord));
  if (observedEmplRecord.length === 0 || observedEmplRecord !== input.emplRecord) {
    throw new UcpathEmploymentRecordMismatchError(input.emplRecord, observedEmplRecord);
  }
  const jobEffectiveDate = page.locator(DRIVER_ANCHOR.wizardJobEffectiveDate);
  assertCurrent();
  const observedEffectiveDate = await textOf(assertCurrent, jobEffectiveDate);
  if (observedEffectiveDate !== input.effectiveDate) {
    throw new Error(
      `UCPath derived job effective date ${JSON.stringify(observedEffectiveDate)} from the `
      + `transaction date this run entered (${input.effectiveDate}); the effective date is half the `
      + "permanent key, so a derived value that disagrees with the requested one refuses here rather "
      + "than filing a termination the idempotency probe never asked about",
    );
  }
  return { emplId, observedEmplRecord, observedEffectiveDate };
}

async function selectReason(assertCurrent: () => void, page: Page, input: UcpathTerminationTarget) {
  assertCurrent();
  const options = await readReasonOptions(assertCurrent, page);
  const reason = resolveReasonOption(options, input.reasonCode);
  assertCurrent();
  await resolveUcpathElement(page, UCPATH_SMART_HR_REASON_CODE_SELECT)
    .selectOption({ value: reason.value });
  assertCurrent();
  recordBrowserAction("selected", UCPATH_SMART_HR_REASON_CODE_SELECT, reason.value);
  assertCurrent();
  await resolveUcpathElement(page, UCPATH_SMART_HR_CONTINUE_BUTTON).click();
  assertCurrent();
  recordBrowserAction("clicked", UCPATH_SMART_HR_CONTINUE_BUTTON);
  assertCurrent();
  await waitForUcpathState(assertCurrent, page, UCPATH_SMART_HR_INFORMATION_READY);
  return { options, reason };
}

async function fillInformation(assertCurrent: () => void, page: Page, input: UcpathTerminationTarget) {
  const override = resolveUcpathElement(page, UCPATH_SMART_HR_OVERRIDE_LDW_CHECKBOX);
  assertCurrent();
  if (!await override.isChecked()) {
    assertCurrent();
    await override.check();
    assertCurrent();
    recordBrowserAction("checked", UCPATH_SMART_HR_OVERRIDE_LDW_CHECKBOX);
  }
  const ldw = resolveUcpathElement(page, UCPATH_SMART_HR_LAST_DATE_WORKED_INPUT);
  assertCurrent();
  await ldw.fill(input.lastDateWorked);
  assertCurrent();
  recordBrowserAction("typed", UCPATH_SMART_HR_LAST_DATE_WORKED_INPUT, input.lastDateWorked);
  assertCurrent();
  await ldw.blur();
  assertCurrent();
  await resolveUcpathElement(page, UCPATH_SMART_HR_INITIATOR_COMMENTS_FIELD)
    .fill(input.initiatorComments);
  assertCurrent();
  recordBrowserAction("typed", UCPATH_SMART_HR_INITIATOR_COMMENTS_FIELD, input.initiatorComments);
  assertCurrent();
  await resolveUcpathElement(page, UCPATH_SMART_HR_TRANSACTION_COMMENTS_FIELD)
    .fill(input.initiatorComments);
  assertCurrent();
  recordBrowserAction("typed", UCPATH_SMART_HR_TRANSACTION_COMMENTS_FIELD, input.initiatorComments);
  assertCurrent();
  await waitForUcpathState(assertCurrent, page, UCPATH_SMART_HR_TERMINATION_STAGED);

  assertCurrent();
  const transactionIdDisplay = await textOf(assertCurrent, page.locator(DRIVER_ANCHOR.wizardTransactionIdDisplay));
  if (transactionIdDisplay !== "NEW") {
    throw new Error(
      `the staged Smart HR wizard displays Transaction ID ${JSON.stringify(transactionIdDisplay)} `
      + 'rather than "NEW"; a staged wizard that already carries a number is not a staged wizard',
    );
  }
  assertCurrent();
  const lastDateWorked = await ldw.inputValue();
  assertCurrent();
  const lastDateWorkedOverridden = await override.isChecked();
  assertCurrent();
  return { lastDateWorked, lastDateWorkedOverridden };
}

export async function completeTerminationWizard(
  assertCurrent: () => void,
  page: Page,
  input: UcpathTerminationTarget,
  observedAt: string,
): Promise<UcpathTerminationStaging> {
  await createTransaction(assertCurrent, page, input);
  const { observedName } = await resolveSubject(assertCurrent, page, input);
  const { options, reason } = await selectReason(assertCurrent, page, input);
  const { emplId, observedEmplRecord, observedEffectiveDate } = await readJob(assertCurrent, page, input);
  const { lastDateWorked, lastDateWorkedOverridden } = await fillInformation(assertCurrent, page, input);
  return UcpathTerminationStagingSchema.parse({
    stagedPageState: UCPATH_SMART_HR_TERMINATION_STAGED,
    emplId,
    observedName,
    observedEmplRecord,
    template: input.template,
    transactionDate: input.effectiveDate,
    effectiveDate: observedEffectiveDate,
    resolvedReasonOption: reason.label,
    observedReasonOptions: options.map((option) => option.label),
    lastDateWorked,
    lastDateWorkedOverridden,
    transactionIdDisplay: "NEW",
    observedAt,
  });
}

export async function readStagedWizardSubjectOnPage(assertCurrent: () => void, page: Page): Promise<string> {
  assertCurrent();
  const name = await page.evaluate(() => {
    const cells = [...document.querySelectorAll("td")];
    const labels = cells.filter((cell) => (cell.textContent ?? "").trim() === "Name:");
    if (labels.length !== 1) return { state: "ambiguous" as const, labels: labels.length };
    let cursor = labels[0]?.nextElementSibling ?? null;
    while (cursor !== null) {
      const text = (cursor.textContent ?? "").trim();
      if (text.length > 0) return { state: "read" as const, name: text };
      cursor = cursor.nextElementSibling;
    }
    return { state: "empty" as const };
  });
  if (name.state === "ambiguous") {
    throw new Error(
      `the staged Smart HR page carries ${String(name.labels)} "Name:" labels; exactly one is `
      + "required to bind the subject, and a page that lost or duplicated it is not the page this "
      + "run staged",
    );
  }
  if (name.state === "empty") {
    throw new Error(
      'the staged Smart HR page renders a "Name:" label with no value beside it; there is no '
      + "subject on this page to bind the write to",
    );
  }
  assertCurrent();
  return name.name;
}

export function wizardOwner(page: Page, staged: UcpathTerminationStaging) {
  const eid = ucpathElementById(UCPATH_SMART_HR_DETAILS_EID_INPUT).locator;
  if (eid.kind !== "css") throw new Error("Smart HR Employee ID control changed.");
  return page.evaluateHandle(fields => ({
    accepts(control: Element) {
      return fields.every(([selector, expected]) => {
        const cells = control.ownerDocument.querySelectorAll(selector);
        const cell = cells.item(0);
        if (cells.length !== 1 || !(cell instanceof HTMLElement) || !cell.checkVisibility()) return false;
        const value = cell instanceof HTMLInputElement || cell instanceof HTMLSelectElement || cell instanceof HTMLTextAreaElement
          ? cell.value : cell.innerText;
        return value.trim() === expected;
      });
    },
  }), [
    [eid.selector, staged.emplId],
    [DRIVER_ANCHOR.wizardEmplRecord, staged.observedEmplRecord],
    [DRIVER_ANCHOR.wizardJobEffectiveDate, staged.effectiveDate],
    [DRIVER_ANCHOR.wizardTransactionIdDisplay, "NEW"],
  ] as const);
}
