import type {
  PersonOrgAssignmentDetails,
  PersonOrgPagePort,
  PersonOrgSearchPageOutcome,
} from "../../../../../src/backend/systems/ucpath/driver/person-org-operation.js";
import type { PersonOrgDetail } from "../../../../../src/backend/systems/ucpath/driver/person-org-detail.js";
import { assignmentDetailsToCells } from "../../../../support/fixtures/ucpath-person-org.js";
import type { Eid } from "../../../../../src/rules/identity/ids.js";
import { EidSchema } from "../../../../../src/rules/identity/ids.js";

export const EID_A = EidSchema.parse("10873698");
export const EID_B = EidSchema.parse("10101010");

export function assignment(overrides: Partial<PersonOrgAssignmentDetails> = {}): PersonOrgAssignmentDetails {
  return {
    emplRecord: "0",
    effectiveDate: "08/01/2026",
    hrStatus: "Active",
    businessUnit: "SDCMP",
    positionNumber: "40000000",
    deptId: "000412",
    department: "HOUSING/DINING/HOSPITALITY",
    jobCode: "004921",
    jobCodeDescription: "Dining Assistant",
    expectedJobEndDate: "",
    fte: "0.50",
    emplClass: "Student",
    ...overrides,
  };
}

export function detail(
  observedEid: Eid,
  displayedName: string,
  overrides: Partial<PersonOrgAssignmentDetails> = {},
): PersonOrgDetail {
  return {
    observedEid,
    displayedName,
    instances: [{
      cells: [[...assignmentDetailsToCells(assignment(overrides))]],
      dates: { startDate: "", terminationDate: "", terminationReason: "" },
    }],
    employmentInstances: "already-complete",
  };
}

export function pageHarness(input: Readonly<{
  outcomes: readonly PersonOrgSearchPageOutcome[];
  details?: Readonly<Record<number, PersonOrgDetail>>;
}>): Readonly<{
  port: PersonOrgPagePort;
  calls: readonly string[];
}> {
  const outcomes = [...input.outcomes];
  const calls: string[] = [];
  let rows: readonly import("../../../../../src/backend/systems/ucpath/driver/person-org-operation.js").PersonOrgResultGridRow[] = [];
  return {
    calls,
    port: {
      async search(query) {
        calls.push(query.kind === "by-eid"
          ? `eid:${query.eid}`
          : `name:${query.lastName},${query.givenName}`);
        const outcome = outcomes.shift();
        if (outcome === undefined) throw new Error("fixture has no queued Person Org outcome");
        if (outcome.kind === "grid") rows = outcome.rows;
        return outcome;
      },
      async drill(rowIndex) {
        calls.push(`drill:${String(rowIndex)}`);
        const value = input.details?.[rowIndex];
        if (value === undefined) throw new Error(`fixture drill ${String(rowIndex)} failed`);
        return value;
      },
      async returnToResults() {
        calls.push("return");
        return rows;
      },
    },
  };
}
