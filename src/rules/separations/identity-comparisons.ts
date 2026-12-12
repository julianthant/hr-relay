import { directIdentifierDisplay } from "../redaction/redaction.js";
import type { buildIdentityEvidencePacket, IdentityEvidencePacket } from "./identity-evidence.js";

type Input = Parameters<typeof buildIdentityEvidencePacket>[0];
type Comparisons = IdentityEvidencePacket["comparisons"];

function documentComparisons(input: Input, nameTier: IdentityEvidencePacket["nameTier"]): Comparisons {
  return [
    {
      field: "name",
      documentValue: input.documentName,
      ucpathValue: input.jobSummary.displayedName,
      agrees: nameTier === "same",
      note: nameTier === "same"
        ? "the two spellings agree token for token"
        : nameTier === "similar"
          ? "the spellings differ within two edits per token — close enough to be a typo AND close "
            + "enough to be two different people (S15); supplied EID read-back decides whether approval is required"
          : "the names do not match; a common-name re-search resolving a different career employee is "
            + "exactly how T002173685 terminated the wrong person (S17)",
    },
    {
      field: "eid",
      documentValue: input.documentEidText,
      ucpathValue: input.jobSummary.emplId,
      agrees: !input.documentEidConflicts && input.emplIdSource === "document-eid",
      note: input.emplIdSource === "document-eid"
        ? "the checked EID is the one the separation document carries"
        : input.emplIdSource === "canonical-eid"
          ? "the harness supplied the checked EID independently; UCPath's actual detail read-back must match it"
          : input.emplIdSource === "operator-entered"
            ? "the operator entered this EID in Logs; UCPath read it exactly, and identity still requires operator approval"
          : "the separation document did not supply this EID; it was resolved by name (S18), so the "
            + "document itself confirms nothing about who this is",
    },
  ];
}

export function compareIdentity(
  input: Input,
  { jobs, nameTier, nameSearch }: Pick<IdentityEvidencePacket, "jobs" | "nameTier" | "nameSearch">,
  nameSearchAgrees: boolean,
): Comparisons {
  const searchedEmployeeId = input.searchedEmployeeId;
  const nameSearchValue = nameSearch.status === "resolved"
    ? `${nameSearch.candidate.name} (${directIdentifierDisplay(nameSearch.candidate.eid)}, ${nameSearch.candidate.jobTitle})`
    : nameSearch.status === "ambiguous"
      ? `${String(nameSearch.candidateEids.length)} candidates: ${nameSearch.candidateEids.map(directIdentifierDisplay).join(", ")}`
      : searchedEmployeeId === undefined ? "no UCPath person matched this name" : "no UCPath person matched this Employee ID";

  const comparisons: Comparisons = [
    ...documentComparisons(input, nameTier),
    {
      field: "employment",
      documentValue: "a separation is being prepared for this person",
      ucpathValue: `${jobs.disposition} — ${String(jobs.activeRowCount)} active of `
        + `${String(jobs.rowCount)} employment rows`,
      agrees: jobs.disposition === "single-active-job" || jobs.disposition === "sole-record",
      note: jobs.disposition === "single-active-job"
        ? "exactly one active employment, which is the ordinary separation shape"
        : jobs.disposition === "sole-record"
          ? "UCPath opened the person's only employment record directly; that page shows no status, so the sole record is the job"
          : jobs.disposition === "no-active-job"
            ? "UCPath shows no active employment — this person may already be fully separated (S21/S22)"
            : jobs.disposition === "concurrent-active-jobs"
              ? "more than one active employment; which job is being separated is not derivable (S23)"
              : "at least one employment row carries an HR status this system does not recognize",
    },
    {
      field: "name-search",
      documentValue: searchedEmployeeId ?? `a UCPath search on "${input.documentName}"`,
      ucpathValue: nameSearchValue,
      agrees: nameSearchAgrees,
      note: searchedEmployeeId === undefined
        ? nameSearchAgrees
          ? "searching the document's name resolves the same person the document's EID does"
          : "searching the document's name does NOT resolve the person being checked; both candidates "
            + "remain visible; an exact supplied EID read-back takes precedence, while name-only identity requires approval"
        : nameSearchAgrees
          ? "the Employee ID lookup and Job Summary confirm the same person"
          : "the Employee ID lookup does not confirm the person being checked",
    },
  ];
  return comparisons.sort((left, right) => Number(left.agrees) - Number(right.agrees));
}
