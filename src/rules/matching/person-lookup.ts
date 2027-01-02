import { PersonLookupNotFoundError, PersonLookupMultipleMatchesError, PersonLookupMatchMultipleMatchesError, PersonLookupEmploymentStatusError, PersonLookupIdentityError } from "../../models/workflows/person-lookup/errors.js";
import { CrmRecordIdentityDriftError, PersonLookupCrmCheckError } from "../../models/systems/crm/search-onboarding-records.js";
import type { z } from "zod";
import type { EidSchema } from "../identity/ids.js";
import type { SearchPersonOrgOutput, UcpathCandidate } from "../../models/systems/ucpath/search-person-org.js";
import type { SearchPersonMatchOutputSchema } from "../../models/systems/ucpath/search-person-match.js";
import type { ReadResolvedIdentity, ResolvedIdentity } from "../../models/workflows/person-lookup/read-resolved-identity.js";
import type { ReadActiveStatus, ActiveStatusOutcome } from "../../models/workflows/person-lookup/read-active-status.js";
import { personLookupSearchText } from "../../models/workflows/person-lookup/input.js";
import { resolvePersonLookupIdentity } from "./person-lookup-identity.js";

export { resolvePersonLookupIdentity };

type StatusRead = z.output<typeof ReadActiveStatus.input>;

export function recoveryFailure(identity: ResolvedIdentity, verified: StatusRead["verifiedCrm"]) {
  const record = identity.crmRecord;
  if (identity.recoveryEid === null || record === null) return;
  if (verified?.state === "check-failed") return verified;
  const current = verified?.records[0];
  if (verified?.records.length !== 1 || current === undefined) {
    const failure = new PersonLookupCrmCheckError(undefined);
    return { code: failure.code, reason: failure.message };
  }
  if (current.recordId !== record.recordId || current.recordUrl !== record.recordUrl
    || current.emplId !== identity.recoveryEid || current.emplId !== record.emplId || current.name !== record.name) {
    const failure = new CrmRecordIdentityDriftError();
    return { code: failure.code, reason: failure.message };
  }
}

function verifiedIdentity({ identity: originalIdentity, verifiedCrm }: StatusRead): ResolvedIdentity {
  return verifiedCrm === undefined ? originalIdentity : {
    ...originalIdentity,
    crmRecord: verifiedCrm.state === "checked" ? verifiedCrm.records[0] ?? null : null,
    crmIdentity: verifiedCrm.state === "checked" ? verifiedCrm.records[0] ?? null : null,
    crmState: verifiedCrm.state === "check-failed" ? "Check failed" as const : "Found" as const,
    crmErrorCode: verifiedCrm.state === "check-failed" ? verifiedCrm.code : null,
  };
}

function employmentState(selected: UcpathCandidate) {
  let state: ActiveStatusOutcome["state"];
  let reason = "";
  let code: string | null = null;
  if (selected.terminationDate !== "" || selected.employeeStatus === "inactive" || selected.employeeStatus === "terminated") {
    state = "inactive"; reason = selected.terminationReason || `UCPath reports ${selected.hrStatus}`;
  } else if (selected.employeeStatus === "unknown") {
    state = "undetermined"; code = new PersonLookupEmploymentStatusError().code; reason = selected.hrStatus === "" ? "UCPath HR status is blank" : `UCPath HR status is unreadable: ${selected.hrStatus}`;
  } else { state = "active"; }
  return { state, reason, code };
}

function lookupState(input: StatusRead["input"], identity: ResolvedIdentity, selected: UcpathCandidate | null, hasMatch: boolean) {
  const crm = identity.crmIdentity;
  let state: ActiveStatusOutcome["state"];
  let reason = ""; let code: string | null = null;
  if (identity.state === "multiple-matches") { state = "multiple-matches"; const failure = input.mode === "match" ? new PersonLookupMatchMultipleMatchesError() : new PersonLookupMultipleMatchesError(); code = failure.code; reason = failure.message; }
  else if (input.mode === "match") { state = !hasMatch ? "not-found-in-ucpath" : "found"; }
  else if (selected === null && identity.crmErrorCode !== null) {
    return { state: "undetermined" as const, code: identity.crmErrorCode, reason: new PersonLookupCrmCheckError(undefined).message };
  } else if (selected === null) {
    state = crm === null ? "not-found" : "crm-only";
    if (state === "not-found") { const failure = new PersonLookupNotFoundError(); code = failure.code; reason = failure.message; }
  } else return employmentState(selected);
  return { state, reason, code };
}

type Match = z.output<typeof SearchPersonMatchOutputSchema>["confirmed"][number];

function crmStartDate(crm: ResolvedIdentity["crmIdentity"]) {
  return crm?.firstDayOfService === "" ? null : crm?.firstDayOfService ?? null;
}

function personDetails(selected: UcpathCandidate | null, matched: Match | undefined, crm: ResolvedIdentity["crmIdentity"], ambiguous: boolean) {
  if (ambiguous) return { name: null, department: null, hrStatus: null, startDate: null };
  return {
    name: selected?.name ?? matched?.name ?? crm?.name ?? null,
    department: selected?.department ?? crm?.department ?? null,
    hrStatus: selected?.hrStatus ?? null,
    startDate: crmStartDate(crm),
  };
}

function outcomeEids(input: StatusRead["input"], selected: UcpathCandidate | null, matched: Match | undefined, identity: ResolvedIdentity) {
  if (identity.state === "multiple-matches") return { eid: null, datesEid: null };
  const eid = selected?.emplId ?? matched?.emplId ?? identity.crmIdentity?.emplId ?? null;
  return { eid, datesEid: input.mode === "search" && input.crmCheck && input.includeCrmDates ? eid : null };
}

function matchDetails({ input, match }: StatusRead, matched: Match | undefined) {
  return {
    foundInUcpath: input.mode === "match" ? (match?.confirmed.length ?? 0) > 0 : null,
    matchedEid: input.mode === "match" ? matched?.emplId ?? null : null, matchedName: input.mode === "match" ? matched?.name ?? null : null,
  };
}

function terminationDetails(selected: UcpathCandidate | null, ambiguous: boolean) {
  const terminated = !ambiguous && selected !== null && (selected.terminationDate !== "" || selected.employeeStatus === "terminated");
  return {
    endDate: terminated ? selected.terminationDate || null : null, terminationReason: terminated ? selected.terminationReason || null : null,
  };
}

function outcomeSources(read: StatusRead) {
  const { recovered, match } = read;
  const identity = verifiedIdentity(read);
  const selected = recovered?.selection.selected ?? identity.selected;
  if (selected !== null && identity.crmRecord !== null && selected.emplId !== identity.crmRecord.emplId) throw new PersonLookupIdentityError();
  const crm = identity.crmIdentity;
  const matched = match?.confirmed.length === 1 ? match.confirmed[0] : undefined;
  return { identity, selected, crm, matched };
}

export function derivePersonLookupOutcome(read: StatusRead): ActiveStatusOutcome {
  const { input } = read;
  const failure = recoveryFailure(read.identity, read.verifiedCrm);
  if (failure !== undefined) {
    return {
      state: "not-found", ucpathSelection: "not-found", code: failure.code, reason: failure.reason, hdh: null, candidateEids: [], datesEid: null,
      details: { search: personLookupSearchText(input), name: null, eid: null, department: null, hrStatus: null, ucpath: "Not found", crm: "Check failed",
        startDate: null, endDate: null, terminationReason: null, foundInUcpath: null, matchedEid: null, matchedName: null },
    };
  }
  const { identity, selected, crm, matched } = outcomeSources(read);
  const { state, reason, code } = lookupState(input, identity, selected, matched !== undefined);
  const ambiguous = state === "multiple-matches";
  const { eid, datesEid } = outcomeEids(input, selected, matched, identity);
  const { name, department, hrStatus, startDate } = personDetails(selected, matched, crm, ambiguous);
  return {
    ucpathSelection: ambiguous ? "ambiguous" : selected !== null || matched !== undefined ? "resolved" : "not-found",
    datesEid, state, reason, code: code ?? identity.crmErrorCode, hdh: selected?.hdh ?? null, candidateEids: identity.candidateEids,
    details: {
      search: personLookupSearchText(input), name, eid, department, hrStatus,
      ucpath: selected !== null || identity.ucpathFound ? "Found" : "Not found", crm: identity.crmState, startDate,
      ...terminationDetails(selected, ambiguous), ...matchDetails(read, matched),
    },
  };
}

export function typedPersonLookupOutcome(read: z.output<typeof ReadActiveStatus.input>, typed: Readonly<{
  state: "active" | "inactive"; hrStatus: string | null; startDate: string | null; endDate: string | null; terminationReason: string | null; ucpath: "Found" | "Not found";
}>): ActiveStatusOutcome {
  const base = derivePersonLookupOutcome(read);
  if (base.details.eid === null && (base.code === "PERSON_LOOKUP_CRM_CHECK_FAILED" || base.code === "PERSON_LOOKUP_CRM_RECORD_IDENTITY_DRIFT")) return base;
  return { ...base, state: typed.state, reason: "", code: read.identity.crmErrorCode,
    details: { ...base.details, hrStatus: typed.hrStatus, startDate: typed.startDate, endDate: typed.endDate, terminationReason: typed.terminationReason,
      ucpath: typed.ucpath, foundInUcpath: typed.ucpath === "Found" } };
}

export function personLookupKnownEid(input: z.output<typeof ReadResolvedIdentity.input>["input"], identity: ResolvedIdentity): z.output<typeof EidSchema> | undefined {
  return input.mode === "search" && "emplId" in input ? input.emplId : identity.candidateEids.length === 1 ? identity.candidateEids[0] : undefined;
}

export function typedCrmIdentity(input: z.output<typeof ReadResolvedIdentity.input>["input"], identity: ResolvedIdentity, knownEid: z.output<typeof EidSchema>,
  typed: Readonly<{ name: string; firstDayOfService: string }>): ResolvedIdentity {
  const state = identity.state === "not-found" ? "crm-only" : identity.state;
  return { ...identity, crmIdentity: { emplId: knownEid, name: typed.name, department: null, firstDayOfService: typed.firstDayOfService },
    crmRecord: null, unselectedCrmRecords: null, crmErrorCode: null, crmState: "Found", state,
    candidateEids: identity.candidateEids.length === 0 ? [knownEid] : identity.candidateEids,
    recoveryEid: input.mode === "search" && state === "crm-only" ? knownEid : null,
    method: state === "crm-only" ? "crm-only" : identity.method };
}

type TypedSearchPerson = Pick<UcpathCandidate, "emplId" | "name" | "department" | "jobTitle" | "hrStatus" | "employeeStatus" | "hdh">;

function typedCandidate(input: z.output<typeof ReadResolvedIdentity.input>["input"], typed: TypedSearchPerson): UcpathCandidate {
  if (input.mode === "search" && "emplId" in input && input.emplId !== typed.emplId) {
    throw new Error("The typed Employee ID is not the searched Employee ID");
  }
  return { ...typed, startDate: "", effectiveDate: "", terminationDate: "", terminationReason: "" };
}

export function typedSearchPerson(input: z.output<typeof ReadResolvedIdentity.input>["input"], typed: TypedSearchPerson): SearchPersonOrgOutput {
  const candidate = typedCandidate(input, typed);
  return { results: [candidate], selection: { status: "resolved", selected: candidate, candidateEids: [candidate.emplId] } };
}

export function typedSearchMatch(typed: TypedSearchPerson): z.output<typeof SearchPersonMatchOutputSchema> {
  const hit = { emplId: typed.emplId, name: typed.name };
  return { hits: [hit], confirmed: [hit], dropped: [] };
}

export function typedSearchIdentity(input: z.output<typeof ReadResolvedIdentity.input>["input"], typed: TypedSearchPerson): ResolvedIdentity {
  const resolved = input.mode === "match"
    ? resolvePersonLookupIdentity({ input, match: typedSearchMatch(typed) })
    : resolvePersonLookupIdentity({ input, person: typedSearchPerson(input, typed) });
  return { ...resolved, selected: typedCandidate(input, typed) };
}
