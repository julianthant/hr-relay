import { deepFreeze } from "../../../../rules/validation/immutability.js";
import { DateOnlySchema, ScenarioIdSchema } from "../../../../rules/identity/ids.js";
import { KUALI_RRSS_DOCUMENT_SCREEN, KUALI_RRSS_EID_FIELD } from "../../../../models/ui/kuali-rrss-document.js";
import {
  KUALI_RRSS_DEPARTMENT_FIELD,
  KUALI_RRSS_DISPLAYED_FORM_TYPE,
  KUALI_RRSS_DISPLAYED_NUMBER,
  KUALI_RRSS_EMPLOYEE_NAME_FIELD,
  KUALI_RRSS_FINAL_PAY_STUDENT_RADIO,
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
} from "../../../../models/ui/kuali-separation-document.js";
import { KUALI_RRSS_SPACE_ID } from "./rrss-identity-ui-registry.js";

// Separate evidence manifests retain each surface's own verification timestamp.
export const READ_FIXTURE_EVIDENCE = "tests/support/fixtures/ui/kuali/separation-document.fixture.json";

export const READ_LIVE_EVIDENCE = "tests/support/fixtures/ui/kuali/separation-document.live.json";

const READ_SURFACE_SCENARIO = "ui/kuali-separation-document-read-surface";

export const READ_VERIFIED_AT = "2026-08-14";

function readVerification(legacyKey: string) {
  return {
    verifiedAt: DateOnlySchema.parse(READ_VERIFIED_AT),
    fixtureEvidenceRef: READ_FIXTURE_EVIDENCE,
    liveReadOnlyEvidenceRef: READ_LIVE_EVIDENCE,
    scenarios: [ScenarioIdSchema.parse(READ_SURFACE_SCENARIO)],
    portMapRows: [{ system: "kuali" as const, legacyKey }],
  };
}

function readElement(input: Readonly<{
  id: typeof KUALI_RRSS_EID_FIELD;
  label: string;
  searchTerms: readonly string[];
  role: "textbox" | "combobox" | "checkbox" | "radio";
  name: string;
  sensitivity: "public" | "hr" | "restricted";
  legacyKey: string;
}>) {
  return {
    id: input.id,
    system: "kuali" as const,
    screen: KUALI_RRSS_DOCUMENT_SCREEN,
    label: input.label,
    searchTerms: input.searchTerms,
    role: "field" as const,
    effect: "observe" as const,
    sensitivity: input.sensitivity,
    locator: { kind: "role-exact-name", role: input.role, name: input.name, exact: true },
    requiredStates: [KUALI_RRSS_SEPARATION_READY],
    verification: readVerification(input.legacyKey),
    selectorKey: input.legacyKey,
    supersedes: [],
  };
}

export const KUALI_RRSS_READ_ROWS = deepFreeze({
  elements: [
    readElement({
      id: KUALI_RRSS_EMPLOYEE_NAME_FIELD,
      label: "RRSS document employee name field",
      searchTerms: ["kuali rrss document employee name field"],
      role: "textbox",
      name: "Employee Last Name, First Name*",
      sensitivity: "hr",
      legacyKey: "separationForm.employeeName()",
    }),
    readElement({
      id: KUALI_RRSS_LAST_DAY_WORKED_FIELD,
      label: "RRSS document last day worked field",
      searchTerms: ["kuali rrss document last day worked field"],
      role: "textbox",
      name: "Last Day Worked*",
      sensitivity: "hr",
      legacyKey: "separationForm.lastDayWorked()",
    }),
    readElement({
      id: KUALI_RRSS_SEPARATION_DATE_FIELD,
      label: "RRSS document separation date field",
      searchTerms: ["kuali rrss document separation date field"],
      role: "textbox",
      name: "Separation Date (Last day actively employed)*",
      sensitivity: "hr",
      legacyKey: "separationForm.separationDate()",

    }),
    readElement({
      id: KUALI_RRSS_TERMINATION_TYPE_FIELD,
      label: "RRSS document type of termination select",
      searchTerms: ["kuali rrss document type of termination select"],
      role: "combobox",
      name: "Type of Termination*",
      sensitivity: "hr",
      legacyKey: "separationForm.terminationType()",
    }),
    readElement({
      id: KUALI_RRSS_LOCATION_FIELD,
      label: "RRSS document location field",
      searchTerms: ["kuali rrss document location field"],
      role: "textbox",
      name: "Location*",
      sensitivity: "public",
      legacyKey: "separationForm.location()",

    }),
    readElement({
      id: KUALI_RRSS_REQUEST_ACKNOWLEDGED_CHECKBOX,
      label: "RRSS document request acknowledged checkbox",
      searchTerms: ["kuali rrss document request acknowledged checkbox"],
      role: "checkbox",
      name: "Request Acknowledged - In Progress",
      sensitivity: "public",
      legacyKey: "timekeeperTasks.requestAcknowledgedCheckbox()",
    }),
    readElement({
      id: KUALI_RRSS_TIMEKEEPER_COMMENTS_FIELD,
      label: "RRSS document timekeeper approver comments field",
      searchTerms: ["kuali rrss document timekeeper approver comments field"],
      role: "textbox",
      name: "Timekeeper/Approver Comments:",
      sensitivity: "hr",
      legacyKey: "timekeeperTasks.timekeeperComments()",
    }),
    readElement({
      id: KUALI_RRSS_TERMINATION_EFF_DATE_FIELD,
      label: "RRSS document termination effective date field",
      searchTerms: ["kuali rrss document termination effective date field"],
      role: "textbox",
      name: "Termination Effective Date*",
      sensitivity: "hr",
      legacyKey: "finalTransactions.terminationEffDate()",
    }),
    readElement({
      id: KUALI_RRSS_DEPARTMENT_FIELD,
      label: "RRSS document department select",
      searchTerms: ["kuali rrss document department select"],
      role: "combobox",
      name: "Department*",
      sensitivity: "public",
      legacyKey: "finalTransactions.department()",
    }),
    readElement({
      id: KUALI_RRSS_PAYROLL_TITLE_CODE_FIELD,
      label: "RRSS document payroll title code field",
      searchTerms: ["kuali rrss document payroll title code field"],
      role: "textbox",
      name: "Payroll Title Code*",
      sensitivity: "public",
      legacyKey: "finalTransactions.payrollTitleCode()",
    }),
    readElement({
      id: KUALI_RRSS_PAYROLL_TITLE_FIELD,
      label: "RRSS document payroll title field",
      searchTerms: ["kuali rrss document payroll title field"],
      role: "textbox",
      name: "Payroll Title*",
      sensitivity: "public",
      legacyKey: "finalTransactions.payrollTitle()",
    }),
    readElement({
      id: KUALI_RRSS_SUBMITTED_TEMPLATE_CHECKBOX,
      label: "RRSS document submitted termination template checkbox",
      searchTerms: ["kuali rrss document submitted termination template checkbox"],
      role: "checkbox",
      name: "Submitted Termination Template",
      sensitivity: "public",
      legacyKey: "transactionResults.submittedTemplateCheckbox()",
    }),
    readElement({
      id: KUALI_RRSS_TRANSACTION_NUMBER_FIELD,
      label: "RRSS document transaction number field",
      searchTerms: ["kuali rrss document transaction number field"],
      role: "textbox",
      name: "Transaction Number:*",
      sensitivity: "restricted",
      legacyKey: "transactionResults.transactionNumber()",
    }),
    readElement({
      id: KUALI_RRSS_FINAL_PAY_STUDENT_RADIO,
      label: "RRSS document does-not-need-final-pay student radio",
      searchTerms: ["kuali rrss document final pay student employee radio"],
      role: "radio",
      name: "Does not need Final Pay (student employee)",
      sensitivity: "public",
      legacyKey: "transactionResults.doesNotNeedFinalPayRadio()",
    }),
  ],
  states: [
    {
      id: KUALI_RRSS_SEPARATION_READY,
      system: "kuali",
      screen: KUALI_RRSS_DOCUMENT_SCREEN,
      label: "RRSS separation document loaded and proved to be a separation form",
      searchTerms: ["kuali rrss separation document ready state"],
      sensitivity: "restricted",

      evidence: [
        { kind: "action-view-url", space: KUALI_RRSS_SPACE_ID },
        { kind: "document-number-heading", level: 1 },
        { kind: "document-title-form-name", formName: KUALI_SEPARATION_FORM_TYPE },
        { kind: "element", element: KUALI_RRSS_EID_FIELD },
        { kind: "element", element: KUALI_RRSS_TERMINATION_TYPE_FIELD },
      ],
      // Kuali paints the document heading, title and controls in stages; readiness waits for all required facts.
      timeoutMs: 30_000,
      verification: readVerification("separationForm.employeeName()"),
    },
  ],
  observations: [
    {
      id: KUALI_RRSS_DISPLAYED_NUMBER,
      system: "kuali",
      screen: KUALI_RRSS_DOCUMENT_SCREEN,
      label: "Displayed RRSS document number",
      searchTerms: ["authoritative kuali rrss displayed document number"],
      sensitivity: "public",
      valueType: "document-number",
      read: { kind: "document-number-heading", level: 1, trim: true, valueType: "document-number" },

      authoritativeFor: ["subject"],
      verification: readVerification("separationForm.employeeName()"),
    },
    {
      id: KUALI_RRSS_DISPLAYED_FORM_TYPE,
      system: "kuali",
      screen: KUALI_RRSS_DOCUMENT_SCREEN,
      label: "Displayed RRSS document form type",
      searchTerms: ["authoritative kuali rrss displayed form type"],
      sensitivity: "public",
      valueType: "form-type",
      read: { kind: "document-title-form-name", trim: true, valueType: "form-type" },
      /** S2's proof: it is what promotes `…ready` to `…separation-ready`. */
      authoritativeFor: ["page-state"],
      verification: readVerification("separationForm.terminationType()"),
    },
  ],
  scenarios: [
    {
      id: READ_SURFACE_SCENARIO,
      kind: "ui-verification",
      title: "The Kuali separation-document read surface resolves to exactly one node per field",
      system: "kuali",
      semanticIds: [
        KUALI_RRSS_EMPLOYEE_NAME_FIELD,
        KUALI_RRSS_LAST_DAY_WORKED_FIELD,
        KUALI_RRSS_SEPARATION_DATE_FIELD,
        KUALI_RRSS_TERMINATION_TYPE_FIELD,
        KUALI_RRSS_LOCATION_FIELD,
        KUALI_RRSS_REQUEST_ACKNOWLEDGED_CHECKBOX,
        KUALI_RRSS_TIMEKEEPER_COMMENTS_FIELD,
        KUALI_RRSS_TERMINATION_EFF_DATE_FIELD,
        KUALI_RRSS_DEPARTMENT_FIELD,
        KUALI_RRSS_PAYROLL_TITLE_CODE_FIELD,
        KUALI_RRSS_PAYROLL_TITLE_FIELD,
        KUALI_RRSS_SUBMITTED_TEMPLATE_CHECKBOX,
        KUALI_RRSS_TRANSACTION_NUMBER_FIELD,
        KUALI_RRSS_FINAL_PAY_STUDENT_RADIO,
        KUALI_RRSS_SEPARATION_READY,
        KUALI_RRSS_DISPLAYED_NUMBER,
        KUALI_RRSS_DISPLAYED_FORM_TYPE,
      ],
      fixtureEvidenceRef: READ_FIXTURE_EVIDENCE,
      liveReadOnlyEvidenceRef: READ_LIVE_EVIDENCE,
      assertions: ["recipe-resolves", "exactly-one-visible", "exactly-one-editable"],
    },
  ],
});
