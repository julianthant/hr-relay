import type { DsStatus } from "../../ds/ui.js";

export interface TablePerson {
  readonly name: string;
  readonly employeeId: string;
  readonly department?: string;
  readonly status: DsStatus;
  readonly result: string;
  readonly runs: number;
  readonly updated: string;
  readonly employment: string;
  readonly onLeave?: boolean;
}

export const TABLE_PEOPLE: readonly TablePerson[] = [
  { name: "Sample, Avery", employeeId: "10000001", department: "Campus Services", status: "verifiedDone", result: "Done", runs: 12, updated: "12/21/2026 09:42", employment: "Active" },
  { name: "Example, Jordan", employeeId: "10000002", department: "Housing Operations", status: "running", result: "Running", runs: 4, updated: "12/21/2026 09:31", employment: "Active" },
  { name: "Placeholder-Longname, Alexandria Cassiopeia Montgomery", employeeId: "10000003", department: "Library", status: "waiting", result: "Review", runs: 128, updated: "12/21/2026 08:15", employment: "On leave", onLeave: true },
  { name: "Test, Morgan", employeeId: "10000004", status: "failed", result: "Failed", runs: 1, updated: "12/20/2026 16:07", employment: "Active" },
  { name: "Demo, Casey", employeeId: "10000005", department: "Dining", status: "queued", result: "Queued", runs: 0, updated: "12/20/2026 15:58", employment: "Active" },
];

export const TABLE_COMPARISON = [
  { label: "Name", request: "Avery Sample", system: "Sample, Avery" },
  { label: "Employee ID", request: "10000001", system: "10000001" },
  { label: "Department", request: "Campus Services", system: "Campus Services" },
  { label: "End date", request: "12/31/2026", system: "" },
] as const;

export const TABLE_SHEET_COLUMNS = ["Employee ID", "Department", "Job title", "Start date", "End date", "Supervisor", "Hours"] as const;
export const TABLE_SHEET_ROWS = [
  ["Sample, Avery", "10000001", "Campus Services", "Program Assistant", "01/04/2027", "06/30/2027", "Rivera, Sam", "20"],
  ["Example, Jordan", "10000002", "Housing Operations", "Office Coordinator", "01/11/2027", "", "Rivera, Sam", "40"],
  ["Test, Morgan", "10000004", "Library", "Student Assistant", "01/19/2027", "06/11/2027", "Demo, Casey", "12"],
  ["Demo, Casey", "10000005", "Dining", "Shift Lead", "02/01/2027", "", "Rivera, Sam", "32"],
] as const;
