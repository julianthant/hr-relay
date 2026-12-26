import { recordBrowserAction } from "../../browser-shared/action-notes.js";
import { EidSchema } from "../../../../rules/identity/ids.js";
import {
  KUALI_RRSS_EID_FIELD,
  KUALI_RRSS_TIMEKEEPER_FIELD,
  KualiActionIdSchema,
  KualiDocumentNumberSchema,
} from "../../../../models/ui/kuali-rrss-document.js";
import {
  KUALI_BLANK_OPTION_TEXT,
  KUALI_RRSS_DEPARTMENT_FIELD,
  KUALI_RRSS_EMPLOYEE_NAME_FIELD,
  KUALI_RRSS_LAST_DAY_WORKED_FIELD,
  KUALI_RRSS_LOCATION_FIELD,
  KUALI_RRSS_PAYROLL_TITLE_CODE_FIELD,
  KUALI_RRSS_PAYROLL_TITLE_FIELD,
  KUALI_RRSS_REQUEST_ACKNOWLEDGED_CHECKBOX,
  KUALI_RRSS_SEPARATION_DATE_FIELD,
  KUALI_RRSS_SEPARATION_READY,
  KUALI_RRSS_SUBMITTED_TEMPLATE_CHECKBOX,
  KUALI_RRSS_TERMINATION_EFF_DATE_FIELD,
  KUALI_RRSS_TERMINATION_TYPE_FIELD,
  KUALI_RRSS_TIMEKEEPER_COMMENTS_FIELD,
  KUALI_RRSS_TRANSACTION_NUMBER_FIELD,
  KUALI_SEPARATION_FORM_TYPE,
  KualiSeparationDocumentReadSchema,
  KualiSeparationDocumentSchema,
  KualiTransactionNumberSchema,
  parseKualiFormDate,
} from "../../../../models/ui/kuali-separation-document.js";
import type {
  KualiDateField,
  KualiOptionField,
  KualiSeparationDocumentRead,
  KualiTextField,
  KualiTransactionNumberField,
} from "../../../../models/ui/kuali-separation-document.js";
import { readChecklistRefusal } from "./separation-checklist.js";
import type { KualiVisit } from "./document-page.js";
import {
  NAVIGATION_TIMEOUT_MS,
  STATE_TIMEOUT_MS,
  documentUrl,
  assertExactKualiDocumentUrl,
  probeDocumentNumberHeading,
  readTrimmedInput,
  DOCUMENT_TITLE_FORM_NAME,
  readDocumentFormType,
} from "./document-page.js";
import {
  FINAL_PAY_OPTION_LABELS,
  readSelect,
  readCheckbox,
  readInternalText,
  readInternalSelect,
  readFinalPayChoice,
} from "./document-controls.js";

const INTERNAL_DIVISION_FIELD = "Division*";
const INTERNAL_EMPLOYEE_TYPE_FIELD = "Employee Type*";
const INTERNAL_STUDENT_TITLE_CODE_FIELD = "Student Title Code*";
const INTERNAL_ADDITIONAL_COMMENTS_FIELD = "Additional Separation Comments (Optional)";
const textField = (value: string): KualiTextField => (value.length === 0
  ? { state: "absent", reason: "the control is present on the form and holds no value" }
  : { state: "present", value });

const optionField = (value: string): KualiOptionField => (
  value === KUALI_BLANK_OPTION_TEXT || value.length === 0
    ? {
      state: "absent",
      reason: `the select sits on Kuali's blank sentinel ${JSON.stringify(KUALI_BLANK_OPTION_TEXT)}`,
    }
    : { state: "present", value });

export async function readSeparationDocument(visit: KualiVisit, input: Readonly<{
  actionId: string;
  documentNumber: string;
}>): Promise<KualiSeparationDocumentRead> {
  const { assertCurrent, page, now } = visit;
  const actionId = KualiActionIdSchema.parse(input.actionId);
  const expectedNumber = KualiDocumentNumberSchema.parse(input.documentNumber);
  visit.staged = undefined;
  assertCurrent();
  await page.goto(documentUrl(actionId), {
    waitUntil: "domcontentloaded",
    timeout: NAVIGATION_TIMEOUT_MS,
  });
  assertCurrent();
  recordBrowserAction("opened", "kuali.separation-document");
  assertCurrent();
  assertExactKualiDocumentUrl(page.url(), actionId);

  assertCurrent();
  const heading = await probeDocumentNumberHeading(assertCurrent, page, actionId);
  if (heading.state === "unavailable") {
    assertCurrent();
    return KualiSeparationDocumentReadSchema.parse({
      state: "document-unavailable",
      actionId,
      observedUrl: page.url(),
      reason: heading.reason,
      observedAt: now(),
    });
  }
  if (heading.documentNumber !== expectedNumber) {
    assertCurrent();
    return KualiSeparationDocumentReadSchema.parse({
      state: "document-number-mismatch",
      actionId,
      expectedNumber,
      observedNumber: heading.documentNumber,
      observedAt: now(),
    });
  }
  const unavailable = (reason: string) => KualiSeparationDocumentReadSchema.parse({
    state: "document-unavailable", actionId, reason, observedUrl: page.url(), observedAt: now(),
  });
  const refusal = await readChecklistRefusal(visit, heading.documentNumber);
  if (refusal !== undefined) return unavailable(refusal);
  const result = await readForm(visit, actionId, heading.documentNumber);
  const changed = await readChecklistRefusal(visit, heading.documentNumber);
  return changed === undefined ? result : unavailable(changed);
}

async function readForm(visit: KualiVisit, actionId: string, documentNumber: string) {
  const { assertCurrent, page, now } = visit;
  assertCurrent();
  const formType = await readDocumentFormType(assertCurrent, page);
  if (formType.state === "unreadable") {
    assertCurrent();
    return KualiSeparationDocumentReadSchema.parse({
      state: "document-unavailable",
      actionId,
      observedUrl: page.url(),
      reason: `Kuali document ${documentNumber} never titled itself `
        + `${JSON.stringify(DOCUMENT_TITLE_FORM_NAME.source)} within ${String(STATE_TIMEOUT_MS)}ms `
        + `(observed title ${JSON.stringify(formType.observedTitle)}); the form's own type cannot be read`,
      observedAt: now(),
    });
  }
  if (formType.formType !== KUALI_SEPARATION_FORM_TYPE) {
    assertCurrent();
    return KualiSeparationDocumentReadSchema.parse({
      state: "not-a-separation-document",
      actionId,
      documentNumber,
      observedFormType: formType.formType,
      observedAt: now(),
    });
  }

  assertCurrent();
  const rawEid = await readTrimmedInput(assertCurrent, page, KUALI_RRSS_EID_FIELD);
  const parsedEid = rawEid.length === 0 ? undefined : EidSchema.safeParse(rawEid);
  if (parsedEid !== undefined && !parsedEid.success) {
    assertCurrent();
    return KualiSeparationDocumentReadSchema.parse({
      state: "unreadable-eid",
      actionId,
      documentNumber,
      raw: rawEid,
      observedAt: now(),
    });
  }
  const dates = await readDates(visit, actionId, documentNumber);
  if (typeof dates !== "function") return dates;
  const fields = await readSelections(visit, documentNumber);
  return assembleDocument(visit, { actionId, documentNumber, formType: formType.formType, parsedEid, dateField: dates }, fields);
}

async function readDates(visit: KualiVisit, actionId: string, documentNumber: string) {
  const { assertCurrent, page, now } = visit;
  assertCurrent();
  const dates: { field: "lastDayWorked" | "separationDate" | "terminationEffectiveDate"; raw: string }[] = [
    { field: "lastDayWorked", raw: await readTrimmedInput(assertCurrent, page, KUALI_RRSS_LAST_DAY_WORKED_FIELD) },
    { field: "separationDate", raw: await readTrimmedInput(assertCurrent, page, KUALI_RRSS_SEPARATION_DATE_FIELD) },
    {
      field: "terminationEffectiveDate",
      raw: await readTrimmedInput(assertCurrent, page, KUALI_RRSS_TERMINATION_EFF_DATE_FIELD),
    },
  ];
  const parsedDates = new Map<string, KualiDateField>();
  for (const { field, raw } of dates) {
    if (raw.length === 0) {
      parsedDates.set(field, {
        state: "absent",
        reason: "the date control is present on the form and holds no value",
      });
      continue;
    }
    const value = parseKualiFormDate(raw);
    if (value === null) {
      assertCurrent();
      return KualiSeparationDocumentReadSchema.parse({
        state: "unparseable-date",
        actionId,
        documentNumber,
        field,
        raw,
        observedAt: now(),
      });
    }
    parsedDates.set(field, { state: "present", raw, value });
  }
  const dateField = (field: string): KualiDateField => {
    const value = parsedDates.get(field);
    if (value === undefined) throw new Error(`Kuali separation read did not visit date field ${field}`);
    return value;
  };

  return dateField;
}

async function readSelections(visit: KualiVisit, documentNumber: string) {
  const { assertCurrent, page } = visit;
  assertCurrent();
  const terminationType = await readSelect(visit, KUALI_RRSS_TERMINATION_TYPE_FIELD);
  assertCurrent();
  const department = await readSelect(visit, KUALI_RRSS_DEPARTMENT_FIELD);
  assertCurrent();
  const division = await readInternalSelect(visit, INTERNAL_DIVISION_FIELD);
  assertCurrent();
  const employeeType = await readInternalSelect(visit, INTERNAL_EMPLOYEE_TYPE_FIELD);
  assertCurrent();
  const studentTitleCode = await readInternalSelect(visit, INTERNAL_STUDENT_TITLE_CODE_FIELD);

  assertCurrent();
  const rawTransactionNumber = await readTrimmedInput(assertCurrent, page, KUALI_RRSS_TRANSACTION_NUMBER_FIELD);
  const transactionNumber: KualiTransactionNumberField = rawTransactionNumber.length === 0
    ? { state: "absent", reason: "the transaction-number control is present on the form and holds no value" }
    : KualiTransactionNumberSchema.safeParse(rawTransactionNumber).success
      ? { state: "present", value: rawTransactionNumber }
      : {
        state: "unrecognized",
        raw: rawTransactionNumber,
        reason: "the value is not a UCPath transaction number (T followed by 6-12 digits); it is kept "
          + "verbatim rather than reported as empty, because 'the field holds something we do not "
          + "recognise' and 'the field is empty' are different facts",
      };

  assertCurrent();
  const finalPayChoice = await readFinalPayChoice(visit, documentNumber);
  return { terminationType, department, division, employeeType, studentTitleCode, transactionNumber, finalPayChoice };
}

interface DocumentIdentity {
  actionId: string;
  documentNumber: string;
  formType: string;
  parsedEid: ReturnType<typeof EidSchema.safeParse> | undefined;
  dateField: (field: string) => KualiDateField;
}

type Selections = Awaited<ReturnType<typeof readSelections>>;

async function readEmployee(visit: KualiVisit, identity: DocumentIdentity, fields: Selections) {
  const { assertCurrent, page } = visit;
  const { parsedEid } = identity;
  const { employeeType, studentTitleCode, division } = fields;
  return {
    name: textField(await readTrimmedInput(assertCurrent, page, KUALI_RRSS_EMPLOYEE_NAME_FIELD)),
    eid: parsedEid === undefined || !parsedEid.success
      ? { state: "absent", reason: "the EID control is present on the form and holds no value" }
      : { state: "present", value: parsedEid.data },
    employeeType: optionField(employeeType.selected),
    studentTitleCode: optionField(studentTitleCode.selected),
    division: optionField(division.selected),
    location: textField(await readTrimmedInput(assertCurrent, page, KUALI_RRSS_LOCATION_FIELD)),
  };
}

async function readTransactions(visit: KualiVisit, dateField: DocumentIdentity["dateField"], fields: Selections) {
  const { assertCurrent, page } = visit;
  const { department, transactionNumber, finalPayChoice } = fields;
  return {
    terminationEffectiveDate: dateField("terminationEffectiveDate"),
    department: optionField(department.selected),
    payrollTitleCode: textField(await readTrimmedInput(assertCurrent, page, KUALI_RRSS_PAYROLL_TITLE_CODE_FIELD)),
    payrollTitle: textField(await readTrimmedInput(assertCurrent, page, KUALI_RRSS_PAYROLL_TITLE_FIELD)),
    submittedTerminationTemplate: await readCheckbox(visit, KUALI_RRSS_SUBMITTED_TEMPLATE_CHECKBOX),
    transactionNumber,
    finalPay: finalPayChoice === undefined
      ? { state: "absent", reason: "no Final Pay radio in the group is selected" }
      : { state: "present", value: finalPayChoice },
  };
}

async function assembleDocument(visit: KualiVisit, identity: DocumentIdentity, fields: Selections) {
  const { assertCurrent, page, now } = visit;
  const { actionId, documentNumber, formType, dateField } = identity;
  const { terminationType, division, employeeType, studentTitleCode, department } = fields;
  assertCurrent();
  const result = KualiSeparationDocumentReadSchema.parse({
    state: "read",
    document: KualiSeparationDocumentSchema.parse({
      pageStateId: KUALI_RRSS_SEPARATION_READY,
      actionId,
      documentNumber,
      formType: { observed: formType, matches: true },
      employee: await readEmployee(visit, identity, fields),
      separation: {
        terminationType: optionField(terminationType.selected),
        lastDayWorked: dateField("lastDayWorked"),
        separationDate: dateField("separationDate"),
        additionalComments: textField(await readInternalText(visit, INTERNAL_ADDITIONAL_COMMENTS_FIELD)),
      },
      timekeeper: {
        requestAcknowledged: await readCheckbox(visit, KUALI_RRSS_REQUEST_ACKNOWLEDGED_CHECKBOX),
        name: textField(await readTrimmedInput(assertCurrent, page, KUALI_RRSS_TIMEKEEPER_FIELD)),
        comments: textField(await readTrimmedInput(assertCurrent, page, KUALI_RRSS_TIMEKEEPER_COMMENTS_FIELD)),
      },
      finalTransactions: await readTransactions(visit, dateField, fields),
      options: {
        terminationType: terminationType.options,
        division: division.options,
        employeeType: employeeType.options,
        studentTitleCode: studentTitleCode.options,
        department: department.options,
        finalPay: FINAL_PAY_OPTION_LABELS,
      },
      observedAt: now(),
    }),
  });
  assertCurrent();
  return result;
}
