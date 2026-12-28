import { CrmReadHireData } from "../../src/models/systems/crm/read-hire-data.js";
import { CrmReadOathWitness } from "../../src/models/systems/crm/read-oath-witness.js";
import { OnbaseLookupDocuments } from "../../src/models/systems/onbase/read-documents.js";
import { UcpathReadExactTransaction } from "../../src/models/systems/ucpath/read-exact-transaction.js";
import { UcpathReadOathProfile } from "../../src/models/systems/ucpath/read-oath-profile.js";
import { UcpathReadPayPathPosition } from "../../src/models/systems/ucpath/read-paypath-position.js";
import { UcpathSearchTransactions } from "../../src/models/systems/ucpath/search-transactions.js";
import { ReadOathEmployment } from "../../src/models/workflows/oath-signature/read-employment.js";
import { ReadOathSignaturePlan } from "../../src/models/workflows/oath-signature/read-signature-plan.js";
import { ReadActiveStatus } from "../../src/models/workflows/person-lookup/read-active-status.js";
import { ReadResolvedIdentity } from "../../src/models/workflows/person-lookup/read-resolved-identity.js";
import { ReadUcpathCheckJobRow } from "../../src/models/workflows/ucpath-check/read-job-row.js";
import { WorkStudyReadTransactionPlan } from "../../src/models/workflows/work-study/read-transaction-plan.js";
import { derivePersonLookupOutcome } from "../../src/rules/matching/person-lookup.js";
import { resolvePersonLookupIdentity } from "../../src/rules/matching/person-lookup-identity.js";
import { oathTargetFromWitness } from "../../src/rules/ucpath/oath-signature.js";
import { planWorkStudyTransaction } from "../../src/rules/work-study/plan.js";
import { usDay, type SampleFacts, type SampleOutputs } from "./sample-facts.js";

export const sampleDepartment = { id: "000412", name: "Housing/Dining/Hospitality" } as const;
export const sampleCrmDepartment = `${sampleDepartment.name} (${sampleDepartment.id})`;
export const sampleJobTitle = "STDT 2";

export function employmentSearch(_bound: unknown, { name, emplId, dayBefore }: SampleFacts) {
  const candidate = { emplId, name, department: sampleDepartment.name, jobTitle: sampleJobTitle, employeeStatus: "active", hdh: true,
    hrStatus: "Active", startDate: usDay(dayBefore(400)), effectiveDate: usDay(dayBefore(400)), terminationDate: "", terminationReason: "" };
  return { results: [candidate], selection: { status: "resolved", selected: candidate, candidateEids: [emplId] } };
}

function onboardingRecords(_bound: unknown, { name, emplId, dayBefore }: SampleFacts) {
  const { recordId, recordUrl } = CrmReadHireData.example;
  return { state: "checked", records: [{ recordId, recordUrl, emplId, name,
    department: sampleCrmDepartment, firstDayOfService: usDay(dayBefore(400)), dateSigned: usDay(dayBefore(402)) }] };
}

const resolvedIdentity = (bound: unknown) => resolvePersonLookupIdentity(ReadResolvedIdentity.input.parse(bound));

function requestedTime({ dayBefore }: SampleFacts): string {
  const [year, month, day] = dayBefore(3).split("-");
  return `${String(month)}/${String(day)}/${String(year).slice(2)} 9:12:34.123456AM`;
}

function matchedTransaction(bound: unknown, facts: SampleFacts) {
  const search = UcpathSearchTransactions.input.parse(bound), { observedAt, dayBefore } = facts;
  const recent = dayBefore(1), start = search.through ?? (search.from !== undefined && search.from > recent ? search.from : recent);
  const filters = ["transactionNumber", "status", "action", "from", "through"] as const;
  return { state: "matched", source: search.source, emplId: search.emplId, observedAt, scannedRowCount: 1,
    appliedFilters: filters.filter(filter => search[filter] !== undefined), excludedByFilter: [],
    rows: [{ transactionId: search.transactionNumber ?? "T1234567", approvalStatus: search.status ?? "Pending", action: search.action ?? "TER",
      startDate: usDay(start), submittedAt: requestedTime(facts) }] };
}

function savedTransaction(bound: unknown, facts: SampleFacts) {
  UcpathReadExactTransaction.input.parse(bound);
  return { state: "saved", status: "Pending", savedDate: requestedTime(facts) };
}

function paypathPosition(bound: unknown, { name, observedAt, dayBefore }: SampleFacts) {
  const { emplId } = UcpathReadPayPathPosition.input.parse(bound);
  return { ...UcpathReadPayPathPosition.example, emplId, displayedName: name, observedAt,
    position: { ...UcpathReadPayPathPosition.example.position, effectiveDate: usDay(dayBefore(400)) } };
}

function transactionPlan(bound: unknown) {
  const { input, read } = WorkStudyReadTransactionPlan.input.parse(bound);
  return planWorkStudyTransaction(input, read);
}

function signedWitness(bound: unknown, { name, dayBefore }: SampleFacts) {
  const { emplId } = CrmReadOathWitness.input.parse(bound);
  return { state: "signed", emplId, displayedName: name, employmentDate: dayBefore(5), signatureDate: dayBefore(6),
    signatureTime: "10:15 AM", recordId: CrmReadHireData.example.recordId };
}

function signaturePlan(bound: unknown) {
  const { signer, witness } = ReadOathSignaturePlan.input.parse(bound);
  return { state: "ready", target: oathTargetFromWitness(signer, witness) };
}

function oathProfile(_bound: unknown, { name, emplId, observedAt }: SampleFacts) {
  return { profile: { ...UcpathReadOathProfile.example.profile, emplId, displayedName: name, observedAt } };
}

function documentsPresent(bound: unknown) {
  const { pageSha256 } = OnbaseLookupDocuments.input.parse(bound);
  return pageSha256 === undefined ? { state: "present", comparisonMode: "document-presence", matches: 1 }
    : { state: "exact-page-present", comparisonMode: "exact-page", matches: 1 };
}

function foundJobRow(bound: unknown) {
  const [row] = ReadUcpathCheckJobRow.input.parse(bound).search.results;
  if (row === undefined) throw new Error("sample-job-row-missing");
  return { state: "found", jobStatus: row.employeeStatus, terminationDate: row.terminationDate === "" ? "None" : row.terminationDate };
}

export const personLookupOutputs: SampleOutputs = {
  searching: employmentSearch, "search-identity": resolvedIdentity, "cross-verify": onboardingRecords, "crm-identity": resolvedIdentity,
  "crm-selected-record": onboardingRecords, "active-status": bound => derivePersonLookupOutcome(ReadActiveStatus.input.parse(bound)),
};
export const transactionLookupOutputs: SampleOutputs = { "search-transactions": matchedTransaction };
export const workStudyOutputs: SampleOutputs = { "paypath-position": paypathPosition, "transaction-plan": transactionPlan };
export const oathSignatureOutputs: SampleOutputs = {
  "crm-witness": signedWitness, "signature-plan": signaturePlan, "signer-employment": employmentSearch,
  "employment-plan": bound => ReadOathEmployment.input.parse(bound).target, "signature-profile": oathProfile,
};
export const onbaseLookupOutputs: SampleOutputs = { lookup: documentsPresent };
export const ucpathCheckOutputs: SampleOutputs = { "search-person": employmentSearch, "job-row": foundJobRow,
  "read-transaction": savedTransaction };
