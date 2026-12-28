import { KualiReadSeparationDocument } from "../../src/models/systems/kuali/read-separation-document.js";
import { KualiSearchSeparationAction } from "../../src/models/systems/kuali/search-separation-action.js";
import { NewKronosReadSeparationTimecard } from "../../src/models/systems/new-kronos/read-separation-timecard.js";
import { NewKronosSearchEmployee } from "../../src/models/systems/new-kronos/search-employee.js";
import { UcpathReadJobSummary } from "../../src/models/systems/ucpath/read-job-summary.js";
import { UcpathReadPendingTerminationSet } from "../../src/models/systems/ucpath/read-pending-termination-set.js";
import { SeparationsMatchActiveEmployment } from "../../src/models/workflows/separations/match-active-employment.js";
import { SeparationsMatchDepartmentOption } from "../../src/models/workflows/separations/match-department-option.js";
import { SeparationsMatchIdentity } from "../../src/models/workflows/separations/match-identity.js";
import { SeparationsMatchSeparationSubject } from "../../src/models/workflows/separations/match-separation-subject.js";
import { SeparationsMatchTerminationType } from "../../src/models/workflows/separations/match-termination-type.js";
import { SeparationsReadSeparationDates } from "../../src/models/workflows/separations/read-separation-dates.js";
import { SeparationsReadSeparationPlan } from "../../src/models/workflows/separations/read-separation-plan.js";
import { SeparationsVerifyIdentityApproval } from "../../src/models/workflows/separations/verify-identity-approval.js";
import { resolveKualiDepartmentOption } from "../../src/rules/separations/department-option.js";
import { selectSeparationEmployment } from "../../src/rules/separations/employment-selection.js";
import { verifyIdentityApproval } from "../../src/rules/separations/identity-approval.js";
import { buildIdentityEvidencePacket, deriveIdentityEvidenceDigest } from "../../src/rules/separations/identity-evidence.js";
import { reconcileSeparationDates } from "../../src/rules/separations/separation-dates.js";
import { planSeparationDates } from "../../src/rules/separations/separation-plan.js";
import { resolveSeparationSubject } from "../../src/rules/separations/separation-subject.js";
import { resolveTerminationType } from "../../src/rules/separations/termination-type.js";
import { employmentSearch, sampleDepartment } from "./person-outputs.js";
import { absentCell, presentCell, usDay, type SampleFacts, type SampleOutputs } from "./sample-facts.js";

const lastDay = 14;

function accepted<Resolution extends Readonly<{ state: string }>>(resolution: Resolution): Exclude<Resolution, { state: "refused" }> {
  const usable = (value: Resolution): value is Exclude<Resolution, { state: "refused" }> => value.state !== "refused";
  if (!usable(resolution)) throw new Error(`sample-separation-refused: ${JSON.stringify(resolution)}`);
  return resolution;
}

function foundAction(bound: unknown, { observedAt }: SampleFacts) {
  const { documentNumber } = KualiSearchSeparationAction.input.parse(bound);
  return { ...KualiSearchSeparationAction.example, documentNumber, observedAt };
}

function separationDocument(bound: unknown, { name, emplId, dayBefore, observedAt }: SampleFacts) {
  const { actionId, documentNumber } = KualiReadSeparationDocument.input.parse(bound);
  const { example } = KualiReadSeparationDocument, day = dayBefore(lastDay);
  const leaving = { state: "present", raw: usDay(day), value: day };
  return { ...example, actionId, documentNumber, observedAt,
    employee: { ...example.employee, name: presentCell(name), eid: presentCell(emplId) },
    separation: { ...example.separation, lastDayWorked: leaving, separationDate: leaving },
    timekeeper: { requestAcknowledged: false, name: absentCell, comments: absentCell },
    finalTransactions: { terminationEffectiveDate: absentCell, department: absentCell, payrollTitleCode: absentCell, payrollTitle: absentCell,
      submittedTerminationTemplate: false, transactionNumber: absentCell, finalPay: absentCell } };
}

function jobSummary(bound: unknown, { name, dayBefore, observedAt }: SampleFacts) {
  const { emplId } = UcpathReadJobSummary.input.parse(bound);
  const { example } = UcpathReadJobSummary;
  const jobRows = example.jobRows.map(row => ({ ...row, effectiveDate: presentCell(usDay(dayBefore(400))), deptId: presentCell(sampleDepartment.id),
    department: presentCell(sampleDepartment.name), jobCode: presentCell("004921"), jobTitle: presentCell("STDT 2") }));
  return { ...example, emplId, displayedName: name, jobRows, observedAt };
}

function terminationType(bound: unknown) {
  const { terminationType: chosen, observedOptions } = SeparationsMatchTerminationType.input.parse(bound);
  if (chosen.state !== "present") throw new Error("sample-termination-type-absent");
  const { terminationType: type, classification, template, reasonCode } = accepted(resolveTerminationType(chosen.value));
  return { terminationType: type, classification, template, reasonCode, observedOptionCount: observedOptions.length };
}

function departmentOption(bound: unknown) {
  const { deptId, department, observedOptions } = SeparationsMatchDepartmentOption.input.parse(bound);
  const { option, departmentCode, optionDescription, ucpathDepartment, observedOptionCount } = accepted(resolveKualiDepartmentOption({ deptId, department, observedOptions }));
  return { option, departmentCode, optionDescription, ucpathDepartment, observedOptionCount };
}

function employment(bound: unknown) {
  const { jobSummary: summary, request } = SeparationsMatchActiveEmployment.input.parse(bound);
  return accepted(selectSeparationEmployment(summary.jobRows, request)).employment;
}

function foundEmployee(bound: unknown, { name }: SampleFacts) {
  const { emplId } = NewKronosSearchEmployee.input.parse(bound);
  const matched = { displayName: name, employeeId: emplId };
  return { ...NewKronosSearchEmployee.example, query: emplId, candidates: [matched], matched };
}

function timecard(bound: unknown, { name, dayBefore }: SampleFacts) {
  const { emplId, rangeStart, rangeEnd } = NewKronosReadSeparationTimecard.input.parse(bound);
  const { example } = NewKronosReadSeparationTimecard;
  const punchDates = [lastDay + 7, lastDay + 2, lastDay].map(days => usDay(dayBefore(days)));
  return { subject: { ...example.subject, expectedEid: emplId, observedEmployeeId: emplId, observedDisplayName: name },
    range: { ...example.range, requestedStart: rangeStart, requestedEnd: rangeEnd, observedLabel: `${rangeStart} - ${rangeEnd}`,
      observedStart: rangeStart, observedEnd: rangeEnd },
    grid: { ...example.grid, lastPunchDate: usDay(dayBefore(lastDay)), punchDates, sickDates: [], holidayDates: [], payCodeDays: [],
      unclassifiedPayCodes: [] } };
}

function identityComparison(bound: unknown) {
  const { documentEid, ...input } = SeparationsMatchIdentity.input.parse(bound);
  if (documentEid.state !== "present") throw new Error("sample-document-employee-id-absent");
  const packet = buildIdentityEvidencePacket({ ...input, documentEidText: documentEid.value, documentEidConflicts: documentEid.value !== input.emplId });
  return { packet, approvalRequired: packet.emplIdSource === "name-resolved" || packet.emplIdSource === "operator-entered",
    evidenceDigest: deriveIdentityEvidenceDigest(packet) };
}

function identityApproval(bound: unknown) {
  const { packet, approval, evidenceDigest } = SeparationsVerifyIdentityApproval.input.parse(bound);
  return { documentNumber: packet.documentNumber, approved: accepted(verifyIdentityApproval(packet, approval, evidenceDigest)).subject, jobs: packet.jobs };
}

function noPendingTerminations(bound: unknown, { observedAt }: SampleFacts) {
  const { emplId } = UcpathReadPendingTerminationSet.input.parse(bound);
  return { ...UcpathReadPendingTerminationSet.example, emplId, observedAt };
}

export const separationsOutputs: SampleOutputs = {
  "resolve-action": foundAction, document: separationDocument,
  plan: bound => accepted(planSeparationDates(SeparationsReadSeparationPlan.input.parse(bound))).plan,
  "termination-type": terminationType, "name-search": employmentSearch,
  subject: bound => accepted(resolveSeparationSubject(SeparationsMatchSeparationSubject.input.parse(bound))).subject,
  "job-summary": jobSummary, employment, "department-option": departmentOption, "timecard-search": foundEmployee, timecard,
  dates: bound => accepted(reconcileSeparationDates(SeparationsReadSeparationDates.input.parse(bound))).dates,
  comparison: identityComparison, approval: identityApproval, "pending-set": noPendingTerminations,
};
