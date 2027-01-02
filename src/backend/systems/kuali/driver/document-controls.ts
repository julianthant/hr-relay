import { actionControl } from "./separation-checklist.js";
import type { Locator } from "playwright";
import type { ElementId } from "../../../../rules/identity/ids.js";
import { KUALI_RRSS_TIMEKEEPER_FIELD } from "../../../../models/ui/kuali-rrss-document.js";
import {
  KUALI_RRSS_DEPARTMENT_FIELD,
  KUALI_RRSS_FINAL_PAY_STUDENT_RADIO,
  KUALI_RRSS_LAST_DAY_WORKED_FIELD,
  KUALI_RRSS_PAYROLL_TITLE_CODE_FIELD,
  KUALI_RRSS_PAYROLL_TITLE_FIELD,
  KUALI_RRSS_REQUEST_ACKNOWLEDGED_CHECKBOX,
  KUALI_RRSS_SEPARATION_DATE_FIELD,
  KUALI_RRSS_SUBMITTED_TEMPLATE_CHECKBOX,
  KUALI_RRSS_TERMINATION_EFF_DATE_FIELD,
  KUALI_RRSS_TIMEKEEPER_COMMENTS_FIELD,
  KUALI_RRSS_TRANSACTION_NUMBER_FIELD,
} from "../../../../models/ui/kuali-separation-document.js";
import type { KualiFinalPayChoice } from "../../../../models/ui/kuali-separation-document.js";
import { KualiObservedFinalizationFieldsSchema } from "../../../../models/ui/kuali-separation-finalization.js";
import type { KualiObservedFinalizationFields } from "../../../../models/ui/kuali-separation-finalization.js";
import type { KualiVisit } from "./document-page.js";
import { FIELD_TIMEOUT_MS, exactlyOne, readTrimmedInput } from "./document-page.js";

const INTERNAL_FINAL_PAY_SUBMITTED = "Submitted Final Pay Request";
const INTERNAL_FINAL_PAY_TRANSFER = "Does not need Final Pay (transfer employee)";
const INTERNAL_FINAL_PAY_OTHER = "Other";

export const FINAL_PAY_OPTION_LABELS: readonly string[] = Object.freeze([
  INTERNAL_FINAL_PAY_SUBMITTED,
  "Does not need Final Pay (student employee)",
  INTERNAL_FINAL_PAY_TRANSFER,
  INTERNAL_FINAL_PAY_OTHER,
]);

export async function readSelect(visit: KualiVisit, id: ElementId): Promise<{
  readonly selected: string;
  readonly options: readonly string[];
}> {
  const { assertCurrent, page } = visit;
  assertCurrent();
  const locator = await exactlyOne(assertCurrent, page, id);
  assertCurrent();
  const read = await locator.evaluate((node) => {
    const select = node as HTMLSelectElement;
    const options = Array.from(select.options).map((option) => option.text);
    const selected = select.options[select.selectedIndex]?.text;
    return { selected, options };
  });
  if (read.selected === undefined) {
    throw new Error(
      `Kuali ${id} has no option text at its selected index; refusing to guess which option is chosen`,
    );
  }
  assertCurrent();
  return { selected: read.selected.trim(), options: read.options.map((option) => option.trim()) };
}

export async function readCheckbox(visit: KualiVisit, id: ElementId): Promise<boolean> {
  const { assertCurrent, page } = visit;
  assertCurrent();
  const locator = await exactlyOne(assertCurrent, page, id);
  assertCurrent();
  const result = await locator.isChecked({ timeout: FIELD_TIMEOUT_MS });
  assertCurrent();
  return result;
}

async function exactlyOneInternal(visit: KualiVisit,
  role: "textbox" | "combobox" | "radio",
  name: string,
): Promise<Locator> {
  const { assertCurrent, page } = visit;
  const locator = page.getByRole(role, { name, exact: true });
  try {
    assertCurrent();
    await locator.first().waitFor({ state: "attached", timeout: FIELD_TIMEOUT_MS });
  } catch (error) {
    assertCurrent();
    throw new Error(
      `Kuali driver-internal control role="${role}" name="${name}" never attached within `
      + `${String(FIELD_TIMEOUT_MS)}ms; refusing to read a document that does not show it`,
      { cause: error },
    );
  }
  assertCurrent();
  const count = await locator.count();
  if (count !== 1) {
    throw new Error(
      `Kuali driver-internal control role="${role}" name="${name}" resolved ${String(count)} nodes; `
      + "exactly one is required and there is no fallback",
    );
  }
  assertCurrent();
  return actionControl(page, locator);
}

export async function readInternalText(visit: KualiVisit, name: string): Promise<string> {
  const { assertCurrent } = visit;
  assertCurrent();
  const locator = await exactlyOneInternal(visit, "textbox", name);
  assertCurrent();
  const result = (await locator.inputValue({ timeout: FIELD_TIMEOUT_MS })).trim();
  assertCurrent();
  return result;
}

export async function readInternalSelect(visit: KualiVisit, name: string): Promise<{
  readonly selected: string;
  readonly options: readonly string[];
}> {
  const { assertCurrent } = visit;
  assertCurrent();
  const locator = await exactlyOneInternal(visit, "combobox", name);
  assertCurrent();
  const read = await locator.evaluate((node) => {
    const select = node as HTMLSelectElement;
    return {
      selected: select.options[select.selectedIndex]?.text,
      options: Array.from(select.options).map((option) => option.text),
    };
  });
  if (read.selected === undefined) {
    throw new Error(
      `Kuali driver-internal select "${name}" has no option text at its selected index; `
      + "refusing to guess which option is chosen",
    );
  }
  assertCurrent();
  return { selected: read.selected.trim(), options: read.options.map((option) => option.trim()) };
}

async function readInternalChecked(visit: KualiVisit, name: string): Promise<boolean> {
  const { assertCurrent } = visit;
  assertCurrent();
  const locator = await exactlyOneInternal(visit, "radio", name);
  assertCurrent();
  const result = await locator.isChecked({ timeout: FIELD_TIMEOUT_MS });
  assertCurrent();
  return result;
}

export async function readFinalPayChoice(visit: KualiVisit, documentNumber: string): Promise<KualiFinalPayChoice | undefined> {
  const { assertCurrent } = visit;
  assertCurrent();
  const checks: readonly (readonly [KualiFinalPayChoice, boolean])[] = [
    ["submitted-final-pay-request",
      await readInternalChecked(visit, INTERNAL_FINAL_PAY_SUBMITTED)],
    ["does-not-need-final-pay-student", await readCheckbox(visit, KUALI_RRSS_FINAL_PAY_STUDENT_RADIO)],
    ["does-not-need-final-pay-transfer",
      await readInternalChecked(visit, INTERNAL_FINAL_PAY_TRANSFER)],
    ["other",
      await readInternalChecked(visit, INTERNAL_FINAL_PAY_OTHER)],
  ];
  const selected = checks.filter(([, checked]) => checked);
  if (selected.length > 1) {
    throw new Error(
      `Kuali document ${documentNumber} reports ${String(selected.length)} Final Pay radios checked at `
      + "once; a radio group with two selections is a page we cannot describe",
    );
  }
  assertCurrent();
  return selected[0]?.[0];
}

export async function readFinalizationFields(visit: KualiVisit, documentNumber: string): Promise<{
  readonly fields: KualiObservedFinalizationFields;
  readonly departmentOptions: readonly string[];
}> {
  const { assertCurrent, page } = visit;
  assertCurrent();
  const department = await readSelect(visit, KUALI_RRSS_DEPARTMENT_FIELD);
  assertCurrent();
  const finalPay = await readFinalPayChoice(visit, documentNumber);
  assertCurrent();
  const result = {
    fields: KualiObservedFinalizationFieldsSchema.parse({
      department: department.selected,
      payrollTitleCode: await readTrimmedInput(assertCurrent, page, KUALI_RRSS_PAYROLL_TITLE_CODE_FIELD),
      payrollTitle: await readTrimmedInput(assertCurrent, page, KUALI_RRSS_PAYROLL_TITLE_FIELD),
      requestAcknowledged: await readCheckbox(visit, KUALI_RRSS_REQUEST_ACKNOWLEDGED_CHECKBOX),
      timekeeperName: await readTrimmedInput(assertCurrent, page, KUALI_RRSS_TIMEKEEPER_FIELD),

      lastDayWorked: await readTrimmedInput(assertCurrent, page, KUALI_RRSS_LAST_DAY_WORKED_FIELD),
      separationDate: await readTrimmedInput(assertCurrent, page, KUALI_RRSS_SEPARATION_DATE_FIELD),
      terminationEffectiveDate: await readTrimmedInput(assertCurrent, page, KUALI_RRSS_TERMINATION_EFF_DATE_FIELD),
      submittedTerminationTemplate: await readCheckbox(visit, KUALI_RRSS_SUBMITTED_TEMPLATE_CHECKBOX),
      transactionNumber: await readTrimmedInput(assertCurrent, page, KUALI_RRSS_TRANSACTION_NUMBER_FIELD),
      finalPay: finalPay ?? null,
      timekeeperComments: await readTrimmedInput(assertCurrent, page, KUALI_RRSS_TIMEKEEPER_COMMENTS_FIELD),
    }),
    departmentOptions: department.options,
  };
  assertCurrent();
  return result;
}

export async function finalPayLocator(visit: KualiVisit, choice: KualiFinalPayChoice): Promise<Locator> {
  const { assertCurrent, page } = visit;
  if (choice === "does-not-need-final-pay-student") {
    const result = await exactlyOne(assertCurrent, page, KUALI_RRSS_FINAL_PAY_STUDENT_RADIO);
    assertCurrent();
    return result;
  }
  if (choice === "submitted-final-pay-request") {
    const result = await exactlyOneInternal(visit, "radio", INTERNAL_FINAL_PAY_SUBMITTED);
    assertCurrent();
    return result;
  }
  if (choice === "does-not-need-final-pay-transfer") {
    const result = await exactlyOneInternal(visit, "radio", INTERNAL_FINAL_PAY_TRANSFER);
    assertCurrent();
    return result;
  }
  const result = await exactlyOneInternal(visit, "radio", INTERNAL_FINAL_PAY_OTHER);
  assertCurrent();
  return result;
}
