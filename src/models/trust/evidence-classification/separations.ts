import { deepFreeze } from "../../../rules/validation/immutability.js";
import { gateResult, open, person, population, taskOutput, workflowInput, workflowResult, writeProof } from "./support/row-builders.js";
import type { EvidenceValueScope } from "../evidence-classification.js";

type Group = [classify: typeof open, ...paths: string[]];

function section(...groups: Group[]) {
  return (scope: EvidenceValueScope, prefix = ""): unknown[] => groups.flatMap(([classify, ...paths]) =>
    classify(scope, ...paths.map(path => prefix === "" ? path : `${prefix}.${path}`)));
}

function rows(scope: EvidenceValueScope, ...groups: Group[]): unknown[] {
  return groups.flatMap(([classify, ...paths]) => classify(scope, ...paths));
}

const finalizationFieldLeaves = section([person, "timekeeperName"], [open, "department", "payrollTitleCode", "payrollTitle",
  "requestAcknowledged", "lastDayWorked", "separationDate", "terminationEffectiveDate", "submittedTerminationTemplate",
  "transactionNumber", "finalPay", "timekeeperComments"]);
const savedFinalizationLeaves = section([person, "observedEid"], [open, "kind", "actionId", "documentNumber", "source"],
  [finalizationFieldLeaves, "fields"]);
const terminationProofLeaves = section([person, "emplId", "displayedName"], [open, "kind", "effectiveDate", "transactionId",
  "approvalStatus", "source"]);
const sweepProofLeaves = section([person, "emplId"], [open, "kind", "version", "selectedTransactionIds",
  "protectedTransactionIds", "setDigest", "scannedRowCount", "observedAt", "source"]);
const filingPresenceLeaves = section([person, "emplId", "displayedName"], [open, "kind", "transactionId", "effectiveDate",
  "approvalStatus", "observedAt", "source", "receiptDisposition", "authority"]);

function separationDocumentLeaves(scope: EvidenceValueScope, prefix = ""): unknown[] {
  const at = (path: string) => prefix === "" ? path : `${prefix}.${path}`;
  const arms = (path: string, ...extra: string[]) => ["state", "reason", ...extra].map(leaf => at(`${path}.${leaf}`));
  const text = (path: string) => arms(path, "value");
  const date = (path: string) => arms(path, "value", "raw");
  const names = ["employee.name", "employee.eid", "timekeeper.name"];
  return [
    ...open(scope, at("pageStateId"), at("actionId"), at("documentNumber"), at("observedAt"),
      at("formType.observed"), at("formType.matches")),
    ...person(scope, ...names.map(path => at(`${path}.value`))),
    ...open(scope, ...names.flatMap(path => arms(path))),
    ...open(scope, ...text("employee.employeeType"), ...text("employee.studentTitleCode"),
      ...text("employee.division"), ...text("employee.location"), ...text("separation.terminationType"),
      ...date("separation.lastDayWorked"), ...date("separation.separationDate"), ...text("separation.additionalComments"),
      at("timekeeper.requestAcknowledged"), ...text("timekeeper.comments"), ...date("finalTransactions.terminationEffectiveDate"),
      ...text("finalTransactions.department"), ...text("finalTransactions.payrollTitleCode"), ...text("finalTransactions.payrollTitle"),
      at("finalTransactions.submittedTerminationTemplate"), ...arms("finalTransactions.transactionNumber", "value", "raw"),
      ...text("finalTransactions.finalPay"), at("options.terminationType"), at("options.division"), at("options.employeeType"),
      at("options.studentTitleCode"), at("options.department"), at("options.finalPay")),
  ];
}

const jobClassificationLeaves = section([open, "disposition", "rowCount", "activeRowCount", "inactiveRowCount",
  "unknownRowCount", "unreadableCells"], [population, "rows"]);
const writePlanLeaves = section([person, "document.timekeeperName"], [open, "document.timekeeperName.kind",
  "document.timekeeperName.name", "document.timekeeperName.inputPath", "document.timekeeperName.valueId",
  "document.timekeeperName.profileId", "document.timekeeperName.sessionEpoch"], [open, "state", "reason",
  "termination.terminationType", "termination.classification", "termination.template", "termination.reasonCode",
  "termination.emplRecord", "termination.effectiveDate", "termination.lastDateWorked", "termination.initiatorComments",
  "document.documentNumber", "document.department", "document.departmentCode", "document.ucpathDepartment",
  "document.payrollTitleCode", "document.payrollTitle", "document.terminationEffectiveDate", "dates.kualiLastDayWorked",
  "dates.lastDayWorked", "dates.lastDayWorkedChanged", "dates.kualiSeparationDate", "dates.separationDate",
  "dates.separationDateChanged", "dates.separationDeterminingLeave", "dates.unclassifiedPayCodes", "dates.source"]);
const reconciledDateLeaves = section([open, "lastDayWorked", "separationDate", "terminationEffectiveDate",
  "kualiLastDayWorked", "kualiSeparationDate", "lastDayWorkedChanged", "separationDateChanged", "latestSickDate",
  "firstHolidayDate", "latestHolidayDate", "separationDeterminingLeave", "unclassifiedPayCodes", "terminationComments",
  "dateChangeComments", "source"]);
const terminationReceiptLeaves = section([person, "emplId", "displayedName"], [open, "transactionNumber", "approvalStatus",
  "effectiveDate", "disposition"]);
const identityPacketLeaves = section([writePlanLeaves, "plan"], [person, "emplId", "documentEidText", "documentName",
  "ucpathName", "nameSearch.candidate.eid", "nameSearch.candidate.name"], [population, "comparisons", "approvableEids",
  "nameSearch.candidateEids"], [open, "protectedBindings", "documentNumber", "emplIdSource", "nameTier", "approvalShape",
  "observedAt", "nameSearch.status", "nameSearch.candidate.department", "nameSearch.candidate.jobTitle",
  "nameSearch.candidate.employeeStatus"], [jobClassificationLeaves, "jobs"]);
const approvedSubjectLeaves = section([person, "emplId", "ucpathName"], [open, "authority", "chosenFrom", "evidenceDigest",
  "nameTier", "approvalShape", "source"]);

const identityGate = section([person, "eid"], [open, "decision", "chosenFrom", "evidenceDigest", "reason"]);

export const separationsRows: readonly unknown[] = deepFreeze([
  ...person(workflowInput("separations-reference-check"), "emplId", "employeeName"),
  ...person(workflowResult("separations-reference-check"), "emplId"),
  ...rows(workflowInput("separations-kronos-timecard"), [person, "emplId", "expectedName"], [open, "rangeStart", "rangeEnd",
    "searchTimeoutMs"]),
  ...rows(taskOutput("new-kronos/search-employee"), [person, "query", "matched.displayName", "matched.employeeId"],
    [population, "candidates"], [open, "totalCount", "selectedCount", "panelContext"]),
  ...rows(taskOutput("new-kronos/read-separation-timecard"), [person, "subject.expectedEid", "subject.observedEmployeeId",
    "subject.observedDisplayName"], [open, "subject.observationId", "subject.matches", "range.requestedStart",
    "range.requestedEnd", "range.observedLabel", "range.observedStart", "range.observedEnd", "range.applied",
    "grid.columnHeaders", "grid.scrollSteps", "grid.daysCovered", "grid.populatedRows", "grid.lastPunchDate",
    "grid.punchDates", "grid.sickDates", "grid.holidayDates", "grid.payCodeDays", "grid.unclassifiedPayCodes"]),
  ...rows(workflowResult("separations-kronos-timecard"), [person, "subject.expectedEid", "subject.observedEmployeeId",
    "subject.expectedName", "subject.observedDisplayName"], [population, "search.candidates"], [open,
    "subject.nameSimilarity", "window.requestedStart", "window.requestedEnd", "window.observedStart", "window.observedEnd",
    "window.observedLabel", "window.daysCovered", "timecard.lastPunchDate", "timecard.punchDates", "timecard.sickDates",
    "timecard.holidayDates", "timecard.payCodeDays", "timecard.unclassifiedPayCodes", "derived.lastPunchDate",
    "derived.latestLeaveDate", "derived.separationDateCandidate", "derived.hasPunches", "search.totalCount",
    "search.panelContext"]),
  ...open(workflowInput("separations-kuali-read"), "actionId", "documentNumber"),
  ...open(taskOutput("kuali/search-separation-action"), "pageStateId", "documentNumber", "actionId", "actionHref",
    "matchedLinkCount", "observedAt"),
  ...separationDocumentLeaves(taskOutput("kuali/read-separation-document")),
  ...open(taskOutput("workflow:separations/match-termination-type"), "terminationType", "classification", "template",
    "reasonCode", "observedOptionCount"),
  ...rows(workflowResult("separations-kuali-read"), [separationDocumentLeaves, "document"], [open,
    "termination.terminationType", "termination.classification", "termination.template", "termination.reasonCode",
    "termination.observedOptionCount"]),
  ...rows(workflowInput("separations-identity-check"), [person, "employeeName", "emplId", "documentEid.value"], [open,
    "documentNumber", "emplIdSource", "documentEid.state", "documentEid.reason"]),
  ...rows(taskOutput("ucpath/read-job-summary"), [person, "emplId", "displayedName"], [population, "jobRows"], [open,
    "pageStateId", "rowCount", "observedAt", "renderContext.entry", "renderContext.searchResultRows",
    "renderContext.employmentInstances"]),
  ...rows(taskOutput("workflow:separations/match-identity"), [identityPacketLeaves, "packet"], [open, "evidenceDigest",
    "approvalRequired"]),
  ...rows(taskOutput("workflow:separations/verify-identity-approval"), [open, "documentNumber"], [approvedSubjectLeaves,
    "approved"], [jobClassificationLeaves, "jobs"]),
  ...identityGate(gateResult("separations-identity-check", "identity-approval")),
  ...rows(workflowResult("separations-identity-check"), [open, "documentNumber"], [approvedSubjectLeaves, "approved"],
    [jobClassificationLeaves, "jobs"]),
  ...rows(workflowInput("separations-ucpath-termination"), [person, "employeeName", "emplId", "documentEid.value"], [open,
    "documentNumber", "emplIdSource", "documentEid.state", "documentEid.reason", "terminationType.state",
    "terminationType.value", "terminationType.reason", "observedTerminationTypeOptions", "emplRecord", "effectiveDate",
    "lastDateWorked", "initiatorComments"]),
  ...identityGate(gateResult("separations-ucpath-termination", "identity-approval")),
  ...rows(taskOutput("ucpath/stage-termination"), [person, "emplId", "observedName"], [population, "observedReasonOptions"],
    [open, "stagedPageState", "observedEmplRecord", "template", "transactionDate", "effectiveDate", "resolvedReasonOption",
    "lastDateWorked", "lastDateWorkedOverridden", "transactionIdDisplay", "observedAt"]),
  ...rows(taskOutput("ucpath/match-existing-termination"), [person, "emplId"], [open, "state", "effectiveDate"]),
  ...rows(taskOutput("ucpath/match-pending-terminations"), [person, "emplId"], [open, "state", "diagnostic.state",
    "diagnostic.banner", "diagnostic.oldRowCount", "diagnostic.route", "diagnostic.iframeCount",
    "diagnostic.errorRegionCount", "diagnostic.searchVisible", "diagnostic.searchEnabled", "diagnostic.cause"]),
  ...terminationProofLeaves(taskOutput("ucpath/create-termination"), "receipt"),
  ...rows(taskOutput("ucpath/stage-pending-termination-sweep"), [person, "emplId", "observedName"], [population, "selected"],
    [open, "stagedPageState", "observedAt"]),
  ...sweepProofLeaves(taskOutput("ucpath/delete-pending-terminations"), "cleared"),
  ...rows(taskOutput("ucpath/verify-termination"), [person, "emplId"], [open, "state", "effectiveDate"]),
  ...rows(taskOutput("ucpath/verify-pending-terminations-cleared"), [person, "emplId"], [open, "state"]),
  ...rows(taskOutput("ucpath/read-pending-termination-set"), [person, "emplId"], [population, "eligible", "protected"],
    [open, "kind", "observedAt", "source"]),
  ...rows(taskOutput("ucpath/read-transaction-findings"), [person, "emplId"], [population, "rows"], [open, "state",
    "scannedRowCount", "completeness.state", "completeness.reason", "completeness.reportedRowCount", "observedAt",
    "source"]),
  ...filingPresenceLeaves(taskOutput("ucpath/verify-termination-filing-present")),
  ...rows(workflowResult("separations-ucpath-termination"), [open, "documentNumber", "pendingSweep.disposition",
    "termination.disposition"], [approvedSubjectLeaves, "approved"], [sweepProofLeaves, "pendingSweep.proof"],
    [terminationProofLeaves, "termination.proof"]),
  ...rows(workflowInput("separations-kuali-finalization"), [person, "employeeName", "emplId", "documentEid.value",
    "timekeeperName"], [open, "actionId", "documentNumber", "emplIdSource", "documentEid.state", "documentEid.reason",
    "ucpathDeptId.state", "ucpathDeptId.value", "ucpathDeptId.reason", "ucpathDepartment.state", "ucpathDepartment.value",
    "ucpathDepartment.reason", "observedDepartmentOptions", "payrollTitleCode", "payrollTitle", "lastDayWorked",
    "separationDate", "terminationEffectiveDate", "transactionNumber", "transactionApprovalStatus", "timekeeperComments",
    "observedExistingComments"]),
  ...identityGate(gateResult("separations-kuali-finalization", "identity-approval")),
  ...open(taskOutput("workflow:separations/match-department-option"), "option", "departmentCode", "optionDescription",
    "ucpathDepartment", "observedOptionCount"),
  ...rows(taskOutput("kuali/stage-separation-finalization"), [person, "observedEid"], [open, "stagedPageState", "actionId",
    "documentNumber", "observedDepartmentOptions", "observedAt"], [finalizationFieldLeaves, "previousFields"],
    [finalizationFieldLeaves, "stagedFields"]),
  ...open(taskOutput("kuali/match-separation-finalization"), "state", "documentNumber", "transactionNumber"),
  ...open(taskOutput("kuali/verify-separation-finalization"), "state", "documentNumber", "transactionNumber"),
  ...savedFinalizationLeaves(taskOutput("kuali/save-separation-finalization"), "savedState"),
  ...rows(workflowResult("separations-kuali-finalization"), [open, "documentNumber", "department.option",
    "department.departmentCode", "finalization.disposition"], [approvedSubjectLeaves, "approved"], [savedFinalizationLeaves,
    "finalization.proof"]),
  ...rows(workflowInput("separations"), [person, "timekeeperName", "timekeeperInitials", "operatorEmployeeId"], [open,
    "documentNumber", "searchTimeoutMs", "reRead.ordinal", "reRead.reason"]),
  ...identityGate(gateResult("separations", "identity-approval")),
  ...rows(taskOutput("workflow:separations/read-separation-plan"), [person, "employeeName"], [open, "documentNumber",
    "kualiLastDayWorked", "kualiSeparationDate", "asOfDate", "timecardWindow.start", "timecardWindow.end"]),
  ...rows(taskOutput("workflow:separations/match-separation-subject"), [person, "emplId", "searchedEmployeeId",
    "searchedName"], [open, "emplIdSource", "candidateCount"]),
  ...open(taskOutput("workflow:separations/match-active-employment"), "rowIndex", "emplRecord", "hrStatus", "businessUnit",
    "deptId.state", "deptId.value", "deptId.reason", "department.state", "department.value", "department.reason",
    "payrollTitleCode", "payrollTitle", "effectiveDate.state", "effectiveDate.value", "effectiveDate.reason", "rowCount"),
  ...reconciledDateLeaves(taskOutput("workflow:separations/read-separation-dates")),
  ...terminationReceiptLeaves(taskOutput("workflow:separations/verify-termination-receipt")),
  ...rows(workflowResult("separations"), [open, "documentNumber", "employment.emplRecord", "employment.payrollTitleCode",
    "employment.payrollTitle", "department.option", "department.departmentCode", "dates.kualiLastDayWorked",
    "dates.lastDayWorked", "dates.kualiSeparationDate", "dates.separationDate", "dates.terminationEffectiveDate",
    "dates.lastDayWorkedChanged", "dates.separationDateChanged", "pendingSweep.disposition", "finalization.disposition",
    "pendingSweep.state", "pendingSweep.step", "finalization.state", "finalization.step"], [approvedSubjectLeaves,
    "approved"], [sweepProofLeaves, "pendingSweep.proof"], [terminationReceiptLeaves, "termination"],
    [savedFinalizationLeaves, "finalization.proof"]),
  ...terminationProofLeaves(writeProof("ucpath/create-termination")),
  ...sweepProofLeaves(writeProof("ucpath/delete-pending-terminations")),
  ...savedFinalizationLeaves(writeProof("kuali/save-separation-finalization")),
]);
