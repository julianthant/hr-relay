import type { ElementHandle, Locator } from "playwright";
import { recordBrowserAction } from "../../browser-shared/action-notes.js";
import type { ElementId } from "../../../../rules/identity/ids.js";
import { KUALI_RRSS_TIMEKEEPER_FIELD } from "../../../../models/ui/kuali-rrss-document.js";
import {
  KUALI_RRSS_DEPARTMENT_FIELD,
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
import type { KualiFinalizationFields } from "../../../../models/ui/kuali-separation-finalization.js";
import type { KualiVisit } from "./document-page.js";
import { FIELD_TIMEOUT_MS, exactlyOne } from "./document-page.js";
import { guardEdit, type ChecklistOwner } from "./separation-checklist.js";
import { finalPayLocator } from "./document-controls.js";

const MODEL_COMMIT_TIMEOUT_MS = 20_000;
const STAGED_PROPS_MARKER = "__hrautoStagedProps";
async function stampModelProps(
  assertCurrent: () => void,
  handle: ElementHandle<SVGElement | HTMLElement>,
  documentNumber: string,
  what: string,
): Promise<void> {
  assertCurrent();
  const stamped = await handle.evaluate((node, marker) => {
    const element = node as unknown as Record<string, unknown>;
    const propsKey = Object.keys(element).find((key) => key.startsWith("__reactProps"));
    if (propsKey === undefined) return false;
    element[marker] = element[propsKey];
    return true;
  }, STAGED_PROPS_MARKER);
  if (!stamped) {
    throw new Error(
      `Kuali document ${documentNumber} exposes no React props on the ${what} control, so the point at `
      + "which it commits the typed value into the document model cannot be observed; refusing to reach "
      + "the fence on an unprovable staging",
    );
  }
  assertCurrent();
}

async function awaitModelPropsReplaced(
  { assertCurrent, page }: KualiVisit,
  handle: ElementHandle<SVGElement | HTMLElement>,
  documentNumber: string,
  what: string,
): Promise<void> {
  try {
    assertCurrent();
    await page.waitForFunction((bound: { node: SVGElement | HTMLElement; marker: string }) => {
      const element = bound.node as unknown as Record<string, unknown>;
      const propsKey = Object.keys(element).find((key) => key.startsWith("__reactProps"));
      if (propsKey === undefined) return false;
      const previous = element[bound.marker];
      return previous !== undefined && element[propsKey] !== previous;
    }, { node: handle, marker: STAGED_PROPS_MARKER }, { timeout: MODEL_COMMIT_TIMEOUT_MS, polling: 50 });
  } catch (error) {
    assertCurrent();
    throw new Error(
      `Kuali document ${documentNumber} did not commit the staged ${what} value into its document model `
      + `within ${String(MODEL_COMMIT_TIMEOUT_MS)}ms (measured commit point: ~723ms after the last `
      + "keystroke); refusing to reach the fence",
      { cause: error },
    );
  }
  assertCurrent();
}

type Control = ElementHandle<HTMLElement | SVGElement>;
interface Stage {
  owner: ChecklistOwner;
  verifyAction: () => Promise<void>;
  visit: KualiVisit;
  documentNumber: string;
}

async function stageText(
  id: ElementId,
  value: string,
  what: string,
  { visit, documentNumber, verifyAction, owner }: Stage,
): Promise<void> {
  const { assertCurrent, page } = visit;
  assertCurrent();
  const field = await exactlyOne(assertCurrent, page, id);
  assertCurrent();
  const handle = await field.elementHandle({ timeout: FIELD_TIMEOUT_MS });
  if (handle === null) {
    throw new Error(
      `Kuali document ${documentNumber} lost the ${what} control while staging; refusing to reach the fence`,
    );
  }
  try {
    assertCurrent();
    await stampModelProps(assertCurrent, handle, documentNumber, what);
    assertCurrent();
    await verifyAction();
    await edit(owner, handle, () => handle.fill(value, { timeout: FIELD_TIMEOUT_MS }));
    assertCurrent();
    recordBrowserAction("typed", id, value);
    assertCurrent();
    let displayed = (await handle.inputValue({ timeout: FIELD_TIMEOUT_MS })).trim();
    if (displayed !== value) {
      assertCurrent();
      await verifyAction();
      await edit(owner, handle, () => handle.fill("", { timeout: FIELD_TIMEOUT_MS }));
      assertCurrent();
      recordBrowserAction("cleared", id);
      assertCurrent();
      await verifyAction();
      await edit(owner, handle, () => handle.type(value, { delay: 30, timeout: FIELD_TIMEOUT_MS }));
      assertCurrent();
      recordBrowserAction("typed", id, value);
      assertCurrent();
      displayed = (await handle.inputValue({ timeout: FIELD_TIMEOUT_MS })).trim();
    }
    if (displayed !== value) return;
    assertCurrent();
    await awaitModelPropsReplaced(visit, handle, documentNumber, what);
  } finally {
    await handle.dispose();
  }
  assertCurrent();
}

async function edit(owner: ChecklistOwner, handle: Control, act: () => Promise<void>) {
  const guard = await guardEdit(owner, handle);
  try {
    await act();
  } finally {
    try {
      await guard.evaluate(state => state.stop());
    } finally {
      await guard.dispose();
    }
  }
}

async function stageDiscrete(
  locator: Locator,
  act: (control: Control) => Promise<void>,
  what: string,
  { visit, documentNumber, verifyAction, owner }: Stage,
): Promise<void> {
  const { assertCurrent } = visit;
  assertCurrent();
  const handle = await locator.elementHandle({ timeout: FIELD_TIMEOUT_MS });
  if (handle === null) {
    throw new Error(
      `Kuali document ${documentNumber} lost the ${what} control while staging; refusing to reach the fence`,
    );
  }
  try {
    assertCurrent();
    await stampModelProps(assertCurrent, handle, documentNumber, what);
    assertCurrent();
    await verifyAction();
    await edit(owner, handle, () => act(handle));
    assertCurrent();
    await awaitModelPropsReplaced(visit, handle, documentNumber, what);
  } finally {
    await handle.dispose();
  }
  assertCurrent();
}

async function stageDepartment(stage: Stage, fields: KualiFinalizationFields) {
  const { visit } = stage;
  const { assertCurrent, page } = visit;
  assertCurrent();
  const departmentControl = await exactlyOne(assertCurrent, page, KUALI_RRSS_DEPARTMENT_FIELD);
  assertCurrent();
  await stageDiscrete(
    departmentControl,
    async control => {
      assertCurrent();
      await control.selectOption({ label: fields.department }, { timeout: FIELD_TIMEOUT_MS });
      assertCurrent();
      recordBrowserAction("selected", KUALI_RRSS_DEPARTMENT_FIELD, fields.department);
      assertCurrent();
    },
    "department",
    stage,
  );
  assertCurrent();
  await stageText(KUALI_RRSS_PAYROLL_TITLE_CODE_FIELD, fields.payrollTitleCode, "payroll title code", stage);
  assertCurrent();
  await stageText(KUALI_RRSS_PAYROLL_TITLE_FIELD, fields.payrollTitle, "payroll title", stage);
  assertCurrent();
  const acknowledged = await exactlyOne(assertCurrent, page, KUALI_RRSS_REQUEST_ACKNOWLEDGED_CHECKBOX);
  assertCurrent();
  await stageDiscrete(
    acknowledged,
    async control => {
      assertCurrent();
      await control.setChecked(fields.requestAcknowledged, { timeout: FIELD_TIMEOUT_MS });
      assertCurrent();
      recordBrowserAction("set", KUALI_RRSS_REQUEST_ACKNOWLEDGED_CHECKBOX, fields.requestAcknowledged);
      assertCurrent();
    },
    "request acknowledged",
    stage,
  );
  assertCurrent();
  await stageText(KUALI_RRSS_TIMEKEEPER_FIELD, fields.timekeeperName, "timekeeper name", stage);
}

async function stageDates(stage: Stage, fields: KualiFinalizationFields) {
  const { visit } = stage;
  const { assertCurrent } = visit;
  assertCurrent();
  await stageText(
    KUALI_RRSS_LAST_DAY_WORKED_FIELD,
    fields.lastDayWorked,
    "last day worked",
    stage,
  );
  assertCurrent();
  await stageText(
    KUALI_RRSS_SEPARATION_DATE_FIELD,
    fields.separationDate,
    "separation date",
    stage,
  );
  assertCurrent();
  await stageText(
    KUALI_RRSS_TERMINATION_EFF_DATE_FIELD,
    fields.terminationEffectiveDate,
    "termination effective date",
    stage,
  );
}

async function stageTemplate(stage: Stage, fields: KualiFinalizationFields) {
  const { visit } = stage;
  const { assertCurrent, page } = visit;
  assertCurrent();
  const template = await exactlyOne(assertCurrent, page, KUALI_RRSS_SUBMITTED_TEMPLATE_CHECKBOX);
  assertCurrent();
  await stageDiscrete(
    template,
    async control => {
      assertCurrent();
      await control.setChecked(fields.submittedTerminationTemplate, { timeout: FIELD_TIMEOUT_MS });
      assertCurrent();
      recordBrowserAction("set", KUALI_RRSS_SUBMITTED_TEMPLATE_CHECKBOX, fields.submittedTerminationTemplate);
      assertCurrent();
    },
    "submitted termination template",
    stage,
  );
  assertCurrent();
  await stageText(KUALI_RRSS_TRANSACTION_NUMBER_FIELD, fields.transactionNumber, "transaction number", stage);
}

async function stageFinalPay(stage: Stage, fields: KualiFinalizationFields) {
  const { visit } = stage;
  const { assertCurrent } = visit;
  assertCurrent();
  const finalPay = await finalPayLocator(visit, fields.finalPay);
  assertCurrent();
  await stageDiscrete(
    finalPay,
    async control => {
      assertCurrent();
      await control.check({ timeout: FIELD_TIMEOUT_MS });
      assertCurrent();
      recordBrowserAction("checked", "kuali.rrss.final-pay", fields.finalPay);
      assertCurrent();
    },
    "final pay radio",
    stage,
  );
  assertCurrent();
  await stageText(KUALI_RRSS_TIMEKEEPER_COMMENTS_FIELD, fields.timekeeperComments, "timekeeper comments", stage);
}

export async function stageFields(visit: KualiVisit, documentNumber: string, fields: KualiFinalizationFields, binding: Pick<Stage, "owner" | "verifyAction">) {
  const stage = { visit, documentNumber, ...binding };
  await stageDepartment(stage, fields);
  await stageDates(stage, fields);
  await stageTemplate(stage, fields);
  await stageFinalPay(stage, fields);
}
