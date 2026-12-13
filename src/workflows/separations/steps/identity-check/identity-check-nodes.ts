import { UcpathReadJobSummary } from "../../../../models/systems/ucpath/read-job-summary.js";
import { SearchPersonOrg } from "../../../../models/systems/ucpath/search-person-org.js";
import { SeparationsMatchActiveEmployment } from "../../../../models/workflows/separations/match-active-employment.js";
import { SeparationsMatchDepartmentOption } from "../../../../models/workflows/separations/match-department-option.js";
import { SeparationsMatchIdentity } from "../../../../models/workflows/separations/match-identity.js";
import { SeparationsMatchSeparationSubject } from "../../../../models/workflows/separations/match-separation-subject.js";
import { SeparationsVerifyIdentityApproval } from "../../../../models/workflows/separations/verify-identity-approval.js";
import { IdentityApprovalResultSchema } from "../../../../rules/separations/index.js";
import { defineStepEntries } from "../../../../workflow-kit/workflow-definition.js";
import {
  APPROVAL_NODE,
  COMPARISON_NODE,
  DEPARTMENT_NODE,
  EMPLOYMENT_NODE,
  GATE_NODE,
  IDENTITY_CHECK_STEP,
  IDENTITY_REVIEW_STEP,
  JOB_SUMMARY_NODE,
  NAME_SEARCH_NODE,
  SUBJECT_NODE,
} from "./identity-check-keys.js";

const identityCheckEntries = defineStepEntries(IDENTITY_CHECK_STEP);
const identityReviewEntries = defineStepEntries(IDENTITY_REVIEW_STEP);

const employeeIdSearch = { label: "Employee ID Search", replay: "checkpoint" } as const;
export const employeeIdSearchNode = identityCheckEntries.task(NAME_SEARCH_NODE, SearchPersonOrg, employeeIdSearch);
export const documentEmployeeIdSearchNode = identityCheckEntries.task(NAME_SEARCH_NODE, SearchPersonOrg, {
  ...employeeIdSearch,
  when: { kind: "equals", of: { from: "node", nodeId: "document", path: "employee.eid.state" }, value: "present" },
});

export const subjectNode = identityCheckEntries.task(SUBJECT_NODE, SeparationsMatchSeparationSubject, {
  label: "Separation Subject",
  replay: "checkpoint",
});

export const comparisonNode = identityReviewEntries.task(COMPARISON_NODE, SeparationsMatchIdentity, {
  label: "Identity Comparison",
  replay: "checkpoint",
});

export const identityApprovalGate = identityReviewEntries.operatorGate(GATE_NODE, {
  label: "Identity Approval",
  statusKey: "awaitingIdentityApproval",
  result: IdentityApprovalResultSchema,
  when: { kind: "is-true", of: { from: "node", nodeId: COMPARISON_NODE, path: "approvalRequired" } },
});

export const approvalNode = identityReviewEntries.task(APPROVAL_NODE, SeparationsVerifyIdentityApproval, {
  label: "Approval Check",
  replay: "always-rerun",
});

export const jobSummaryNode = identityCheckEntries.task(JOB_SUMMARY_NODE, UcpathReadJobSummary, {
  label: "Job Summary",
  replay: "checkpoint",
});

export const employmentNode = identityCheckEntries.task(EMPLOYMENT_NODE, SeparationsMatchActiveEmployment, {
  label: "Employment",
  replay: "checkpoint",
});

export const departmentOptionNode = identityCheckEntries.task(DEPARTMENT_NODE, SeparationsMatchDepartmentOption, {
  label: "Department Option",
  replay: "checkpoint",
});
