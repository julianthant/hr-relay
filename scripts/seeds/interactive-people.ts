import { CrmDiscoveredRecordSchema, type CrmDiscoveredRecord } from "../../src/models/systems/crm/search-onboarding-records.js";
import { UcpathCandidateSchema, type UcpathCandidate } from "../../src/models/systems/ucpath/search-person-org.js";
import { demoPeople, demoPersonName, lookupOnlyPeople } from "./everyday-runs.js";
import { sampleCrmDepartment, sampleDepartment, sampleJobTitle } from "./person-outputs.js";

export interface PreviewPerson {
  readonly emplId: string;
  readonly name: string;
  readonly script: "found" | "slow" | "fails-first" | "absent";
}

function samplePerson([name, emplId]: readonly [name: string, emplId: string, email?: string], script: PreviewPerson["script"]): PreviewPerson {
  return { emplId, name, script };
}

const GUEST = samplePerson(lookupOnlyPeople.guest, "found");
const ABSENT = samplePerson(lookupOnlyPeople.absent, "absent");

function scriptFor(name: string): PreviewPerson["script"] {
  if (name === demoPersonName("running")) return "slow";
  return name === demoPersonName("failed") ? "fails-first" : "found";
}

const PEOPLE: readonly PreviewPerson[] = [
  ...demoPeople.map(person => samplePerson(person, scriptFor(person[0]))),
  ABSENT,
  GUEST,
];

const nameKey = (name: string): string => name.toLowerCase().split(/[\s,]+/u).filter(part => part !== "").sort().join(" ");

export function previewPerson(query: Readonly<{ eid?: string | undefined; name?: string | undefined }>): PreviewPerson {
  const { eid, name } = query;
  if (eid !== undefined) return PEOPLE.find(person => person.emplId === eid) ?? { ...GUEST, emplId: eid };
  if (name === undefined) throw new Error("The seeded search needs an employee ID or a name.");
  return PEOPLE.find(person => nameKey(person.name) === nameKey(name)) ?? GUEST;
}

export function ucpathCandidate({ emplId, name }: PreviewPerson): UcpathCandidate {
  return UcpathCandidateSchema.parse({
    emplId, name, department: sampleDepartment.name, jobTitle: sampleJobTitle, employeeStatus: "active", hdh: true, hrStatus: "Active",
    startDate: "09/01/2026", effectiveDate: "09/01/2026", terminationDate: "", terminationReason: "",
  });
}

export function crmRecords({ emplId, name, script }: PreviewPerson): CrmDiscoveredRecord[] {
  if (script === "absent") return [];
  return [CrmDiscoveredRecordSchema.parse({
    recordId: `SAMPLE-${emplId}`, recordUrl: `https://crm.example.test/onboarding/${emplId}`, emplId, name,
    department: sampleCrmDepartment, firstDayOfService: "09/01/2026", dateSigned: "08/25/2026",
  })];
}
