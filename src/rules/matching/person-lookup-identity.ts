import { selectPreferredUcpathCandidate } from "./ucpath-person.js";
import type { z } from "zod";
import { DateOnlySchema, type EidSchema } from "../identity/ids.js";
import type { ReadResolvedIdentity, ResolvedIdentity } from "../../models/workflows/person-lookup/read-resolved-identity.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const US_EMPLOYMENT_DATE = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(?:0?[1-9]|1[0-2]):[0-5]\d\s+(?:AM|PM))?$/iu;

function employmentDay(value: string): number | undefined {
  const text = value.trim();
  const match = US_EMPLOYMENT_DATE.exec(text);
  const iso = match === null ? text : `${match[3]}-${match[1].padStart(2, "0")}-${match[2].padStart(2, "0")}`;
  const date = DateOnlySchema.safeParse(iso);
  return date.success ? Date.parse(`${date.data}T00:00:00Z`) : undefined;
}

function dateWithinWeek(left: string, right: string): boolean {
  const leftDay = employmentDay(left);
  const rightDay = employmentDay(right);
  return leftDay !== undefined && rightDay !== undefined && Math.abs(leftDay - rightDay) <= 7 * DAY_MS;
}

type IdentityRead = z.output<typeof ReadResolvedIdentity.input>;

function lookupCandidates({ input, person, match, crm }: IdentityRead) {
  const records = crm?.state === "checked" ? crm.records : [];
  let candidates = person?.results ?? [];
  let candidateEids = [...new Set(candidates.map((candidate) => candidate.emplId))];
  let method: ResolvedIdentity["method"] = "ucpath";
  if (input.mode === "match") {
    if (match === undefined) throw new Error("Match identity requires the UCPath Match read");
    candidateEids = [...new Set(match.confirmed.map((hit) => hit.emplId))]; method = "match";
  } else if (!("emplId" in input) && records.length > 0) {
    const direct = [...new Set(records.filter((record) => candidateEids.includes(record.emplId)).map((record) => record.emplId))];
    const dated = direct.length > 0 ? direct : [...new Set(candidates.filter((candidate) => records.some((record) =>
      dateWithinWeek(record.firstDayOfService, candidate.startDate))).map((candidate) => candidate.emplId))];
    if (dated.length > 0) { candidateEids = dated; candidates = candidates.filter((candidate) => dated.includes(candidate.emplId)); method = direct.length > 0 ? "eid-match" : "date-match"; }
    else if (candidateEids.length === 0) { candidateEids = [...new Set(records.map((record) => record.emplId))]; method = "crm-only"; }
  }
  return { records, candidates, candidateEids, method };
}

function selectIdentity(read: IdentityRead) {
  const { input, person } = read;
  const { records, candidates, candidateEids, method } = lookupCandidates(read);
  const eid = candidateEids.length === 1 ? candidateEids[0] : undefined;
  const preferred = person?.selection.selected;
  const selected = eid === undefined ? null : preferred?.emplId === eid ? preferred : selectPreferredUcpathCandidate(candidates.filter((candidate) => candidate.emplId === eid));
  const knownEid = input.mode === "search" && "emplId" in input ? input.emplId : eid;
  const { crmIdentity, crmRecord } = crmDetails(records, knownEid);
  const state = candidateEids.length > 1 ? "multiple-matches" : selected !== null || input.mode === "match" && eid !== undefined ? "resolved" : crmIdentity !== null ? "crm-only" : "not-found";
  return { records, candidateEids, method, selected, crmIdentity, crmRecord, state } as const;
}

function crmDetails(records: NonNullable<ResolvedIdentity["unselectedCrmRecords"]>, knownEid: z.output<typeof EidSchema> | undefined) {
  const exactRecords = knownEid === undefined ? [] : records.filter((record) => record.emplId === knownEid);
  const crmRecord = exactRecords.length === 1 ? exactRecords[0] ?? null : null;
  const unanimous = (field: "name" | "department" | "firstDayOfService"): string | null => {
    const values = new Set(exactRecords.map(record => record[field]));
    return values.size === 1 ? [...values][0] ?? null : null;
  };
  const crmIdentity = knownEid === undefined || exactRecords.length === 0 ? null : { emplId: knownEid, name: unanimous("name"), department: unanimous("department"), firstDayOfService: unanimous("firstDayOfService") };
  return { crmIdentity, crmRecord };
}

function lookupSources({ input, person, match, crm }: IdentityRead, crmRecord: ResolvedIdentity["crmRecord"], records: NonNullable<ResolvedIdentity["unselectedCrmRecords"]>) {
  return {
    unselectedCrmRecords: crm?.state === "checked" && crmRecord === null ? records : null,
    ucpathFound: input.mode === "match" ? (match?.confirmed.length ?? 0) > 0 : (person?.results.length ?? 0) > 0,
    crmErrorCode: crm?.state === "check-failed" ? crm.code : null,
  };
}

export function resolvePersonLookupIdentity(read: IdentityRead): ResolvedIdentity {
  const { input, crm } = read;
  const { records, candidateEids, method, selected, crmIdentity, crmRecord, state } = selectIdentity(read);
  return {
    ...lookupSources(read, crmRecord, records),
    shouldCheckCrm: input.crmCheck && (input.mode === "search" || candidateEids.length === 1),
    state, selected, crmRecord, crmIdentity,
    candidateEids: candidateEids.length === 0 && crmIdentity !== null ? [crmIdentity.emplId] : candidateEids,
    recoveryEid: input.mode === "search" && state === "crm-only" ? crmIdentity!.emplId : null,
    crmState: crm === undefined ? "Not checked" : crm.state === "check-failed" ? "Check failed" : crmIdentity === null ? "Not found" : "Found",
    method: state === "multiple-matches" ? "multiple-matches" : state === "not-found" ? "no-match" : method };
}
