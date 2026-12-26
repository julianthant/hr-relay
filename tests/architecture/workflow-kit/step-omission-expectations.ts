import { CONTACT_PLAN_MANUAL } from "../../../src/workflows/emergency-contact-member/steps/contact-plan/step.js";
import { MEMBERS_STEP } from "../../../src/workflows/emergency-contact/steps/members/step.js";
import { CONTACT_PREVIEW_MANUAL } from "../../../src/workflows/emergency-contact-member/steps/contact-preview/step.js";
import { ONBASE_FILING_MANUAL } from "../../../src/workflows/emergency-contact-member/steps/onbase-filing/step.js";
import { manualReferenceReview, REFERENCE_RESULT_FORM } from "../../../src/workflow-kit/reference-check.js";
import {
  KRONOS_TIMECARD_OMISSION,
} from "../../../src/workflows/separations/workflow.js";
import { IDENTITY_CHECK_OMISSION, IDENTITY_REVIEW_OMISSION } from "../../../src/workflows/separations/steps/identity-check/step.js";
import { KUALI_EXTRACTION_OMISSION } from "../../../src/workflows/separations/steps/kuali-extraction/step.js";
import { KUALI_FINALIZATION_OMISSION } from "../../../src/workflows/separations/steps/kuali-finalization/step.js";
import { PENDING_TERMINATION_OMISSION, UCPATH_TRANSACTION_OMISSION } from "../../../src/workflows/separations/steps/ucpath-transaction/step.js";
import { ACTIVE_STATUS_MANUAL } from "../../../src/workflows/person-lookup/steps/active-status/step.js";
import { CRM_DATES_MANUAL } from "../../../src/workflows/person-lookup/steps/crm-dates/step.js";
import { CROSS_VERIFY_MANUAL } from "../../../src/workflows/person-lookup/steps/cross-verify/step.js";
import { SEARCHING_MANUAL } from "../../../src/workflows/person-lookup/steps/searching/step.js";
import { CRM_DOCUMENT_SEARCH_MANUAL } from "../../../src/workflows/crm-doc-download/steps/search-records/step.js";
import { CRM_DOCUMENT_REFERENCE_MANUAL } from "../../../src/workflows/crm-doc-download/steps/reference/step.js";
import { CRM_DOCUMENT_READ_IDOCS_MANUAL } from "../../../src/workflows/crm-doc-download/steps/read-idocs/step.js";
import { CRM_DOCUMENT_PACKAGE_MANUAL } from "../../../src/workflows/crm-doc-download/steps/package-worksheets/step.js";
import { SIGNATURE_SAVE_STEP } from "../../../src/workflows/oath-signature/steps/signature-save/step.js";
import { TRANSACTION_STEP } from "../../../src/workflows/work-study/steps/transaction/step.js";
import { UCPATH_AUTH_STEP } from "../../../src/workflows/work-study/steps/ucpath-auth/step.js";
import { DOCUMENTS_STEP } from "../../../src/workflows/i9-check-start/steps/documents/step.js";
import { PUBLICATION_STEP, RETENTION_STEP } from "../../../src/workflows/i9-check-start/steps/retention/step.js";
import { ROSTER_REFERENCE_STEP } from "../../../src/workflows/i9-check-start/steps/roster-reference/step.js";
import { CRM_DATA_MANUAL } from "../../../src/workflows/onboarding/steps/crm-data/step.js";
import { UCPATH_SEARCH_MANUAL } from "../../../src/workflows/onboarding/steps/ucpath-search/step.js";
import { I9_SEARCH_MANUAL } from "../../../src/workflows/onboarding/steps/i9-search/step.js";
import { HIRE_REVIEW_MANUAL, I9_CREATION_MANUAL, UCPATH_HIRE_MANUAL, MASTER_RESULTS_MANUAL } from "../../../src/workflows/onboarding/steps/hire-review/step.js";
import type { StepManualDeclaration, StepOmissionCascadeRow } from "../../../src/models/workflow/step-omission.js";

export const SEPARATIONS_ID = "separations";
export const PERSON_LOOKUP_ID = "person-lookup";
export const ONBOARDING_ID = "onboarding";
export const WORK_STUDY_ID = "work-study";
export const I9_CHECK_START_ID = "i9-check-start";
export const EC_ID = "emergency-contact";
export const EC_MEMBER_ID = "emergency-contact-member";
export const FIXTURE_ID = "step-omission-guard-valid";

export function sorted(ids: Iterable<string>): readonly string[] {
  return [...ids].sort((left, right) => left.localeCompare(right));
}

export const PRODUCTION_DECLARATIONS: readonly Readonly<{
  descriptor: string;
  step: string;
  declaration: StepManualDeclaration;
  fieldKeys: readonly string[];
  produces: readonly string[];
}>[] = [
  {
    descriptor: "crm-doc-download", step: "search-records", declaration: CRM_DOCUMENT_SEARCH_MANUAL,
    fieldKeys: ["records"], produces: ["document-records"],
  },
  {
    descriptor: "crm-doc-download", step: "reference", declaration: CRM_DOCUMENT_REFERENCE_MANUAL,
    fieldKeys: ["worksheetRows"], produces: [],
  },
  {
    descriptor: "crm-doc-download", step: "read-idocs", declaration: CRM_DOCUMENT_READ_IDOCS_MANUAL,
    fieldKeys: ["pdfFileNames"], produces: [],
  },
  {
    descriptor: "crm-doc-download", step: "package-worksheets", declaration: CRM_DOCUMENT_PACKAGE_MANUAL,
    fieldKeys: [], produces: [],
  },
  {
    descriptor: SEPARATIONS_ID, step: "kuali-extraction", declaration: KUALI_EXTRACTION_OMISSION,
    fieldKeys: ["employeeName", "lastDayWorked", "separationDate", "terminationType"], produces: ["plan", "termination-type"],
  },
  {
    descriptor: SEPARATIONS_ID, step: "identity-check", declaration: IDENTITY_CHECK_OMISSION,
    fieldKeys: ["emplId", "emplRecord", "department", "payrollTitleCode", "payrollTitle"], produces: ["subject", "employment", "department-option"],
  },
  {
    descriptor: SEPARATIONS_ID, step: "kronos-timecard", declaration: KRONOS_TIMECARD_OMISSION,
    fieldKeys: ["lastDayWorked", "separationDate"], produces: ["dates"],
  },
  {
    descriptor: SEPARATIONS_ID, step: "identity-review", declaration: IDENTITY_REVIEW_OMISSION,
    fieldKeys: ["emplId", "ucpathName"], produces: ["approval"],
  },
  {
    descriptor: SEPARATIONS_ID, step: "pending-termination", declaration: PENDING_TERMINATION_OMISSION,
    fieldKeys: [], produces: [],
  },
  {
    descriptor: SEPARATIONS_ID, step: "ucpath-transaction", declaration: UCPATH_TRANSACTION_OMISSION,
    fieldKeys: ["transactionNumber", "approvalStatus", "effectiveDate"], produces: ["receipt"],
  },
  {
    descriptor: SEPARATIONS_ID, step: "kuali-finalization", declaration: KUALI_FINALIZATION_OMISSION,
    fieldKeys: [], produces: [],
  },
  {
    descriptor: PERSON_LOOKUP_ID, step: "searching", declaration: SEARCHING_MANUAL,
    fieldKeys: ["emplId", "name", "department", "jobTitle", "hrStatus", "employeeStatus", "hdh"], produces: ["searching", "matching", "search-identity"],
  },
  {
    descriptor: PERSON_LOOKUP_ID, step: "cross-verify", declaration: CROSS_VERIFY_MANUAL,
    fieldKeys: ["name", "firstDayOfService"], produces: ["crm-identity"],
  },
  {
    descriptor: PERSON_LOOKUP_ID, step: "active-status", declaration: ACTIVE_STATUS_MANUAL,
    fieldKeys: ["state", "hrStatus", "startDate", "endDate", "terminationReason", "ucpath"], produces: ["active-status"],
  },
  {
    descriptor: PERSON_LOOKUP_ID, step: "crm-dates", declaration: CRM_DATES_MANUAL,
    fieldKeys: ["employmentDate", "oathDate"], produces: ["crm-dates"],
  },
  {
    descriptor: ONBOARDING_ID, step: "crm-data", declaration: CRM_DATA_MANUAL, produces: ["crm-source"],
    fieldKeys: ["recordUrl", "firstName", "lastName", "middleName", "personalEmail", "workEmail", "email", "dob", "ssn", "phone",
      "address", "addressLine2", "city", "state", "postalCode", "positionNumber", "department", "recruitmentNumber", "appointment", "wage", "effectiveDate", "expectedJobEndDate"],
  },
  { descriptor: ONBOARDING_ID, step: "ucpath-search", declaration: UCPATH_SEARCH_MANUAL, fieldKeys: ["match", "emplId"], produces: [] },
  { descriptor: ONBOARDING_ID, step: "i9-search", declaration: I9_SEARCH_MANUAL, fieldKeys: ["i9Status", "profileId"], produces: [] },
  { descriptor: ONBOARDING_ID, step: "hire-review", declaration: HIRE_REVIEW_MANUAL, fieldKeys: ["decision", "emplId"], produces: [] },
  { descriptor: ONBOARDING_ID, step: "reference-check", declaration: { form: REFERENCE_RESULT_FORM, produces: {} }, fieldKeys: ["referenceResult"], produces: [] },
  { descriptor: ONBOARDING_ID, step: "i9-creation", declaration: I9_CREATION_MANUAL, fieldKeys: [], produces: [] },
  { descriptor: ONBOARDING_ID, step: "ucpath-hire", declaration: UCPATH_HIRE_MANUAL, fieldKeys: [], produces: [] },
  { descriptor: ONBOARDING_ID, step: "master-results", declaration: MASTER_RESULTS_MANUAL, fieldKeys: [], produces: [] },
  {
    descriptor: WORK_STUDY_ID, step: "ucpath-auth", declaration: UCPATH_AUTH_STEP.manual,
    fieldKeys: ["emplId", "displayedName", "positionNumber", "effectiveDate", "positionChangeReason", "positionPool"], produces: ["paypath-position"],
  },
  {
    descriptor: WORK_STUDY_ID, step: "transaction", declaration: TRANSACTION_STEP.manual,
    fieldKeys: [], produces: [],
  },
  { descriptor: "oath-signature", step: "reference-check", declaration: { form: REFERENCE_RESULT_FORM, produces: { "reference-fields-signature-profile": manualReferenceReview } },
    fieldKeys: ["referenceResult"], produces: ["reference-fields-signature-profile"] },
  { descriptor: "oath-signature", step: "signature-save", declaration: SIGNATURE_SAVE_STEP.manual, fieldKeys: [], produces: [] },
  ...[DOCUMENTS_STEP, ROSTER_REFERENCE_STEP, RETENTION_STEP, PUBLICATION_STEP]
    .map(step => ({ descriptor: I9_CHECK_START_ID, step: step.key, declaration: step.manual, fieldKeys: [], produces: [] })),
  { descriptor: EC_ID, step: MEMBERS_STEP.key, declaration: MEMBERS_STEP.manual, fieldKeys: [], produces: [] },
  { descriptor: EC_MEMBER_ID, step: "contact-plan", declaration: CONTACT_PLAN_MANUAL, fieldKeys: ["emplId"], produces: ["map-contact"] },
  { descriptor: EC_MEMBER_ID, step: "reference-check", declaration: { form: REFERENCE_RESULT_FORM, produces: { "reference-fields-read-contacts": manualReferenceReview } },
    fieldKeys: ["referenceResult"], produces: ["reference-fields-read-contacts"] },
  { descriptor: EC_MEMBER_ID, step: "contact-preview", declaration: CONTACT_PREVIEW_MANUAL, fieldKeys: [], produces: [] },
  { descriptor: EC_MEMBER_ID, step: "onbase-filing", declaration: ONBASE_FILING_MANUAL, fieldKeys: [], produces: [] },
];

export const REQUIRED_SWEEP_ROWS: readonly string[] = [
  ...PRODUCTION_DECLARATIONS.map(({ descriptor, step }) => `${descriptor}::${step}`),
  `${FIXTURE_ID}::identity-check`,
];

export const PRODUCTION_CASCADE_ROWS: Readonly<Record<string, StepOmissionCascadeRow>> = {
  "crm-doc-download::search-records": { state: "omittable", forces: [] },
  "crm-doc-download::reference": { state: "omittable", forces: ["read-idocs", "package-worksheets"] },
  "crm-doc-download::read-idocs": { state: "omittable", forces: ["package-worksheets"] },
  "crm-doc-download::package-worksheets": { state: "omittable", forces: [] },
  "separations::kuali-extraction": { state: "omittable", forces: ["identity-check", "identity-review", "kuali-finalization"] },
  "separations::identity-check": { state: "omittable", forces: ["identity-review"] },
  "separations::kronos-timecard": { state: "omittable", forces: [] },
  "separations::identity-review": { state: "omittable", forces: [] },
  "separations::pending-termination": { state: "omittable", forces: [] },
  "separations::ucpath-transaction": { state: "omittable", forces: [] },
  "separations::kuali-finalization": { state: "omittable", forces: [] },
  "person-lookup::searching": { state: "omittable", forces: [] },
  "person-lookup::cross-verify": { state: "omittable", forces: [] },
  "person-lookup::active-status": { state: "omittable", forces: [] },
  "person-lookup::crm-dates": { state: "omittable", forces: [] },
  "onboarding::crm-data": { state: "omittable", forces: [] },
  "onboarding::ucpath-search": { state: "omittable", forces: ["i9-search", "hire-review", "i9-creation", "ucpath-hire", "master-results"] },
  "onboarding::i9-search": { state: "omittable", forces: ["hire-review", "i9-creation", "ucpath-hire", "master-results"] },
  "onboarding::hire-review": { state: "omittable", forces: ["i9-creation", "ucpath-hire", "master-results"] },
  "onboarding::reference-check": { state: "omittable", forces: [] },
  "onboarding::i9-creation": { state: "omittable", forces: ["ucpath-hire", "master-results"] },
  "onboarding::ucpath-hire": { state: "omittable", forces: ["master-results"] },
  "onboarding::master-results": { state: "omittable", forces: [] },
  "work-study::ucpath-auth": { state: "omittable", forces: [] },
  "work-study::transaction": { state: "omittable", forces: [] },
  "oath-signature::reference-check": { state: "omittable", forces: [] },
  "oath-signature::signature-save": { state: "omittable", forces: [] },
  "i9-check-start::documents": { state: "omittable", forces: ["roster-reference", "retention", "publication"] },
  "i9-check-start::roster-reference": { state: "omittable", forces: ["retention", "publication"] },
  "i9-check-start::retention": { state: "omittable", forces: ["publication"] },
  "i9-check-start::publication": { state: "omittable", forces: [] },
  "emergency-contact::members": { state: "omittable", forces: [] },
  "emergency-contact-member::contact-plan": { state: "omittable", forces: ["onbase-filing", "contact-preview"] },
  "emergency-contact-member::reference-check": { state: "omittable", forces: [] },
  "emergency-contact-member::contact-preview": { state: "omittable", forces: [] },
  "emergency-contact-member::onbase-filing": { state: "omittable", forces: [] },
};

const ONBOARDING_REFERENCE_NODES = sorted([
  "start", "crm-source", "hire-plan", "ucpath-source", "hire-subject", "write-plan", "hire-receipt", "concurrent-hire-receipt",
].flatMap(stage => [`reference-fields-${stage}`, `reference-field-review-${stage}`]));
const EC_SKIPPED_REFERENCE_NODES = sorted(["start", "map-contact"]
  .flatMap(stage => [`reference-fields-${stage}`, `reference-field-review-${stage}`]));

export const PRODUCTION_PLANS: Readonly<Record<string, Readonly<{ asserted: readonly string[]; omitted: readonly string[]; manual?: readonly string[] }>>> = {
  "crm-doc-download::search-records": { asserted: ["document-records"], omitted: [] },
  "crm-doc-download::reference": { asserted: [], omitted: ["document-row-choice", "document-rows", "workbook-reference"] },
  "crm-doc-download::read-idocs": { asserted: [], omitted: ["document-pdfs"] },
  "crm-doc-download::package-worksheets": { asserted: [], omitted: ["worksheet-archives"] },
  "separations::kuali-extraction": { asserted: ["plan", "termination-type"], omitted: ["document", "resolve-action"] },
  "separations::identity-check": { asserted: ["department-option", "employment", "subject"], omitted: ["job-summary", "name-search"] },
  "separations::kronos-timecard": { asserted: ["dates"], omitted: ["timecard", "timecard-search"] },
  "separations::identity-review": { asserted: ["approval"], omitted: ["comparison", "identity-approval"] },
  "separations::pending-termination": { asserted: [], omitted: ["clear-pending", "pending-set"] },
  "separations::ucpath-transaction": { asserted: ["receipt"], omitted: ["file-termination"] },
  "separations::kuali-finalization": { asserted: [], omitted: ["filing-presence", "finalize-kuali"] },
  "person-lookup::searching": { asserted: ["matching", "search-identity", "searching"], omitted: [] },
  "person-lookup::cross-verify": { asserted: ["crm-identity"], omitted: ["cross-verify"] },
  "person-lookup::active-status": { asserted: ["active-status"], omitted: ["crm-only-recovery"] },
  "person-lookup::crm-dates": { asserted: ["crm-dates"], omitted: [] },
  "onboarding::crm-data": { asserted: ["crm-source"], omitted: [] },
  "onboarding::ucpath-search": { asserted: [], omitted: ["hire-subject", "ucpath-source"] },
  "onboarding::i9-search": { asserted: [], omitted: ["i9-lookup", "i9-lookup-child"] },
  "onboarding::hire-review": { asserted: [], omitted: ["hire-findings", "hire-review", "other-hires"] },
  "onboarding::reference-check": { asserted: [], omitted: ONBOARDING_REFERENCE_NODES },
  "onboarding::i9-creation": { asserted: [], omitted: [], manual: ["i9-profile-plan", "i9-profile-save", "i9-remote-create", "i9-route", "write-plan"] },
  "onboarding::ucpath-hire": { asserted: [], omitted: [], manual: ["concurrent-hire-create", "concurrent-hire-receipt", "hire-create", "hire-receipt"] },
  "onboarding::master-results": { asserted: [], omitted: [], manual: ["concurrent-master-results", "master-results"] },
  "work-study::ucpath-auth": { asserted: ["paypath-position"], omitted: [] },
  "work-study::transaction": { asserted: [], omitted: ["active-status", "kronos-clock-in", "review-work-study-date", "save-transaction", "transaction-plan"] },
  "oath-signature::reference-check": { asserted: ["reference-fields-signature-profile"], omitted: ["reference-field-review-start", "reference-fields-start"] },
  "oath-signature::signature-save": { asserted: [], omitted: [], manual: ["signature-profile", "signature-save"] },
  "i9-check-start::documents": { asserted: [], omitted: ["read-approved-records", "read-documents", "read-people"] },
  "i9-check-start::roster-reference": { asserted: [], omitted: ["read-reference", "read-reference-conflicts", "read-requests", "worksheet-row-choice"] },
  "i9-check-start::retention": { asserted: [], omitted: ["check-people", "read-rows"] },
  "i9-check-start::publication": { asserted: [], omitted: [], manual: ["publish-results", "save-workbook"] },
  "emergency-contact::members": { asserted: [], omitted: ["members", "read-result"] },
  "emergency-contact-member::contact-plan": { asserted: ["map-contact"], omitted: ["contact-plan", "read-contacts"] },
  "emergency-contact-member::reference-check": { asserted: ["reference-fields-read-contacts"], omitted: EC_SKIPPED_REFERENCE_NODES },
  "emergency-contact-member::contact-preview": { asserted: [], omitted: [], manual: ["contact-preview"] },
  "emergency-contact-member::onbase-filing": { asserted: [], omitted: [], manual: ["onbase-filing"] },
};

export const PRODUCTION_WHOLE_DESCRIPTOR_PLANS: Readonly<Record<string, Readonly<{ asserted: readonly string[]; omitted: readonly string[]; manual?: readonly string[] }>>> = {
  "crm-doc-download": {
    asserted: ["document-records"],
    omitted: ["document-pdfs", "document-row-choice", "document-rows", "workbook-reference", "worksheet-archives"],
  },
  [SEPARATIONS_ID]: {
    asserted: ["approval", "dates", "department-option", "employment", "plan", "receipt", "subject", "termination-type"],
    omitted: ["clear-pending", "comparison", "document", "file-termination", "filing-presence", "finalize-kuali", "identity-approval",
      "job-summary", "name-search", "pending-set", "resolve-action", "timecard", "timecard-search"],
  },
  [PERSON_LOOKUP_ID]: {
    asserted: ["active-status", "crm-dates", "crm-identity", "matching", "search-identity", "searching"],
    omitted: ["crm-only-recovery", "cross-verify"],
  },
  [ONBOARDING_ID]: {
    asserted: ["crm-source"],
    omitted: sorted(["hire-findings", "other-hires", "hire-review", "hire-subject", "i9-lookup", "i9-lookup-child", ...ONBOARDING_REFERENCE_NODES, "ucpath-source"]),
    manual: ["concurrent-hire-create", "concurrent-hire-receipt", "concurrent-master-results", "hire-create", "hire-receipt", "i9-profile-plan",
      "i9-profile-save", "i9-remote-create", "i9-route", "master-results", "write-plan"],
  },
  "oath-signature": { asserted: ["reference-fields-signature-profile"], omitted: ["reference-field-review-start", "reference-fields-start"],
    manual: ["signature-profile", "signature-save"] },
  [WORK_STUDY_ID]: {
    asserted: ["paypath-position"],
    omitted: ["active-status", "kronos-clock-in", "review-work-study-date", "save-transaction", "transaction-plan"],
  },
  [I9_CHECK_START_ID]: {
    asserted: [],
    omitted: ["check-people", "publish-results", "read-approved-records", "read-documents", "read-people", "read-reference",
      "read-reference-conflicts", "read-requests", "read-rows", "save-workbook", "worksheet-row-choice"],
  },
  [EC_ID]: { asserted: [], omitted: ["members", "read-result"] },
  [EC_MEMBER_ID]: {
    asserted: ["map-contact", "reference-fields-read-contacts"],
    omitted: sorted(["contact-plan", "read-contacts", ...EC_SKIPPED_REFERENCE_NODES]),
    manual: ["contact-preview", "onbase-filing"],
  },
};
