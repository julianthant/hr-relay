import { deepFreeze } from "../../../rules/validation/immutability.js";
import { open, person, privateHr, population, taskOutput, ucpathReadEvidence, workflowInput, workflowResult } from "./support/row-builders.js";
import type { EvidenceValueScope } from "../evidence-classification.js";

const PERSON_LOOKUP_INPUT = workflowInput("person-lookup");
const PERSON_LOOKUP_RESULT = workflowResult("person-lookup");
const CRM_RECORD = taskOutput("crm/read-onboarding-record");
const CRM_DATES = taskOutput("crm/read-onboarding-dates");
const ACTIVE_STATUS = taskOutput("workflow:person-lookup/read-active-status");

function resolvedIdentityLeaves(scope: EvidenceValueScope, prefix: string): unknown[] {
  const at = (path: string): string => (prefix.length === 0 ? path : `${prefix}.${path}`);
  return [
    ...open(scope,
      at("state"), at("shouldCheckCrm"), at("ucpathFound"), at("crmErrorCode"), at("selected"), at("selected.department"), at("selected.jobTitle"), at("selected.employeeStatus"), at("selected.hdh"),
      at("selected.hrStatus"), at("selected.startDate"), at("selected.effectiveDate"), at("selected.terminationDate"), at("selected.terminationReason"), at("crmRecord"),
      at("crmIdentity"), at("crmIdentity.department"), at("crmIdentity.firstDayOfService"), at("crmRecord.recordId"), at("crmRecord.recordUrl"), at("crmRecord.department"), at("crmRecord.firstDayOfService"), at("crmRecord.dateSigned"), at("crmState"), at("method")),
    ...privateHr(scope, at("selected.emplRecord"), at("selected.positionNumber")),
    ...person(scope, at("selected.emplId"), at("selected.name"), at("crmRecord.emplId"), at("crmRecord.name"), at("crmIdentity.emplId"), at("crmIdentity.name"), at("recoveryEid")),
    ...population(scope, at("candidateEids"), at("unselectedCrmRecords")),
  ];
}

function activeStatusLeaves(scope: EvidenceValueScope, prefix: string): unknown[] {
  const at = (path: string): string => (prefix.length === 0 ? path : `${prefix}.${path}`);
  return [
    ...open(scope, at("ucpathSelection"), at("state"), at("reason"), at("code"), at("hdh"), at("details.search"), at("details.department"),
      at("details.hrStatus"), at("details.ucpath"), at("details.crm"), at("details.startDate"), at("details.endDate"), at("details.terminationReason"), at("details.foundInUcpath")),
    ...person(scope, at("datesEid"), at("details.name"), at("details.eid"), at("details.matchedEid"), at("details.matchedName")),
    ...population(scope, at("candidateEids")),
  ];
}

function personLookupResultLeaves(scope: EvidenceValueScope): unknown[] {
  return [
    ...open(scope, "activeStatus.ucpathSelection", "activeStatus.state", "activeStatus.reason", "activeStatus.code", "activeStatus.hdh",
      "activeStatus.details.search", "activeStatus.details.department", "activeStatus.details.hrStatus", "activeStatus.details.ucpath", "activeStatus.details.crm",
      "activeStatus.details.startDate", "activeStatus.details.endDate", "activeStatus.details.terminationReason", "activeStatus.details.foundInUcpath",
      "crmDates.state", "crmDates.dates.code", "crmDates.dates.state", "crmDates.dates.reason", "crmDates.dates.employmentDate", "crmDates.dates.oathDate"),
    ...person(scope, "activeStatus.datesEid", "activeStatus.details.name", "activeStatus.details.eid", "activeStatus.details.matchedEid", "activeStatus.details.matchedName"),
    ...population(scope, "activeStatus.candidateEids"),
    ...person(scope, "crmDates.dates.emplId"),
  ];
}

export const personLookupRows: readonly unknown[] = deepFreeze([
  ...[PERSON_LOOKUP_INPUT,
    ...["person-lookup-searching", "person-lookup-cross-verify", "person-lookup-active-status", "person-lookup-crm-dates", "person-lookup-reference-check"].map(workflowInput),
  ].flatMap(scope => [
    ...person(scope, "name", "emplId", "lastName", "firstName", "dob"),
    { scope, path: "ssn", classification: "direct-identifier", transform: "drop" },
    ...open(scope, "mode", "crmCheck", "keepNonHdh", "includeCrmDates"),
  ]),

  ...ucpathReadEvidence.search,

  ...person(CRM_RECORD, "record.emplId", "record.fullName", "queriedEid"),
  ...open(CRM_RECORD, "state", "record.recordId", "record.rawStage", "reason"),

  ...person(CRM_DATES, "emplId"),
  ...open(CRM_DATES, "code", "state", "employmentDate", "oathDate", "reason"),
  ...population(taskOutput("ucpath/search-person-match"), "hits", "confirmed", "dropped"),
  ...population(taskOutput("crm/read-onboarding-results"), "records"),
  ...population(taskOutput("crm/verify-onboarding-record"), "records"),
  ...open(taskOutput("crm/verify-onboarding-record"), "state", "code", "reason"),
  ...population(taskOutput("crm/search-onboarding-records"), "records"),
  ...open(taskOutput("crm/search-onboarding-records"), "state", "code", "reason"),
  ...resolvedIdentityLeaves(taskOutput("workflow:person-lookup/read-resolved-identity"), ""),
  ...activeStatusLeaves(ACTIVE_STATUS, ""),
  ...personLookupResultLeaves(PERSON_LOOKUP_RESULT),
  ...resolvedIdentityLeaves(workflowResult("person-lookup-searching"), ""),
  ...resolvedIdentityLeaves(workflowResult("person-lookup-cross-verify"), "identity"),
  ...population(workflowResult("person-lookup-cross-verify"), "verifiedCrm.records", "crmResults.records"),
  ...open(workflowResult("person-lookup-cross-verify"), "verifiedCrm.state", "verifiedCrm.code", "verifiedCrm.reason"),
  ...activeStatusLeaves(workflowResult("person-lookup-active-status"), ""),
  ...["person-lookup-crm-dates", "person-lookup-reference-check"].flatMap(id => personLookupResultLeaves(workflowResult(id))),
]);
