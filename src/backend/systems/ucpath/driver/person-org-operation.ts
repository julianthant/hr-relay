import { nameSearchPlan, lastNameFromDisplayedName, toLastFirstName } from "./person-org-names.js";
import { deriveAssignmentDetailsFromCells, comparePreferredAssignment, isAcceptedHdhDepartment, type PersonOrgAssignmentDetails } from "./person-org-assignments.js";
import { selectPreferredUcpathCandidate } from "../../../../rules/matching/ucpath-person.js";
import { matchesExactPersonName } from "../../../../rules/matching/name-match.js";

import type { PersonOrgDetail } from "./person-org-detail.js";
import { createPlaywrightPersonOrgPage, type PersonOrgResultGridRow } from "./person-org-page.js";
import type { Page } from "playwright";
import { recordBrowserAction } from "../../browser-shared/action-notes.js";
import type { z } from "zod";
import {
  SearchPersonOrgInputSchema,
  SearchPersonOrgOutputSchema,
  UcpathCandidateSchema,
} from "../../../../models/systems/ucpath/search-person-org.js";
import type {
  SearchPersonOrgOutput,
  UcpathCandidate,
} from "../../../../models/systems/ucpath/search-person-org.js";
import type { Eid, ElementId } from "../../../../rules/identity/ids.js";
import { directIdentifierDisplay } from "../../../../rules/redaction/redaction.js";
import {
  UCPATH_PERSON_ORG_ASSIGNMENTS_GRID,
  UCPATH_PERSON_ORG_EID_DISPLAY,
  UCPATH_PERSON_ORG_EID_INPUT,
  UCPATH_PERSON_ORG_EMPLOYMENT_VIEW_TOGGLE,
  UCPATH_PERSON_ORG_GIVEN_NAME_INPUT,
  UCPATH_PERSON_ORG_LAST_NAME_INPUT,
  UCPATH_PERSON_ORG_NAME_DISPLAY,
  UCPATH_PERSON_ORG_NAVIGATION_LINK,
  UCPATH_PERSON_ORG_NO_RESULTS_STATUS,
  UCPATH_PERSON_ORG_RESULTS_GRID,
  UCPATH_PERSON_ORG_RESULTS_VIEW_TOGGLE,
  UCPATH_PERSON_ORG_RESULT_DRILL_IN,
  UCPATH_PERSON_ORG_RETURN_TO_SEARCH,
  UCPATH_PERSON_ORG_SEARCH_BUTTON,
} from "../../../../models/ui/ucpath-person-org.js";

export { ensurePersonOrgViewAllExpanded, parsePersonOrgGridRows } from "./person-org-page.js";
export type { PersonOrgResultGridRow, PersonOrgViewTogglePort } from "./person-org-page.js";

const NO_RESULTS_TEXT = "No matching values were found";
const SAN_DIEGO_BUSINESS_UNIT = "SDCMP";

export { buildLastFirstSearchNames, buildPersonOrgNameSearchAttempts } from "./person-org-names.js";
export { deriveAssignmentDetailsFromCells };
export type { PersonOrgAssignmentDetails } from "./person-org-assignments.js";

export function selectPreferredAssignmentDetails<Assignment extends PersonOrgAssignmentDetails>(
  assignments: readonly Assignment[],
): Assignment {
  const selected = [...assignments].sort(comparePreferredAssignment)[0];
  if (selected === undefined) throw new Error("Person Org detail has no parsed assignment rows");
  return selected;
}

export type PersonOrgSearchPageOutcome =
  | Readonly<{ kind: "not-found"; marker: string }>
  | Readonly<{ kind: "detail"; detail: PersonOrgDetail }>
  | Readonly<{ kind: "grid"; rows: readonly PersonOrgResultGridRow[] }>;

export interface PersonOrgPagePort {
  readonly search: (query:
    | Readonly<{ kind: "by-eid"; eid: Eid }>
    | Readonly<{ kind: "by-name"; lastName: string; givenName: string }>) => Promise<PersonOrgSearchPageOutcome>;
  readonly drill: (rowIndex: number) => Promise<PersonOrgDetail>;
  readonly returnToResults: () => Promise<readonly PersonOrgResultGridRow[]>;
}

function employeeStatus(hrStatus: string): UcpathCandidate["employeeStatus"] {
  if (/terminated|separated/i.test(hrStatus)) return "terminated";
  if (/inactive/i.test(hrStatus)) return "inactive";
  if (/active/i.test(hrStatus)) return "active";
  return "unknown";
}

function candidatesFromDetail(detail: PersonOrgDetail, expectedLastName: string, retainAssignments?: true | "work-study"): readonly UcpathCandidate[] {
  const assignments = detail.instances.flatMap(({ cells, dates }) =>
    cells.map(row => ({ ...deriveAssignmentDetailsFromCells(row), dates })));
  const rows = retainAssignments
    ? assignments.filter(assignment => assignment.businessUnit === SAN_DIEGO_BUSINESS_UNIT)
    : [selectPreferredAssignmentDetails(assignments)];
  const name = toLastFirstName(detail.displayedName, expectedLastName);
  return rows.map(({ dates, ...assignment }) => UcpathCandidateSchema.parse({
    emplId: detail.observedEid,
    name,
    ...(retainAssignments === "work-study" ? { emplRecord: assignment.emplRecord, positionNumber: assignment.positionNumber } : {}),
    department: assignment.department,
    jobTitle: assignment.jobCodeDescription,
    employeeStatus: employeeStatus(assignment.hrStatus),
    hdh: isAcceptedHdhDepartment(assignment.department),
    hrStatus: assignment.hrStatus, effectiveDate: assignment.effectiveDate,
    ...dates,
  }));
}

function outputFor(
  assertCurrent: () => void,
  input: z.output<typeof SearchPersonOrgInputSchema>,
  results: readonly UcpathCandidate[],
): SearchPersonOrgOutput {
  const parsedResults = results.map((result) => UcpathCandidateSchema.parse(result));
  const candidateEids = [...new Set(parsedResults.map(({ emplId }) => emplId))];
  const searchName = input.kind === "by-eid" ? input.emplId : input.name.trim();
  if (parsedResults.length === 0) {
    return SearchPersonOrgOutputSchema.parse({
      results: [],
      selection: { status: "not-found", selected: null, candidateEids: [], searchName },
    });
  }
  if (input.kind === "by-name" && candidateEids.length > 1) {
    return SearchPersonOrgOutputSchema.parse({
      results: parsedResults,
      selection: { status: "ambiguous", selected: null, candidateEids, searchName },
    });
  }
  const selected = selectPreferredUcpathCandidate(parsedResults);
  if (selected === null) throw new Error("Person Org resolved selection has no candidate");
  assertCurrent();
  recordBrowserAction("read", "ucpath.person-org.person", JSON.stringify(selected));
  return SearchPersonOrgOutputSchema.parse({
    results: parsedResults,
    selection: { status: "resolved", selected, candidateEids },
  });
}

function matchingGridRows(
  rows: readonly PersonOrgResultGridRow[],
  input: z.output<typeof SearchPersonOrgInputSchema>,
): readonly PersonOrgResultGridRow[] {
  return rows.filter(row => row.businessUnit === SAN_DIEGO_BUSINESS_UNIT && (input.kind === "by-eid"
    ? row.emplId === input.emplId
    : matchesExactPersonName(row.name, input.name)));
}

interface SearchContext {
  assertCurrent: () => void;
  pagePort: PersonOrgPagePort;
  input: z.output<typeof SearchPersonOrgInputSchema>;
  retainAssignments?: true | "work-study" | undefined;
}

async function candidatesFromGrid(
  { assertCurrent, pagePort, input, retainAssignments }: SearchContext,
  rows: readonly PersonOrgResultGridRow[],
): Promise<readonly (readonly UcpathCandidate[])[]> {
  const matchedRows = matchingGridRows(rows, input);
  const candidates: (readonly UcpathCandidate[])[] = [];
  for (const row of matchedRows) {
    assertCurrent();
    const detail = await pagePort.drill(row.rowIndex);
    if (detail.observedEid !== row.emplId) {
      throw new Error(
        `Person Org drill row ${String(row.rowIndex)} expected EID ${directIdentifierDisplay(row.emplId)} but displayed ${directIdentifierDisplay(detail.observedEid)}`,
      );
    }
    const observed = candidatesFromDetail(detail, row.lastName, retainAssignments);
    if (retainAssignments && observed.length === 0) throw new Error("Person Org SDCMP results row has no matching assignment in detail");
    if (input.kind === "by-name" && !observed.every(candidate => matchesExactPersonName(candidate.name, input.name))) {
      throw new Error("Person Org detail name does not match the requested name");
    }
    candidates.push(observed);
    for (const candidate of observed) {
      assertCurrent();
      recordBrowserAction("read", "ucpath.person-org.candidate", JSON.stringify(candidate));
    }
    assertCurrent();
    const restored = await pagePort.returnToResults();
    if (JSON.stringify(restored) !== JSON.stringify(rows)) throw new Error("Person Org results changed while returning from a candidate");
  }
  assertCurrent();
  return candidates;
}

async function verifySelectedGridDetail(
  { assertCurrent, pagePort, input, retainAssignments }: SearchContext,
  rows: readonly PersonOrgResultGridRow[],
  candidates: readonly (readonly UcpathCandidate[])[],
  selected: UcpathCandidate | null,
): Promise<void> {
  assertCurrent();
  if (selected === null) return;
  const index = candidates.findIndex(group => group.some(candidate => JSON.stringify(candidate) === JSON.stringify(selected)));
  const row = matchingGridRows(rows, input)[index];
  if (row === undefined) throw new Error("Person Org selected candidate has no verified results row");
  const detail = await pagePort.drill(row.rowIndex);
  if (detail.observedEid !== row.emplId
    || JSON.stringify(candidatesFromDetail(detail, row.lastName, retainAssignments)) !== JSON.stringify(candidates[index])) {
    throw new Error("Person Org selected detail changed before capture");
  }
  assertCurrent();
}

async function candidatesFromOutcome(
  context: SearchContext,
  outcome: PersonOrgSearchPageOutcome,
  expectedLastName: string,
): Promise<readonly (readonly UcpathCandidate[])[]> {
  const { assertCurrent, input } = context;
  assertCurrent();
  if (outcome.kind === "not-found") return [];
  if (outcome.kind === "detail") {
    if (input.kind === "by-name" && !matchesExactPersonName(outcome.detail.displayedName, input.name)) return [];
    return [candidatesFromDetail(outcome.detail, expectedLastName)];
  }
  return candidatesFromGrid(context, outcome.rows);
}

async function searchByEid(context: SearchContext & { input: Extract<SearchContext["input"], { kind: "by-eid" }> }) {
  const { assertCurrent, pagePort, input, retainAssignments } = context;
  assertCurrent();
  const outcome = await pagePort.search({ kind: "by-eid", eid: input.emplId });
  let candidateGroups: readonly (readonly UcpathCandidate[])[] = [];
  if (outcome.kind === "grid") {
    if (outcome.rows.length === 0) {
      throw new Error(`Person Org EID ${directIdentifierDisplay(input.emplId)} returned an unexpected results grid`);
    }
    assertCurrent();
    candidateGroups = await candidatesFromGrid(context, outcome.rows);
  } else if (outcome.kind === "detail") {
    assertCurrent();
    const { detail } = outcome;
    if (detail.observedEid !== input.emplId) {
      throw new Error(`Person Org EID search expected ${directIdentifierDisplay(input.emplId)} but observed ${directIdentifierDisplay(detail.observedEid)}`);
    }
    candidateGroups = [candidatesFromDetail(detail, lastNameFromDisplayedName(detail.displayedName), retainAssignments)];
  }
  const candidates = candidateGroups.flat();
  if (candidates.length > 0) {
    assertCurrent();
    recordBrowserAction("read", "ucpath.person-org.employment-instances", JSON.stringify(candidates));
  }
  const output = outputFor(assertCurrent, input, candidates);
  if (outcome.kind === "grid") {
    assertCurrent();
    await verifySelectedGridDetail(context, outcome.rows, candidateGroups, output.selection.selected);
  }
  assertCurrent();
  return output;
}

export async function searchPersonOrgWithPagePort(
  assertCurrent: () => void,
  pagePort: PersonOrgPagePort,
  inputValue: z.output<typeof SearchPersonOrgInputSchema>,
  retainAssignments?: true | "work-study",
): Promise<SearchPersonOrgOutput> {
  const input = SearchPersonOrgInputSchema.parse(inputValue);
  if (input.kind === "by-eid") return searchByEid({ assertCurrent, pagePort, input, retainAssignments });
  const context = { assertCurrent, pagePort, input };
  const { requestedLastName, attempts } = nameSearchPlan(input.name);
  let results: readonly UcpathCandidate[] = [];
  let finalGrid: Readonly<{ rows: readonly PersonOrgResultGridRow[]; candidates: readonly (readonly UcpathCandidate[])[] }> | undefined;
  for (const [index, attempt] of attempts.entries()) {
    assertCurrent();
    recordBrowserAction("read", "ucpath.person-org.search-attempt", `Search ${index + 1} of ${attempts.length}: ${attempt.lastName}, ${attempt.name}`);
    assertCurrent();
    const outcome = await pagePort.search({ kind: "by-name", lastName: attempt.lastName, givenName: attempt.name });
    const total = outcome.kind === "grid" ? outcome.rows.length : outcome.kind === "detail" ? 1 : 0;
    const sdcmp = outcome.kind === "grid" ? outcome.rows.filter(({ businessUnit }) => businessUnit === SAN_DIEGO_BUSINESS_UNIT).length : total;
    assertCurrent();
    recordBrowserAction("read", "ucpath.person-org.search-results", JSON.stringify({ total, sdcmp }));
    assertCurrent();
    const candidateGroups = await candidatesFromOutcome(context, outcome, requestedLastName);
    const observed = candidateGroups.flat();
    finalGrid = outcome.kind === "grid" ? { rows: outcome.rows, candidates: candidateGroups } : undefined;
    const removed = input.keepNonHdh ? [] : observed.filter(({ hdh }) => !hdh);
    results = input.keepNonHdh ? observed : observed.filter(({ hdh }) => hdh);
    assertCurrent();
    recordBrowserAction("read", "ucpath.person-org.department-filter", JSON.stringify(removed.map(({ emplId, name, department }) => ({ emplId, name, department }))));
    if (observed.length > 0) break;
  }

  const output = outputFor(assertCurrent, input, results);
  if (finalGrid !== undefined) {
    assertCurrent();
    await verifySelectedGridDetail(context, finalGrid.rows, finalGrid.candidates, output.selection.selected);
  }
  assertCurrent();
  return output;
}

type PersonOrgSearchOutcomeKind =
  | Readonly<{ kind: "not-found"; marker: string }>
  | Readonly<{ kind: "detail" }>
  | Readonly<{ kind: "grid" }>;

export function classifyPersonOrgSearchOutcome(observed: Readonly<{
  bannerVisible: boolean;
  detailVisible: boolean;
  gridVisible: boolean;
  bannerText: string | undefined;
}>): PersonOrgSearchOutcomeKind {
  const { bannerVisible, detailVisible, gridVisible, bannerText } = observed;
  if (detailVisible && gridVisible) {
    throw new Error(
      "Person Org search settled as BOTH a person detail page and a result grid; "
      + "one page cannot be both, so neither reading is trustworthy",
    );
  }
  if (detailVisible) return Object.freeze({ kind: "detail" as const });
  if (gridVisible) return Object.freeze({ kind: "grid" as const });
  if (!bannerVisible) {
    throw new Error(
      "Person Org search settled with no detail page, no result grid and no criteria banner; "
      + "this driver cannot say what the page is",
    );
  }
  if (bannerText === undefined) {
    throw new Error("Person Org search criteria banner is visible but rendered no text");
  }
  if (!bannerText.includes(NO_RESULTS_TEXT)) {

    throw new Error(
      `Person Org search criteria banner reports ${JSON.stringify(bannerText)} with no result grid `
      + `and no detail page; only ${JSON.stringify(NO_RESULTS_TEXT)} means nobody matched`,
    );
  }
  return Object.freeze({ kind: "not-found" as const, marker: bannerText });
}

export async function searchPersonOrgOnPage(
  assertCurrent: () => void,
  page: Page,
  input: z.output<typeof SearchPersonOrgInputSchema>,
  retainAssignments?: true | "work-study",
): Promise<SearchPersonOrgOutput> {
  const result = await searchPersonOrgWithPagePort(assertCurrent, createPlaywrightPersonOrgPage(assertCurrent, page, classifyPersonOrgSearchOutcome), input, retainAssignments);
  assertCurrent();
  return result;
}

export async function readPersonOrgDetailForEid(assertCurrent: () => void, page: Page, eid: Eid) {
  const port = createPlaywrightPersonOrgPage(assertCurrent, page, classifyPersonOrgSearchOutcome);
  const found = await port.search({ kind: "by-eid", eid });
  if (found.kind === "not-found") throw new Error("Person Org employee was not found");
  if (found.kind === "detail") {
    if (found.detail.observedEid !== eid) throw new Error("Person Org displayed subject differs");
    return found.detail;
  }
  const rows = found.rows.filter(row => row.emplId === eid);
  const drillRow = rows.find(row => row.businessUnit === SAN_DIEGO_BUSINESS_UNIT);
  if (drillRow === undefined) throw new Error("Person Org has no exact employee result");
  const detail = await port.drill(drillRow.rowIndex);
  assertCurrent();
  if (detail.observedEid !== eid) throw new Error("Person Org displayed subject differs");
  const detailRecords = new Set(detail.instances.flatMap(({ cells }) =>
    cells.map(row => deriveAssignmentDetailsFromCells(row).emplRecord)));
  const missing = rows.find(row => /^(?:A|Active)$/iu.test(row.hrStatus) && !detailRecords.has(row.emplRecord));
  if (missing !== undefined) {
    throw new Error(`Person Org assignment coverage is incomplete: details are missing active record ${JSON.stringify(missing.emplRecord)}`);
  }
  return detail;
}

export const UCPATH_PERSON_ORG_OPERATION_ELEMENTS: readonly ElementId[] = Object.freeze([
  UCPATH_PERSON_ORG_NAVIGATION_LINK,
  UCPATH_PERSON_ORG_EID_INPUT,
  UCPATH_PERSON_ORG_LAST_NAME_INPUT,
  UCPATH_PERSON_ORG_GIVEN_NAME_INPUT,
  UCPATH_PERSON_ORG_SEARCH_BUTTON,
  UCPATH_PERSON_ORG_NO_RESULTS_STATUS,
  UCPATH_PERSON_ORG_RESULTS_GRID,
  UCPATH_PERSON_ORG_RESULTS_VIEW_TOGGLE,
  UCPATH_PERSON_ORG_RESULT_DRILL_IN,
  UCPATH_PERSON_ORG_EID_DISPLAY,
  UCPATH_PERSON_ORG_NAME_DISPLAY,
  UCPATH_PERSON_ORG_EMPLOYMENT_VIEW_TOGGLE,
  UCPATH_PERSON_ORG_ASSIGNMENTS_GRID,
  UCPATH_PERSON_ORG_RETURN_TO_SEARCH,
]);
