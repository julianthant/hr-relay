import { createDeterministicUcpathPersonOrgDriver } from "../../../src/backend/systems/ucpath/driver/fake.js";
import type { UcpathPayPathDriver } from "../../../src/models/ui/ucpath-paypath.js";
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
