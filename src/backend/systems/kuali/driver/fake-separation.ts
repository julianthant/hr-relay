import { checklistRefusal } from "./separation-checklist.js";
import { EidSchema } from "../../../../rules/identity/ids.js";
import { KUALI_BLANK_OPTION_TEXT, KUALI_RRSS_SEPARATION_READY, KUALI_SEPARATION_FORM_TYPE, KualiSeparationDocumentReadSchema,
  KualiSeparationDocumentSchema, KualiTransactionNumberSchema, parseKualiFormDate } from "../../../../models/ui/kuali-separation-document.js";
import type { KualiDateField, KualiOptionField, KualiSeparationDocumentRead, KualiTextField, KualiTransactionNumberField } from "../../../../models/ui/kuali-separation-document.js";
import { KUALI_TERMINATION_TYPE_OPTIONS } from "../../../../rules/separations/index.js";

import type { KualiFakeWorld } from "./fake.js";

type Form = NonNullable<KualiFakeWorld["separationForm"]>;
type Request = Readonly<{ actionId: string; documentNumber: string }>;
type Visit = { world: KualiFakeWorld; input: Request; now: () => string; form: Form };

const KUALI_FAKE_DIVISION_OPTIONS: readonly string[] = Object.freeze([
  "- - -",
  "Building and Custodial Services",
  "Campus Dining and Retail",
  "Conference Services",
  "Early Childhood Education Center",
  "Facilities and Building Services",
  "Finance, Marketing and Communication",
  "Human Resources",
  "Logistics",
  "Marketing & Client Experience",
  "Payables, Travel and Campus Partnerships",
  "Residential Services and Child Care Solutions",
  "Residential Services",
  "Retail, Procurement and Partnership",
  "Strategic Procurement",
  "Technology Program Management",
  "Triton Print & Digital Media",
  "UC San Diego Bookstore",
]);
const KUALI_FAKE_EMPLOYEE_TYPE_OPTIONS: readonly string[] = Object.freeze([
  "- - -", "Career/Contract", "Limited", "Student", "Contingent Worker (volunteer)",
]);
const KUALI_FAKE_STUDENT_TITLE_CODE_OPTIONS: readonly string[] = Object.freeze([
  "- - -",
  "4921 - STDT 2",
  "4920 - STDT 3",
  "4919 - STDT 4",
  "4331 - ELECTED OFCR STDT GOVT",
  "4944 - STDT RSDNC HALLS",
]);
export const KUALI_FAKE_DEPARTMENT_OPTIONS: readonly string[] = Object.freeze([
  "- - -",
  "000141 - Early Childhood Education Center",
  "000412 - Housing/Dining/Hospitality",
  "000414 - Bookstore",
  "000422 - Triton Print & Digital Media",
  "000719 - Supply Chain Services",
]);
const KUALI_FAKE_FINAL_PAY_OPTIONS: readonly string[] = Object.freeze([
  "Submitted Final Pay Request",
  "Does not need Final Pay (student employee)",
  "Does not need Final Pay (transfer employee)",
  "Other",
]);

const textField = (value: string): KualiTextField => (value.trim().length === 0
  ? { state: "absent", reason: "the control is present on the form and holds no value" }
  : { state: "present", value: value.trim() });

const optionField = (value: string): KualiOptionField => {
  const trimmed = value.trim();
  return trimmed === KUALI_BLANK_OPTION_TEXT || trimmed.length === 0
    ? {
      state: "absent",
      reason: `the select sits on Kuali's blank sentinel ${JSON.stringify(KUALI_BLANK_OPTION_TEXT)}`,
    }
    : { state: "present", value: trimmed };
};

function pageRefusal({ world, form, input, now }: Visit) {
  const reason = checklistRefusal(world.checklist);
  if (form.headingAbsent === true || reason !== undefined) {
    return KualiSeparationDocumentReadSchema.parse({
      state: "document-unavailable",
      actionId: input.actionId,
      observedUrl: `https://ucsd.kualibuild.com/build/space/x/actions/${input.actionId}/view`,
      reason: reason ?? `Kuali action ${input.actionId} did not render a document-number heading`,
      observedAt: now(),
    });
  }
  if (world.documentNumber !== input.documentNumber) {
    return KualiSeparationDocumentReadSchema.parse({
      state: "document-number-mismatch",
      actionId: input.actionId,
      expectedNumber: input.documentNumber,
      observedNumber: world.documentNumber,
      observedAt: now(),
    });
  }
  if (form.formType !== KUALI_SEPARATION_FORM_TYPE) {
    return KualiSeparationDocumentReadSchema.parse({
      state: "not-a-separation-document",
      actionId: input.actionId,
      documentNumber: world.documentNumber,
      observedFormType: form.formType,
      observedAt: now(),
    });
  }
  return undefined;
}

function readDates({ world, form, input, now }: Visit) {
  const dates: readonly (readonly ["lastDayWorked" | "separationDate" | "terminationEffectiveDate", string])[] = [
    ["lastDayWorked", form.lastDayWorked.trim()],
    ["separationDate", form.separationDate.trim()],
    ["terminationEffectiveDate", form.terminationEffectiveDate.trim()],
  ];
  const parsedDates = new Map<string, KualiDateField>();
  for (const [field, raw] of dates) {
    if (raw.length === 0) {
      parsedDates.set(field, {
        state: "absent",
        reason: "the date control is present on the form and holds no value",
      });
      continue;
    }
    const value = parseKualiFormDate(raw);
    if (value === null) {
      return { refusal: KualiSeparationDocumentReadSchema.parse({
        state: "unparseable-date",
        actionId: input.actionId,
        documentNumber: world.documentNumber,
        field,
        raw,
        observedAt: now(),
      }) };
    }
    parsedDates.set(field, { state: "present", raw, value });
  }
  const dateField = (field: string): KualiDateField => {
    const value = parsedDates.get(field);
    if (value === undefined) throw new Error(`Kuali fake did not visit date field ${field}`);
    return value;
  };
  return { dateField };
}

function transactionField(form: Form) {
  const rawTransaction = form.transactionNumber.trim();
  const transactionNumber: KualiTransactionNumberField = rawTransaction.length === 0
    ? { state: "absent", reason: "the transaction-number control is present on the form and holds no value" }
    : KualiTransactionNumberSchema.safeParse(rawTransaction).success
      ? { state: "present", value: rawTransaction }
      : {
        state: "unrecognized",
        raw: rawTransaction,
        reason: "the value is not a UCPath transaction number (T followed by 6-12 digits); it is kept "
          + "verbatim rather than reported as empty, because 'the field holds something we do not "
          + "recognise' and 'the field is empty' are different facts",
      };
  return transactionNumber;
}

function formOptions(form: Form) {
  return {
    terminationType: form.terminationTypeOptions ?? KUALI_TERMINATION_TYPE_OPTIONS,
    division: form.divisionOptions ?? KUALI_FAKE_DIVISION_OPTIONS,
    employeeType: form.employeeTypeOptions ?? KUALI_FAKE_EMPLOYEE_TYPE_OPTIONS,
    studentTitleCode: form.studentTitleCodeOptions ?? KUALI_FAKE_STUDENT_TITLE_CODE_OPTIONS,
    department: form.departmentOptions ?? KUALI_FAKE_DEPARTMENT_OPTIONS,
    finalPay: KUALI_FAKE_FINAL_PAY_OPTIONS,
  };
}

function readFields({ world, form, input, now }: Visit, eid: string | undefined, dateField: (field: string) => KualiDateField) {
  const transactionNumber = transactionField(form);
  return KualiSeparationDocumentReadSchema.parse({
    state: "read",
    document: KualiSeparationDocumentSchema.parse({
      pageStateId: KUALI_RRSS_SEPARATION_READY,
      actionId: input.actionId,
      documentNumber: world.documentNumber,
      formType: { observed: form.formType, matches: true },
      employee: {
        name: textField(form.employeeName),
        eid: eid === undefined
          ? { state: "absent", reason: "the EID control is present on the form and holds no value" }
          : { state: "present", value: eid },
        employeeType: optionField(form.employeeType),
        studentTitleCode: optionField(form.studentTitleCode),
        division: optionField(form.division),
        location: textField(form.location),
      },
      separation: {
        terminationType: optionField(form.terminationType),
        lastDayWorked: dateField("lastDayWorked"),
        separationDate: dateField("separationDate"),
        additionalComments: textField(form.additionalComments),
      },
      timekeeper: {
        requestAcknowledged: form.requestAcknowledged,
        name: textField(form.timekeeperName),
        comments: textField(form.timekeeperComments),
      },
      finalTransactions: {
        terminationEffectiveDate: dateField("terminationEffectiveDate"),
        department: optionField(form.department),
        payrollTitleCode: textField(form.payrollTitleCode),
        payrollTitle: textField(form.payrollTitle),
        submittedTerminationTemplate: form.submittedTerminationTemplate,
        transactionNumber,
        finalPay: form.finalPay === null
          ? { state: "absent", reason: "no Final Pay radio in the group is selected" }
          : { state: "present", value: form.finalPay },
      },
      options: formOptions(form),
      observedAt: now(),
    }),
  });
}

export async function readFakeSeparation(world: KualiFakeWorld, now: () => string, input: Request): Promise<KualiSeparationDocumentRead> {
  world.events.push(`read-separation:${input.documentNumber}`);
  if (world.openThrows !== undefined) throw world.openThrows;
  const form = world.separationForm;
  if (form === undefined) {
    throw new Error(
      `Kuali fake holds no separation form for document ${world.documentNumber}; a fixture that reads `
      + "one must declare it rather than have the driver invent a page",
    );
  }
  const visit = { world, now, input, form };
  const refusal = pageRefusal(visit);
  if (refusal) return refusal;
  const rawEid = form.eid.trim();
  const parsedEid = rawEid.length === 0 ? undefined : EidSchema.safeParse(rawEid);
  if (parsedEid !== undefined && !parsedEid.success) {
    return KualiSeparationDocumentReadSchema.parse({
      state: "unreadable-eid",
      actionId: input.actionId,
      documentNumber: world.documentNumber,
      raw: rawEid,
      observedAt: now(),
    });
  }
  const dates = readDates(visit);
  if (dates.refusal) return dates.refusal;
  return readFields(visit, parsedEid?.data, dates.dateField);
}
