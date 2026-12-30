import { createDeterministicUcpathPersonOrgDriver } from "../../../src/backend/systems/ucpath/driver/fake.js";
import { deterministicPayPathOperations } from "../../../src/backend/systems/ucpath/driver/paypath-fake.js";
import { UcpathPayPathReadSchema, type UcpathPayPathDriver } from "../../../src/models/ui/ucpath-paypath.js";
import { SearchPersonOrgOutputSchema } from "../../../src/models/systems/ucpath/search-person-org.js";
import { createDeterministicNewKronosDriver } from "../helpers/dashboard/served-fixtures/new-kronos-fake.js";

export function workStudyDrivers(paypath: UcpathPayPathDriver, options: {
  emplId?: string; name?: string; positionNumber?: string; hireDate?: string; punchDates?: string[]; status?: string;
} = {}) {
  const { emplId = "10000001", name = "Lee, Jordan", positionNumber = "40012345", hireDate = "07/01/2026",
    punchDates = ["08/03/2026"], status = "Active" } = options;
  const selected = { emplId, name, positionNumber, emplRecord: "0", startDate: hireDate, hrStatus: status, employeeStatus: "active",
    department: "Dining", jobTitle: "Student", hdh: true, effectiveDate: "07/01/2026", terminationDate: "", terminationReason: "" };
  const org = SearchPersonOrgOutputSchema.parse({ results: [selected], selection: { status: "resolved", selected, candidateEids: [emplId] } });
  return {
    ucpath: () => ({ ...createDeterministicUcpathPersonOrgDriver(org), ...paypath }),
    "new-kronos": () => createDeterministicNewKronosDriver({ employeeId: emplId, displayName: name, punchDates,
      now: () => new Date("2026-08-03T18:00:00.000Z"), hold: async () => {} }),
  };
}

export function workStudyJourneyDrivers(missingPunch: boolean) {
  const observedAt = "2026-08-03T18:00:00.000Z";
  const paypath = deterministicPayPathOperations({ read: UcpathPayPathReadSchema.parse({
    pageStateId: "ucpath.paypath.position-data-ready", observedAt, emplId: "10000001", displayedName: "Lee, Jordan",
    position: { effectiveDate: "07/01/2026", positionChangeReason: "", positionPool: "", positionNumber: "40012345" },
  }) });
  paypath.checkWorkStudyDate = async target => ({ emplRecord: "0", observedAt, ...(target.effectiveDate === "08/01/2026"
    ? { alert: "Effective date precedes the employee's most recent hire date: 08/03/2026" } : {}) });
  return workStudyDrivers(paypath, { hireDate: "08/03/2026", punchDates: missingPunch ? [] : ["08/03/2026"] });
}
